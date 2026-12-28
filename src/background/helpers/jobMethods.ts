import JobMethodNameReserved from '../../error/background/JobMethodNameReserved.js'
import JobMethodNotBackgroundable from '../../error/background/JobMethodNotBackgroundable.js'
import MethodNotEnqueueable from '../../error/background/MethodNotEnqueueable.js'
import { BackgroundJobData } from '../../types/background.js'
import BaseBackgroundedModel from '../BaseBackgroundedModel.js'
import BaseBackgroundedService from '../BaseBackgroundedService.js'
import BaseScheduledService from '../BaseScheduledService.js'
import { backgroundableMark } from './backgroundableMarks.js'

type JobMethod = (...args: unknown[]) => unknown

type JobTarget = 'class' | 'model instance'

/**
 * why a method cannot be a background job, in the order it is checked. A
 * `'free name'` belongs to only some of the service base classes, so moving the
 * service to another one can free it. A `'reserved name'` never can be freed.
 */
export type JobMethodRefusalReason = 'base class' | 'reserved name' | 'free name' | 'method' | 'decorator'

type Refusal = (reason: JobMethodRefusalReason, baseNames: string[]) => Error

/**
 * @internal
 *
 * throws unless a worker would run the method, so that a mistake fails where the
 * app backgrounds or schedules it. It asks what {@link frameworkBoundary} and
 * {@link jobMethodToRun} ask of a job, with `requireBackgroundableDecorator` on.
 *
 * `target` is the class for a static method, or the record for an instance
 * method.
 */
export function refuseUnrunnableMethod(target: object, jobData: BackgroundJobData, jobTarget: JobTarget) {
  const refusal: Refusal = (reason, baseNames) =>
    new MethodNotEnqueueable(
      jobData.globalName,
      jobData.method,
      reason,
      baseNames,
      jobTarget === 'class' ? 'static' : 'instance',
    )

  const klass = jobTarget === 'class' ? target : target.constructor
  const boundary = frameworkBoundary(klass, jobData, jobTarget, refusal)
  jobMethodToRun(target, boundary, jobData, { requireDecorator: true }, refusal)
}

/**
 * @internal
 *
 * refuses a job whose class extends no workers base class, or whose method
 * name that base class or Dream declares. The name alone decides, so a method
 * is refused even when the app's class overrides it, as the types of
 * `background` already do.
 *
 * A worker refuses such a name for good, except one that only some of the
 * service base classes declare, such as `schedule`. A newer release may have
 * moved the service to a base class that leaves the name to the app, so that
 * refusal is retried.
 *
 * It needs only the class, so a model instance job is refused before its
 * record is loaded.
 *
 * @returns the object the framework's own declarations start at: the base
 * class for a static job, or its prototype for a model instance job. Pass it
 * to {@link jobMethodToRun}.
 */
export function frameworkBoundary(
  klass: unknown,
  jobData: BackgroundJobData,
  jobTarget: JobTarget,
  refusal: Refusal = refusalToRun(jobData),
): object {
  const { method } = jobData

  // read when a job is enqueued or runs, not when this module loads: the base
  // classes import the `background` singleton, whose module imports this one
  const serviceBases = [BaseBackgroundedService, BaseScheduledService]
  const bases = jobTarget === 'class' ? [BaseBackgroundedModel, ...serviceBases] : [BaseBackgroundedModel]

  const base = bases.find(base => (klass as { prototype?: unknown }).prototype instanceof base)
  if (!base)
    throw refusal(
      'base class',
      bases.map(base => base.name),
    )

  const boundary = jobTarget === 'class' ? base : base.prototype
  if (!frameworkDeclares(boundary, method!)) return boundary

  const mayBecomeValid =
    base !== BaseBackgroundedModel &&
    !serviceBases.every(serviceBase => frameworkDeclares(serviceBase, method!))
  throw refusal(mayBecomeValid ? 'free name' : 'reserved name', [base.name])
}

/**
 * @internal
 *
 * returns the method a job names, as long as the app declares it on `target`
 * (the job's class or its loaded record) or on anything between it and
 * `boundary`, such as one of the app's own parent classes. A name that is only
 * inherited from JavaScript, such as `call` or `toString`, is not declared.
 *
 * With `requireDecorator`, the method must also be marked `@Backgroundable`. A
 * getter cannot be, so it is refused as not declared, and it is never read:
 * reading it would run the app's code for a job that is about to be refused.
 *
 * @returns the method, and `jobParam`: whether to pass it the job. A method that
 * is not marked is passed it.
 */
export function jobMethodToRun(
  target: object,
  boundary: object,
  jobData: BackgroundJobData,
  { requireDecorator }: { requireDecorator: boolean },
  refusal: Refusal = refusalToRun(jobData),
): { jobMethod: JobMethod; jobParam: boolean } {
  const method = jobData.method!
  const isStatic = typeof boundary === 'function'

  const jobMethod = appDeclaredMethod(target, boundary, method, { readGetters: !requireDecorator })
  if (!jobMethod) throw refusal('method', [(isStatic ? boundary : boundary.constructor).name])

  // a record's own class, which can be a subclass of the one its job names
  const klass = isStatic ? target : target.constructor
  const mark = backgroundableMark(klass, isStatic ? 'static' : 'instance', method)
  if (requireDecorator && !mark) throw refusal('decorator', [])

  return { jobMethod, jobParam: mark?.jobParam ?? true }
}

/**
 * the error a worker fails a job with
 */
function refusalToRun({ globalName, method }: BackgroundJobData): Refusal {
  return (reason, baseNames) =>
    reason === 'reserved name'
      ? new JobMethodNameReserved(globalName, method, baseNames[0]!)
      : new JobMethodNotBackgroundable(globalName, method, reason, baseNames)
}

function appDeclaredMethod(
  target: object,
  boundary: object,
  name: string,
  { readGetters }: { readGetters: boolean },
): JobMethod | undefined {
  for (const owner of prototypeChain(target)) {
    if (owner === boundary) return
    const descriptor = Object.getOwnPropertyDescriptor(owner, name)
    if (!descriptor) continue
    if (!('value' in descriptor) && !readGetters) return

    const jobMethod = (target as Record<string, unknown>)[name]
    return typeof jobMethod === 'function' ? (jobMethod as JobMethod) : undefined
  }
}

/**
 * whether `boundary`, or anything it inherits from, declares the method
 */
function frameworkDeclares(boundary: object, name: string) {
  for (const owner of prototypeChain(boundary)) {
    if (declaresMethod(owner, name)) return true
  }
  return false
}

/**
 * `start` and everything it inherits from, short of the JavaScript built-ins
 */
function* prototypeChain(start: object) {
  let owner: object | null = start
  while (owner && owner !== Function.prototype && owner !== Object.prototype) {
    yield owner
    owner = Object.getPrototypeOf(owner) as object | null
  }
}

/**
 * accessors count: a base class getter can return a function. Plain values do
 * not, since every class has a `name` and a `length` of its own.
 */
function declaresMethod(owner: object, name: string) {
  const descriptor = Object.getOwnPropertyDescriptor(owner, name)
  return !!descriptor && (typeof descriptor.value === 'function' || !!descriptor.get)
}

import JobMethodNameReserved from '../../error/background/JobMethodNameReserved.js'
import JobMethodNotBackgroundable from '../../error/background/JobMethodNotBackgroundable.js'
import { BackgroundJobData } from '../../types/background.js'
import BaseBackgroundedModel from '../BaseBackgroundedModel.js'
import BaseBackgroundedService from '../BaseBackgroundedService.js'
import BaseScheduledService from '../BaseScheduledService.js'

type JobMethod = (...args: unknown[]) => unknown

/**
 * @internal
 *
 * refuses a job whose class extends no workers base class, or whose method
 * name that base class or Dream declares. The name alone decides, so a method
 * is refused even when the app's class overrides it, as the types of
 * `background` already do.
 *
 * Such a name is refused for good, except one that only some of the service
 * base classes declare, such as `schedule`. A newer release may have moved the
 * service to a base class that leaves the name to the app, so that refusal is
 * retried.
 *
 * It needs only the class, so a model instance job is refused before its
 * record is loaded.
 *
 * @returns the object the framework's own declarations start at: the base
 * class for a static job, or its prototype for a model instance job. Pass it
 * to {@link appDeclaredMethod}.
 */
export function frameworkBoundary(
  klass: unknown,
  { globalName, method }: BackgroundJobData,
  jobTarget: 'class' | 'model instance',
): object {
  // read when a job runs, not when this module loads: the base classes import
  // the `background` singleton, whose module imports this one
  const serviceBases = [BaseBackgroundedService, BaseScheduledService]
  const bases = jobTarget === 'class' ? [BaseBackgroundedModel, ...serviceBases] : [BaseBackgroundedModel]

  const base = bases.find(base => (klass as { prototype?: unknown }).prototype instanceof base)
  if (!base)
    throw new JobMethodNotBackgroundable(
      globalName,
      method,
      'base class',
      bases.map(base => base.name),
    )

  const boundary = jobTarget === 'class' ? base : base.prototype
  if (!frameworkDeclares(boundary, method!)) return boundary

  const mayBecomeValid =
    base !== BaseBackgroundedModel &&
    !serviceBases.every(serviceBase => frameworkDeclares(serviceBase, method!))
  if (mayBecomeValid) throw new JobMethodNotBackgroundable(globalName, method, 'free name', [base.name])
  throw new JobMethodNameReserved(globalName, method, base.name)
}

/**
 * @internal
 *
 * returns the method a job names, as long as the app declares it on `target`
 * (the job's class or its loaded record) or on anything between it and
 * `boundary`, such as one of the app's own parent classes. A name that is only
 * inherited from JavaScript, such as `call` or `toString`, is not declared.
 */
export function appDeclaredMethod(
  target: object,
  boundary: object,
  { globalName, method }: BackgroundJobData,
): JobMethod {
  for (const owner of prototypeChain(target)) {
    if (owner === boundary) break
    if (!Object.hasOwn(owner, method!)) continue

    const jobMethod = (target as Record<string, unknown>)[method!]
    if (typeof jobMethod === 'function') return jobMethod as JobMethod
    break
  }

  const base = typeof boundary === 'function' ? boundary : boundary.constructor
  throw new JobMethodNotBackgroundable(globalName, method, 'method', [base.name])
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

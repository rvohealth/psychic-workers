import type { FunctionPropertyNames } from '../types/utils.js'
import type BaseBackgroundedModel from './BaseBackgroundedModel.js'
import type BaseBackgroundedService from './BaseBackgroundedService.js'
import type { FinalParameter } from './BaseBackgroundedService.js'
import type BaseScheduledService from './BaseScheduledService.js'
import { markBackgroundable } from './helpers/backgroundableMarks.js'

/**
 * Marks a method as one that may run as a background job. Write it above a
 * public static method of a service that extends `BaseBackgroundedService` or
 * `BaseScheduledService`, or above a public static or instance method of a
 * model that extends `BaseBackgroundedModel`:
 *
 * ```ts
 * import { Backgroundable } from '@rvoh/psychic-workers'
 * import { PsychicJob } from '@rvoh/psychic-workers/types'
 *
 * export default class PlaceSync extends ApplicationBackgroundedService {
 *   @Backgroundable()
 *   public static async refreshPlace(placeId: string) {}
 *
 *   @Backgroundable({ jobParam: true })
 *   public static async syncCity(cityId: string, job: PsychicJob) {}
 * }
 * ```
 *
 * With `@Backgroundable()`, the method is passed only the arguments it was
 * backgrounded or scheduled with. With `jobParam: true`, it is also passed its
 * job, as its last argument. Ask for the job to:
 *
 * - log to it: `await job.log('halfway')`
 * - notice a shutdown, and stop early: `if (job.signal.aborted) return`
 * - tell whether this is the last attempt:
 *   `job.attemptsMade + 1 >= (job.opts.attempts ?? 1)`
 *
 * A method that is not marked, on its own class or on a parent, is always passed
 * its job. It can still run as a background job, unless the app sets
 * `requireBackgroundableDecorator`:
 *
 * ```ts
 * workersApp.set('requireBackgroundableDecorator', true)
 * ```
 *
 * The docs of `PsychicAppWorkers#requireBackgroundableDecorator` list the steps
 * for turning that on in an existing app.
 *
 * The mark takes effect even when that setting is off. So adding a plain
 * `@Backgroundable()` to a method that uses its job takes the job away. The
 * compiler refuses that only when the parameter is typed `PsychicJob` or `Job`.
 * So check every job parameter typed any other way: `any`, or part of the job,
 * such as `job?: Pick<PsychicJob, 'signal'>`. Type it `PsychicJob`, and mark the
 * method `@Backgroundable({ jobParam: true })`.
 *
 * A subclass inherits the mark and its options, even for a method it overrides
 * without the decorator. To change the options, decorate the override too. The
 * compiler cannot check this: when the parent's method is marked
 * `@Backgroundable()`, an override without the decorator is not given the job,
 * even if it declares `job?: PsychicJob`. Such an override needs its own
 * `@Backgroundable({ jobParam: true })`.
 *
 * The compiler refuses the decorator anywhere else, and says what to write
 * instead. It also refuses a method whose name the base class or Dream already
 * uses, and a method assigned as a property.
 *
 * In one case the error does not say what to write: on a generic model, when the
 * final parameter is typed as the class's own type parameter, such as
 * `run(value: T)` on `Import<T>`. Leave that method unmarked. Override it in the
 * subclass that says what `T` is, and mark the override:
 *
 * ```ts
 * export default class CityImport extends Import<string> {
 *   @Backgroundable()
 *   public override async run(value: string) {
 *     await super.run(value)
 *   }
 * }
 * ```
 *
 * @param opts.jobParam - (optional) set to `true` when the method's final parameter is its job, typed `PsychicJob` or BullMQ's `Job`. The compiler requires it on such a method, and refuses it on any other. Write `jobParam: true`, or leave `jobParam` out. The compiler refuses a value it cannot be sure of, such as a `boolean` variable. Defaults to `false`.
 */
export default function Backgroundable(opts?: { jobParam?: false }): BackgroundableDecorator<false>
/**
 * Marks a method as one that may run as a background job, and that is passed its
 * job as its last argument. The method's final parameter must be the job, typed
 * `PsychicJob` or BullMQ's `Job`:
 *
 * ```ts
 * @Backgroundable({ jobParam: true })
 * public static async syncCity(cityId: string, job: PsychicJob) {}
 * ```
 *
 * The docs of `@Backgroundable()` say where the decorator may be written, and
 * what to use the job for.
 *
 * @param opts.jobParam - `true`, to pass the method its job.
 */
export default function Backgroundable(opts: { jobParam: true }): BackgroundableDecorator<true>
export default function Backgroundable(opts: { jobParam?: boolean } = {}): BackgroundableDecorator<boolean> {
  return function (_method, context): void {
    const methodContext = context as unknown as ClassMethodDecoratorContext
    const jobParam = opts.jobParam ?? false

    methodContext.addInitializer(function (this: unknown) {
      const klass = methodContext.static ? (this as object) : (this as object).constructor
      markBackgroundable(klass, methodContext.static ? 'static' : 'instance', methodContext.name, {
        jobParam,
      })
    })
  }
}

/**
 * `Context` is constrained only by its `kind`. `DecoratorContext` would refuse a
 * method that declares the type of its `this`.
 */
type BackgroundableDecorator<JobParam extends boolean> = <Context extends Pick<DecoratorContext, 'kind'>>(
  _method: BackgroundableOrInstruction<Context, JobParam>,
  context: Context,
) => void

/**
 * `unknown`, which accepts any method, when `@Backgroundable` is allowed where
 * it is written. Otherwise a sentence that no method can be assigned to, so the
 * compile error quotes it: "Argument of type ... is not assignable to parameter
 * of type 'Make this method public. ...'".
 */
type BackgroundableOrInstruction<Context, JobParam extends boolean> = Context extends { kind: 'class' }
  ? 'Write @Backgroundable above a method, not above the class.'
  : Context extends ClassMethodDecoratorContext<infer This, infer Method>
    ? [ReservedName<This>] extends [never]
      ? This extends BaseBackgroundedService | BaseScheduledService
        ? 'Make this method static. Only a model can run an instance method in the background.'
        : 'Make this class extend BaseBackgroundedService, BaseScheduledService or BaseBackgroundedModel.'
      : Context extends { name: keyof This }
        ? Context extends { name: ReservedName<This> }
          ? 'Rename this method. The class it extends already uses this name.'
          : JobParamOrInstruction<FinalParameter<Parameters<Method>>, JobParam>
        : 'Make this method public. A private or protected method cannot run in the background.'
    : 'Write this as a method, such as `async myMethod() {}`. A property or accessor cannot run in the background.'

type JobParamOrInstruction<
  Final extends 'job' | 'any' | 'other',
  JobParam extends boolean,
> = JobParam extends true
  ? Final extends 'other'
    ? 'Make the final parameter the job, typed PsychicJob, or remove `jobParam: true`.'
    : unknown
  : Final extends 'job'
    ? 'Write @Backgroundable({ jobParam: true }), or remove the job parameter.'
    : unknown

/**
 * the method names that the class's workers base class or Dream declares, which
 * `background` and `schedule` cannot run. `never` when there is no workers base
 * class, or when `This` is an instance of a service.
 *
 * The two service base classes have the same instance type, so what tells them
 * apart is their static methods. All three that only `BaseScheduledService` has
 * are compared, because a backgrounded service may declare its own `schedule`.
 * `This extends typeof BaseBackgroundedService` would be simpler, but is false
 * for an abstract class.
 */
type ReservedName<This> = This extends BaseBackgroundedModel
  ? FunctionPropertyNames<BaseBackgroundedModel>
  : This extends { prototype: BaseBackgroundedModel }
    ? FunctionPropertyNames<typeof BaseBackgroundedModel>
    : This extends Pick<typeof BaseScheduledService, 'prototype' | 'schedule' | 'unschedule' | 'unscheduleId'>
      ? FunctionPropertyNames<typeof BaseScheduledService>
      : This extends Pick<typeof BaseBackgroundedService, 'prototype' | 'background'>
        ? FunctionPropertyNames<typeof BaseBackgroundedService>
        : never

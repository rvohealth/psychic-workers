import { Job } from 'bullmq'
import durationToSeconds from '../helpers/durationToSeconds.js'
import { BackgroundJobConfig, BackgroundWithOpts, DelayedJobOpts } from '../types/background.js'
import { FunctionPropertyNames } from '../types/utils.js'
import ServiceGlobalNameNotSet from '../error/background/ServiceGlobalNameNotSet.js'
import background from './index.js'

export default class BaseBackgroundedService {
  /**
   * A getter meant to be overridden in child classes. This does
   * not have to be explicitly provided, but if so, it would allow
   * you to override the default behavior of anything backgrounded
   * by this service, such as the priority or workstream.
   *
   * @returns {object} config - the background job config
   * @returns {string} config.priority - 'default' | 'urgent' | 'not_urgent' | 'last'
   * @returns {string} config.workstream - a workstream name. This would be the name of a workstream, as defined in conf/workers.ts
   * @returns {string} config.queue - the name of the BullMQ queue you wish to connect to. This can only be provided if workstream is not provided.
   * @returns {string} config.groupId - the groupId of the BullMQ queue you wish to connect to. This can only be provided if workstream is not provided.
   */
  public static get backgroundJobConfig(): BackgroundJobConfig<BaseBackgroundedService> {
    return {}
  }

  /**
   * @internal
   *
   * Returns a unique global name registered on this service constructor.
   * Each subclass must be registered separately, even when it inherits methods:
   * Psychic registers the default export of each file in the services
   * directory, and a service that extends another service lives in its
   * parent's namespace (src/app/services/Parent.ts, src/app/services/Parent/Child.ts).
   *
   * @returns A string representing a unique key for this service
   */
  public static get globalName(): string {
    if (!Object.hasOwn(this, '_globalName') || !this._globalName)
      throw new ServiceGlobalNameNotSet(this, BaseBackgroundedService)
    return this._globalName
  }

  /**
   * @internal
   *
   * Used by PsychicApplicationWorkers during the load process
   * for services to assign unique global names to each service
   * based on the file name of that model.
   */
  public static setGlobalName(globalName: string) {
    this._globalName = globalName
  }
  private static _globalName: string | undefined

  /**
   * runs the specified method in a background queue, driven by BullMQ,
   * sending in the provided args.
   *
   * ```ts
   * await MyBackgroundableClass.background('myMethod', 'abc', 123)
   * ```
   * Outside automatic test invocation, awaiting `background` confirms that
   * a run is queued or pending, not that the method has completed.
   *
   * In tests with `testInvocation: 'automatic'` (the default), Psychic invokes
   * the method immediately and awaits its completion.
   * With `testInvocation: 'manual'`, the job is queued for explicit processing
   * with `WorkerTestUtils.work()`.
   *
   * @param methodName - the name of the static method you wish to run in the background
   * @param args - a variadic list of arguments to be sent to your method
   */
  public static async background<
    T,
    MethodName extends PsychicBackgroundedServiceStaticMethods<T & typeof BaseBackgroundedService>,
    MethodFunc extends T[MethodName & keyof T],
    MethodArgs extends BackgroundableMethodArgs<MethodFunc>,
  >(this: T, methodName: MethodName, ...args: MethodArgs) {
    const safeThis: typeof BaseBackgroundedService = this as typeof BaseBackgroundedService

    return await background['staticMethod'](safeThis, methodName, {
      globalName: safeThis.globalName,
      args,
      jobConfig: safeThis.backgroundJobConfig,
    })
  }

  /**
   * runs the specified method in a background queue, driven by BullMQ,
   * sending in the provided args, along with a delay object — one or more of
   * `{ seconds, minutes, hours, days }` — which holds the job off for that much
   * time after it is entered into the queue.
   *
   * The delay object also accepts an optional `jobId`, which turns the delay
   * into a **debounce**. Repeated calls with the same `jobId` usually collapse
   * into one run. That run happens once the delay has passed with no further
   * call. `jobId` is a deduplication key, not a BullMQ job id.
   *
   * {@link DelayedJobOpts.jobId} explains when a burst of calls produces more
   * than one run.
   *
   * ```ts
   * await MyBackgroundableClass.backgroundWithDelay({ minutes: 5 }, 'myMethod', 'abc', 123)
   * ```
   * Outside automatic test invocation, awaiting `backgroundWithDelay` confirms that
   * a run is queued or pending, not that the method has completed.
   *
   * In tests with `testInvocation: 'automatic'` (the default), Psychic invokes
   * the method immediately and awaits its completion, ignoring the delay.
   * With `testInvocation: 'manual'`, the job is queued for explicit processing
   * with `WorkerTestUtils.work()`, or `WorkerTestUtils.workScheduled()` when delayed.
   *
   * @deprecated use `backgroundWith({ delay }, methodName, ...args)` instead. This method will be removed in a future major version.
   *
   * @param delay - how long you want to hold off before allowing the job to run, given as at least one of `seconds`, `minutes`, `hours` or `days`, plus an optional `jobId` (a deduplication key) which debounces repeated calls, usually into one run (see {@link DelayedJobOpts.jobId})
   * @param methodName - the name of the static method you wish to run in the background
   * @param args - a variadic list of arguments to be sent to your method
   */
  public static async backgroundWithDelay<
    T,
    MethodName extends PsychicBackgroundedServiceStaticMethods<T & typeof BaseBackgroundedService>,
    MethodFunc extends T[MethodName & keyof T],
    MethodArgs extends BackgroundableMethodArgs<MethodFunc>,
  >(this: T, delay: DelayedJobOpts, methodName: MethodName, ...args: MethodArgs) {
    const safeThis: typeof BaseBackgroundedService = this as typeof BaseBackgroundedService

    return await background['staticMethod'](safeThis, methodName, {
      globalName: safeThis.globalName,
      delaySeconds: durationToSeconds(delay),
      jobId: delay.jobId,
      args,
      jobConfig: safeThis.backgroundJobConfig,
    })
  }

  /**
   * runs the specified method in a background queue, driven by BullMQ,
   * sending in the provided args, along with an options object which can
   * be used to delay the job and/or override the priority provided by
   * the `backgroundJobConfig` getter on this service.
   *
   * Adding a `jobId` to the delay turns it into a **debounce**. Repeated calls
   * with the same `jobId` usually collapse into one run. That run happens once
   * the delay has passed with no further call. `jobId` is a deduplication key,
   * not a BullMQ job id.
   *
   * {@link DelayedJobOpts.jobId} explains when a burst of calls produces more
   * than one run.
   *
   * ```ts
   * await MyBackgroundableClass.backgroundWith(
   *   { delay: { seconds: 30, jobId: 'my-unique-job-id' }, priority: 'urgent' },
   *   'myMethod',
   *   'abc',
   *   123,
   * )
   * ```
   * Outside automatic test invocation, awaiting `backgroundWith` confirms that
   * a run is queued or pending, not that the method has completed.
   *
   * In tests with `testInvocation: 'automatic'` (the default), Psychic invokes
   * the method immediately and awaits its completion, ignoring the delay.
   * With `testInvocation: 'manual'`, the job is queued for explicit processing
   * with `WorkerTestUtils.work()`, or `WorkerTestUtils.workScheduled()` when delayed.
   *
   * @param opts - options for backgrounding this job
   * @param opts.delay - (optional) how long you want to hold off before allowing the job to run, given as at least one of `seconds`, `minutes`, `hours` or `days`, plus an optional `jobId` (a deduplication key) which debounces repeated calls, usually into one run (see {@link DelayedJobOpts.jobId})
   * @param opts.priority - (optional) a priority which, when provided, overrides the priority provided by `backgroundJobConfig`
   * @param methodName - the name of the static method you wish to run in the background
   * @param args - a variadic list of arguments to be sent to your method
   */
  public static async backgroundWith<
    T,
    MethodName extends PsychicBackgroundedServiceStaticMethods<T & typeof BaseBackgroundedService>,
    MethodFunc extends T[MethodName & keyof T],
    MethodArgs extends BackgroundableMethodArgs<MethodFunc>,
  >(this: T, opts: BackgroundWithOpts, methodName: MethodName, ...args: MethodArgs) {
    const safeThis: typeof BaseBackgroundedService = this as typeof BaseBackgroundedService

    return await background['staticMethod'](safeThis, methodName, {
      globalName: safeThis.globalName,
      ...(opts.delay ? { delaySeconds: durationToSeconds(opts.delay), jobId: opts.delay.jobId } : {}),
      args,
      jobConfig: mergeBackgroundWithOptsIntoJobConfig(safeThis.backgroundJobConfig, opts),
    })
  }

  /**
   * types composed by psychic must be provided, since psychic-workers leverages
   * the sync command in psychic to read your backgroundable services and extract
   * metadata, which can be used to help provide types for the underlying methods
   * in psychic-workers.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public get psychicWorkerTypes(): any {
    throw new Error(
      'Must define psychicWorkerTypes getter in ApplicationBackgroundedService class within your application',
    )
  }
}

/**
 * @internal
 *
 * returns a copy of the provided job config, with the priority
 * replaced by the priority found in the `backgroundWith` opts,
 * if one was provided.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mergeBackgroundWithOptsIntoJobConfig<T extends BackgroundJobConfig<any>>(
  jobConfig: T,
  opts: BackgroundWithOpts,
): T {
  if (!opts.priority) return jobConfig
  return { ...jobConfig, priority: opts.priority }
}

export type PsychicBackgroundedServiceStaticMethods<T extends typeof BaseBackgroundedService> = Exclude<
  FunctionPropertyNames<Required<T>>,
  FunctionPropertyNames<typeof BaseBackgroundedService>
>

export type PsychicBackgroundedServiceInstanceMethods<T extends BaseBackgroundedService> = Exclude<
  FunctionPropertyNames<Required<T>>,
  FunctionPropertyNames<BaseBackgroundedService>
>

/**
 * @internal
 *
 * whether a method's final parameter is its job: typed `Job` (`PsychicJob`
 * included), optional or not, with or without `| undefined` or `| null`. One
 * typed `any` could be the job or not.
 *
 * Both `@Backgroundable` and the arguments of `background` and `schedule` are
 * typed from this, so that they agree.
 */
export type FinalParameter<Args extends unknown[]> =
  Required<Args> extends [...unknown[], infer Final]
    ? 0 extends 1 & Final
      ? 'any'
      : [NonNullable<Final>] extends [never]
        ? 'other'
        : [NonNullable<Final>] extends [Job]
          ? 'job'
          : 'other'
    : 'other'

/**
 * An optional final parameter does not match `[...infer Rest, unknown]`, so it
 * stays. The caller can already leave it out.
 */
type OmitJobFromEndOfArguments<Original extends unknown[]> = Original extends [...infer Rest, unknown]
  ? FinalParameter<Original> extends 'job'
    ? Rest
    : Original
  : Original

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BackgroundableMethodArgs<MethodFunc> = MethodFunc extends (...args: any) => any
  ? OmitJobFromEndOfArguments<Parameters<MethodFunc>>
  : never

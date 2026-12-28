import { Job } from 'bullmq'
import BaseBackgroundedService from '../background/BaseBackgroundedService.js'
import BaseScheduledService from '../background/BaseScheduledService.js'
import {
  PsychicBackgroundNativeBullMQOptions,
  PsychicBackgroundSimpleOptions,
} from '../psychic-app-workers/index.js'
import { Either } from './utils.js'

export interface BackgroundJobData {
  /**
   * the id of the background job. This is provided by BullMQ
   */
  id?: string | number

  /**
   * the method name of the method on the provided class
   */
  method?: string

  /**
   * the arguments that are fed into your background job
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any

  /**
   * the path to the file containing the class you are backgrounding
   */
  filepath?: string

  /**
   * the import key of the class, which will be 'default' if the class is the default
   * export of the file, and will otherwise be the name of the exported class.
   */
  importKey?: string

  /**
   * the globalName value of the service that is being backgrounded.
   */
  globalName?: string
}

/**
 * the delay to hold a job for and, when a `jobId` is provided, the debounce
 * that delay drives.
 *
 * Calling a delayed background method repeatedly with the same `jobId`
 * collapses those calls, usually into one run. Each call slides the pending
 * job's fire time further out, and the job runs after the last call, when the
 * delay has finally elapsed without another call arriving. A burst can still
 * produce more than one run: {@link DelayedJobOpts.jobId} says when.
 *
 * ```ts
 * // ten calls in quick succession; usually one report, generated
 * // ten seconds after the last of them
 * await Report.backgroundWith({ delay: { seconds: 10, jobId: `report-${user.id}` } }, 'generate', user.id)
 * ```
 *
 * A delay object must carry at least one of `seconds`, `minutes`, `hours` or
 * `days`. `{}` and `{ jobId: 'my-job' }` are compile errors, since a delay with
 * no duration delays nothing and a `jobId` with no duration debounces
 * nothing.
 */
export type DelayedJobOpts = AtLeastOneDelayedJobDuration & {
  /**
   * a **deduplication key**, which debounces repeated calls: calls carrying the
   * same `jobId` are collapsed, usually into one run, which happens once the
   * delay has elapsed without another call arriving. The window runs from the
   * last call, not the first, so a burst is collapsed however long it lasts.
   *
   * A burst produces more than one run when:
   *
   * - **a call arrives in the final second of the window.** The deduplication
   *   key expires one second before the pending job fires, so a call landing
   *   in that last second is not collapsed: it enqueues a second job, and the
   *   burst produces two runs. A caller whose calls keep landing in that last
   *   second gets no debounce at all, one run per call. That second does not
   *   grow with the delay, so a longer delay makes this rarer.
   * - **promotion of delayed jobs stalls**, because the queue is rate limited,
   *   paused or saturated, or no worker is running. The key expires while the
   *   pending job waits, and each further call adds its own delayed job for as
   *   long as the stall lasts, so the burst produces extra runs.
   * - **specs run jobs inline.** Under `testInvocation: 'automatic'` (the
   *   default) every call runs the method immediately, so ten calls are ten
   *   runs.
   *
   * Each of these adds runs rather than losing one, so write a debounced method
   * to be safe to run twice.
   *
   * Despite the name, this is not the BullMQ job id of the enqueued job, and
   * `queue.getJob(jobId)` will not resolve the debounced job through it. BullMQ
   * stores it as a separate Redis key; the matching read is
   * `queue.getDeduplicationJobId(jobId)`.
   *
   * A delay carrying a `jobId` must be **at least three seconds**, and a
   * shorter one is refused at enqueue.
   *
   * On a rate-limited workstream the delay must also clear the limiter's
   * spacing: `delay - 1s >= duration / max`, so a workstream limited to one job
   * a minute needs a 61-second delay. A delay that does not is refused at
   * enqueue, naming the queue, both limiter numbers and a delay that would
   * pass.
   */
  jobId?: string
}

/**
 * `DelayedJobDuration`, but at least one field has to be there. Every field is
 * optional on its own, so `{}` would otherwise compile and delay nothing.
 * TypeScript has no "at least one of these" operator, so this spells out the
 * four ways to satisfy it and joins them with `|`:
 *
 * ```ts
 * | { seconds: number;  minutes?: number; hours?:   number; days?:  number }
 * | { minutes: number;  seconds?: number; hours?:   number; days?:  number }
 * | { hours:   number;  seconds?: number; minutes?: number; days?:  number }
 * | { days:    number;  seconds?: number; minutes?: number; hours?: number }
 * ```
 *
 * A value has to match one of those, which means carrying that line's required
 * field. `{ seconds: 30 }` matches the first. `{}` matches none, and neither
 * does `{ jobId: 'my-job' }`.
 *
 * Not exported: it exists only to narrow `DelayedJobOpts`. `DelayedJobDuration`
 * itself stays all-optional because it is also the parameter type of the shared
 * `durationToSeconds` helper.
 */
type AtLeastOneDelayedJobDuration = {
  [Field in keyof DelayedJobDuration]-?: Required<Pick<DelayedJobDuration, Field>> &
    Partial<Omit<DelayedJobDuration, Field>>
}[keyof DelayedJobDuration]

export interface DelayedJobDuration {
  seconds?: number
  minutes?: number
  hours?: number
  days?: number
}

/**
 * the BullMQ `Job` that a backgrounded method can receive as its last argument,
 * with the job's {@link PsychicJob.signal | signal}. Declare it as the method's
 * final parameter, and mark the method `@Backgroundable({ jobParam: true })`:
 *
 * ```ts
 * import { Backgroundable } from '@rvoh/psychic-workers'
 * import { PsychicJob } from '@rvoh/psychic-workers/types'
 *
 * export default class PlaceSync extends ApplicationBackgroundedService {
 *   @Backgroundable({ jobParam: true })
 *   public static async syncCity(cityId: string, job: PsychicJob) {
 *     for (const place of await fetchPlaces(cityId, { signal: job.signal })) {
 *       // check before committing the next piece of work, never after it
 *       if (job.signal.aborted) return
 *       await upsertPlace(place)
 *     }
 *   }
 * }
 * ```
 *
 * Use the job to:
 *
 * - log to it: `await job.log('halfway')`
 * - notice a shutdown, and stop early, as above
 * - tell whether this is the last attempt:
 *   `job.attemptsMade + 1 >= (job.opts.attempts ?? 1)`
 *
 * A method marked with a plain `@Backgroundable()` is not passed its job. A
 * method that is not marked is always passed it.
 *
 * The caller never passes the job. `background`, `backgroundWith`,
 * `backgroundWithDelay` and `schedule` leave a final parameter typed as a
 * `Job` (`PsychicJob` included) out of the arguments they require.
 *
 * A method that is passed the job gets it right after the arguments the job
 * was enqueued with. So it lands in the last declared parameter only when the
 * job carries one argument for every parameter before it. Two rules follow for
 * such a method. Give no parameter before the job a default or a `?`. And a
 * job enqueued before its method gained a new parameter receives the job in
 * that new parameter, and `undefined` as `job`.
 *
 * A method that is not marked is passed the job even when it does not declare
 * it. So a default or a `?` on its last parameter does not work either: the job
 * lands there. A plain `@Backgroundable()` fixes that.
 *
 * Apps on BullMQ Pro write `PsychicJob<JobPro>`, so Pro's own job members are
 * typed as well.
 */
export type PsychicJob<J extends Job = Job> = J & {
  /**
   * aborts when this job is asked to stop. psychic-workers asks when the
   * worker shuts down.
   *
   * During a shutdown, running jobs get a limited time to finish. A job still
   * running when that time runs out is first moved back to the queue. It is
   * delayed until 5 seconds after the shutdown's total, by when this process
   * has exited. Only then is its signal aborted. Whatever the job returns or
   * throws after that is ignored. It is neither completed nor failed, it uses
   * none of its attempts, and it never stalls. Once the delay is over, the
   * next worker to pick it up runs it again from the start. A job that
   * ignores the signal can still be started again on another worker while
   * this copy runs. That happens if it blocks the event loop with a
   * synchronous step longer than the delay.
   *
   * A crash (an uncaught exception or unhandled rejection, which
   * psychic-workers' handlers catch) also starts a shutdown. A job still
   * running at that point may be the one that crashed the process, so it is
   * not moved back. Instead its signal is aborted, and it is failed with an
   * ordinary Error ("the worker process crashed while this job was
   * running"). That uses one of its attempts, and BullMQ retries it according
   * to its `attempts` and `backoff`. What it returns or throws after the
   * abort is still ignored.
   *
   * After a crash, nothing holds the retry back until this process has
   * exited, as a SIGTERM or SIGINT shutdown does. BullMQ makes the job
   * runnable once its backoff has passed, or at once with no backoff
   * (BullMQ's default). Meanwhile this process can keep running this copy for
   * up to 5 seconds, until it exits at the shutdown's total. It can run
   * longer if its event loop is blocked past the total. So a job can briefly
   * run on another worker while this copy still runs, if it has attempts
   * left, ignores the signal, and has a backoff of 5 seconds or less. To
   * avoid this, check the signal at safe points, as below, or give the job a
   * backoff longer than 5 seconds.
   *
   * Honour the signal at a safe point, as BullMQ's cancellation guide does
   * (https://docs.bullmq.io/guide/workers/cancelling-jobs). Check
   * `job.signal.aborted`, then return or throw an Error of your own. Also
   * pass the signal to anything that accepts an `AbortSignal`, such as
   * `fetch`.
   *
   * The shutdown aborts the signal with a string reason, not an Error. The
   * reason is in `job.signal.reason`, and it is a different string after a
   * crash. It is a string because BullMQ types a cancellation reason as a
   * string. So `job.signal.throwIfAborted()` throws that string. A `fetch`
   * passed the signal rejects with that string, not with an `AbortError`.
   * Some code will not recognise it: a `catch` that tests
   * `err instanceof Error` or `err.name === 'AbortError'`, or an error
   * reporter that reads `err.message` or `err.stack`. Test
   * `job.signal.aborted` there instead.
   *
   * Check the signal before committing a piece of work, not after. The job
   * will run again, so stopping after work is committed only means that work
   * is done twice. Jobs remain at-least-once, as with any retry. A job that
   * ignores the signal, or is stopped after a side effect, repeats that side
   * effect when it runs again.
   *
   * Only the method that receives the job sees it: a helper must be handed
   * `job` or `job.signal`.
   *
   * It never aborts in a job run inline in a spec (`testInvocation:
   * 'automatic'`), in jobs run by `WorkerTestUtils`, or on a BullMQ Pro
   * version without job cancellation (before 7.40.3), where BullMQ hands the
   * worker no signal.
   *
   * It is not enumerable, so it stays out of `JSON.stringify(job)` and logged
   * jobs, and it is never written to Redis.
   */
  readonly signal: AbortSignal
}

export type JobTypes =
  'BackgroundJobQueueFunctionJob' | 'BackgroundJobQueueStaticJob' | 'BackgroundJobQueueModelInstanceJob'

export type BackgroundQueuePriority = 'default' | 'urgent' | 'not_urgent' | 'last'

export interface BackgroundWithOpts {
  /**
   * an optional delay to hold off the job for a certain amount of
   * time after it is entered into the queue. Accepts the same options
   * as `backgroundWithDelay`, and must carry at least one of `seconds`,
   * `minutes`, `hours` or `days`.
   *
   * Adding a `jobId` turns the delay into a **debounce**: repeated calls
   * carrying the same `jobId` are collapsed, usually into one run, which
   * happens once the delay has elapsed without another call arriving. `jobId`
   * is a deduplication key rather than a BullMQ job id.
   *
   * See {@link DelayedJobOpts.jobId}, including when a burst produces more than
   * one run.
   */
  delay?: DelayedJobOpts

  /**
   * an optional priority. When provided, this overrides the priority
   * set on the `backgroundJobConfig` of the service or model.
   */
  priority?: BackgroundQueuePriority
}

interface BaseBackgroundJobConfig {
  priority?: BackgroundQueuePriority
  // TODO: accept T generic, if BaseScheduledService,
  // add 'scheduleOpts?: JobSchedulerTemplateOptions'
}

export interface WorkstreamBackgroundJobConfig<
  T extends BaseScheduledService | BaseBackgroundedService,
> extends BaseBackgroundJobConfig {
  workstream?: T['psychicWorkerTypes']['workstreamNames'][number]
}

export interface QueueBackgroundJobConfig<
  T extends BaseScheduledService | BaseBackgroundedService,
  WorkerTypes extends T['psychicWorkerTypes'] = T['psychicWorkerTypes'],
  QueueGroupMap = WorkerTypes['queueGroupMap'],
  Queue extends keyof QueueGroupMap & string = keyof QueueGroupMap & string,
  Groups extends QueueGroupMap[Queue] = QueueGroupMap[Queue],
  GroupId = Groups[number & keyof Groups],
> extends BaseBackgroundJobConfig {
  groupId?: GroupId
  queue?: Queue
}

export type BackgroundJobConfig<T extends BaseScheduledService | BaseBackgroundedService> = Either<
  WorkstreamBackgroundJobConfig<T>,
  QueueBackgroundJobConfig<T>
>

export type PsychicBackgroundOptions =
  | (PsychicBackgroundSimpleOptions &
      Partial<
        Record<
          Exclude<keyof PsychicBackgroundNativeBullMQOptions, keyof PsychicBackgroundSimpleOptions>,
          never
        >
      >)
  | (PsychicBackgroundNativeBullMQOptions &
      Partial<
        Record<
          Exclude<keyof PsychicBackgroundSimpleOptions, keyof PsychicBackgroundNativeBullMQOptions>,
          never
        >
      >)

/**
 * @internal
 *
 * how a queue was configured, as far as the misconfiguration message needs to
 * know in order to name the fix that applies to the worker that threw
 */
export interface WorkerQueueDescription {
  /** simple (workstream) configuration or native BullMQ configuration */
  mode: 'simple' | 'native'
  /** the default workstream/queue, as opposed to a named one */
  isDefaultQueue: boolean
  /** the workstream or queue name as configured (not the formatted Redis queue name) */
  configuredName: string
  /** a workstream declared under `transitionalWorkstreams` */
  transitional: boolean
}

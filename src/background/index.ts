import { Dream } from '@rvoh/dream'
import { closeAllDbConnections } from '@rvoh/dream/db'
import { compact, pascalize } from '@rvoh/dream/utils'
import { PsychicApp } from '@rvoh/psychic'
import {
  DelayedError,
  Job,
  JobSchedulerTemplateOptions,
  JobsOptions,
  Queue,
  QueueOptions,
  RateLimitError,
  Worker,
  WorkerOptions,
} from 'bullmq'
import ActivatingBackgroundWorkersWithoutDefaultWorkerConnection from '../error/background/ActivatingBackgroundWorkersWithoutDefaultWorkerConnection.js'
import ActivatingNamedQueueBackgroundWorkersWithoutWorkerConnection from '../error/background/ActivatingNamedQueueBackgroundWorkersWithoutWorkerConnection.js'
import DebouncedJobRequiresMinimumDelay from '../error/background/DebouncedJobRequiresMinimumDelay.js'
import DefaultBullMQNativeOptionsMissingQueueConnectionAndDefaultQueueConnection from '../error/background/DefaultBullMQNativeOptionsMissingQueueConnectionAndDefaultQueueConnection.js'
import NamedBullMQNativeOptionsMissingQueueConnectionAndDefaultQueueConnection from '../error/background/NamedBullMQNativeOptionsMissingQueueConnectionAndDefaultQueueConnection.js'
import NamedWorkstreamRateLimitMissingMaxOrDuration from '../error/background/NamedWorkstreamRateLimitMissingMaxOrDuration.js'
import NoClassForSpecifiedGlobalName from '../error/background/NoClassForSpecifiedGlobalName.js'
import NoQueueForSpecifiedQueueName from '../error/background/NoQueueForSpecifiedQueueName.js'
import NoQueueForSpecifiedWorkstream from '../error/background/NoQueueForSpecifiedWorkstream.js'
import RateLimitedPsychicJob from '../error/background/RateLimitedPsychicJob.js'
import RateLimitedPsychicJobThrownFromWorkerWithoutLimiter from '../error/background/RateLimitedPsychicJobThrownFromWorkerWithoutLimiter.js'
import EnvInternal from '../helpers/EnvInternal.js'
import PsychicAppWorkers, {
  BullMQNativeWorkerOptions,
  PsychicBackgroundNativeBullMQOptions,
  PsychicBackgroundSimpleOptions,
  PsychicBackgroundWorkstreamOptions,
  RedisOrRedisClusterConnection,
} from '../psychic-app-workers/index.js'

import AttemtedToBackgroundEntireDreamModel from '../error/background/AttemtedToBackgroundEntireDreamModel.js'
import DebouncedJobOutpacesRateLimit from '../error/background/DebouncedJobOutpacesRateLimit.js'
import {
  BackgroundJobConfig,
  BackgroundJobData,
  BackgroundQueuePriority,
  JobTypes,
  QueueBackgroundJobConfig,
  WorkerQueueDescription,
  WorkstreamBackgroundJobConfig,
} from '../types/background.js'
import backgroundQueues from './helpers/backgroundQueues.js'
import { frameworkBoundary, jobMethodToRun, refuseUnrunnableMethod } from './helpers/jobMethods.js'
import jobWithSignal from './helpers/jobWithSignal.js'
import settlesWithin from './helpers/settlesWithin.js'
import {
  SHUTDOWN_CLEANUP_RESERVE_MS,
  SHUTDOWN_HAND_BACK_MARGIN_MS,
  SHUTDOWN_REDIS_STEP_TIMEOUT_MS,
} from './helpers/shutdownTimings.js'
import nameToRedisQueueName from './helpers/nameToRedisQueueName.js'

const DEFAULT_CONCURRENCY = 10

/**
 * the abort reason on a job's `job.signal` when the worker shuts down and
 * hands the job back to its queue.
 *
 * It is a string, because BullMQ types `cancelJob`'s reason as a string. So
 * `throwIfAborted()` and `fetch` reject with this string, not with an Error.
 * The `PsychicJob.signal` docs warn job code about this. Like BullMQ's
 * cancellation guide, they tell it to check `job.signal.aborted` instead.
 */
const SHUTDOWN_ABORT_REASON =
  'psychic-workers: the worker is shutting down; this job has been moved back to its queue and runs again shortly'

/**
 * the message of the Error used to fail a job after a crash.
 *
 * After a crash, a job still running at the drain deadline is failed with this
 * Error. BullMQ records the message as the job's `failedReason`. See
 * {@link Background.failAfterCrashAtDrainDeadline}.
 */
const CRASH_FAILURE_MESSAGE = 'psychic-workers: the worker process crashed while this job was running'

/**
 * the abort reason on a job's `job.signal` when the worker process crashed
 * while the job was running. Like {@link SHUTDOWN_ABORT_REASON}, it is a
 * string.
 */
const CRASH_ABORT_REASON = `${CRASH_FAILURE_MESSAGE}; this job is being failed, and BullMQ retries it if it has attempts left`

/**
 * the shortest delay a `jobId` (deduplication key) may be paired with.
 *
 * The floor is set by arithmetic against {@link DEBOUNCE_KEY_MARGIN_MS},
 * not by how long a worker takes to pick a job up. BullMQ rearms the key for
 * its full `ttl` on every call that replaces the pending job (`SET ... PX` in
 * `deduplicateJob.lua`, on the `replace`/`extend` path this package uses), so
 * the key's life runs from the **last** call rather than the first. A burst is
 * therefore collapsed however long it lasts, and the only thing that can split
 * it is a single gap between consecutive calls longer than the key's life —
 * which is `delay - DEBOUNCE_KEY_MARGIN_MS`. The floor is what that
 * subtraction is allowed to leave: at three seconds a burst tolerates a
 * two-second lull, twice the margin, so an ordinary round trip or pause inside
 * a burst cannot split it.
 *
 * Below about two seconds the subtraction stops leaving anything usable: at a
 * two-second delay the tolerated gap is 1000ms — the same scale as the margin
 * itself, which exists precisely to absorb noise at that scale — and at a delay
 * of one second it reaches the `Math.max(1, …)` clamp in `_addToQueue` and
 * silently degenerates to a 1ms key. Refusing below the floor is deliberate, in
 * preference to silently raising the delay or debouncing nothing.
 *
 * Three consequences of the margin, all verified against BullMQ's Lua. The
 * first and third are also stated for callers, in the `DelayedJobOpts.jobId`
 * TSDoc (src/types/background.ts); keep the two in step:
 *
 * - The last `DEBOUNCE_KEY_MARGIN_MS` of every window debounces nothing,
 *   because the key dies before the job fires. At the floor that dead band is
 *   a third of the window; at an hour it is 0.03%. A caller whose
 *   cadence lands inside the band degrades to no debounce at all, not to an
 *   occasional extra run. The margin is flat, so longer delays are strictly
 *   cheaper.
 * - Promoting or re-delaying a debounced job by hand (`job.promote()`,
 *   `job.changeDelay()`) moves the job out from under its key without touching
 *   the key, so later calls collapse into a job that is no longer pending and
 *   the run after the last call never happens. Follow either with
 *   `queue.removeDeduplicationKey(jobId)`.
 * - Collapsing only happens while the job is still in the delayed set. If
 *   promotion stalls — rate limited, paused, saturated, or no worker running —
 *   the key expires while the job sits there and every further call adds its
 *   own delayed job for the rest of the stall. Extra runs, not missing ones.
 *
 * The floor is a refusal, so it is cheap to lower and breaking to raise.
 */
const MINIMUM_DEBOUNCE_DELAY_MS = 3000

/**
 * how far short of the delay the deduplication key's lifetime is set. The key's
 * expiry is armed from the Redis clock when the script lands, while the job's
 * fire time comes from the producer's clock, so a key with a lifetime equal to
 * the delay outlives its own job by one add round trip plus clock skew — and a
 * call landing in that gap is swallowed after the job has already run, which
 * breaks the debounce guarantee. That window is one round trip wide however
 * long the delay is, so the margin is flat rather than proportional.
 */
const DEBOUNCE_KEY_MARGIN_MS = 1000

/**
 * @internal
 *
 * everything `connect` knows about one queue's workers at the moment it builds
 * that queue. `description` is nested rather than flattened because it is what
 * {@link RateLimitedPsychicJobThrownFromWorkerWithoutLimiter} is handed, and
 * the worker connection must not be able to ride into an error object.
 */
interface QueueWorkerRecord {
  /** how the queue was configured, as the misconfiguration message needs it */
  description: WorkerQueueDescription
  /** whether the workers built from `workerOptions` carry a BullMQ `limiter` */
  hasLimiter: boolean
  /** the very options object the workers are built from, minus the connection */
  workerOptions: Omit<WorkerOptions, 'connection'>
  /** the worker connection this queue's workers connect on, when one is configured */
  workerConnection: RedisOrRedisClusterConnection | undefined
  /**
   * how many workers this queue was configured for. Recorded as its own field
   * rather than read back off `workerOptions`, which does not always carry one.
   */
  workerCount: number
}

/**
 * the underlying class driving the `background` singleton,
 * available as an import from `psychic-workers`.
 */
export class Background {
  /**
   * returns the **logical** name of your app's default queue, built from your
   * app name (`MyAppBackgroundJobQueue`).
   *
   * This is never the name the queue has in Redis: `connect` rewrites it per
   * connection (brace-stripped, cluster hash-tagged, test-suffixed), and every
   * key BullMQ writes is namespaced by the rewritten name. Do not compose Redis
   * keys from this — read `queue.name` off `background.queues` instead.
   */
  public static get defaultQueueName() {
    const psychicWorkersApp = PsychicAppWorkers.getOrFail()
    return `${pascalize(psychicWorkersApp.psychicApp.appName)}BackgroundJobQueue`
  }

  /**
   * @internal
   *
   * returns the provided Worker class, or the Worker class from BullMQ
   * if no override was provided. This is providable because BullMQ also
   * offers a pro version, which requires you to provide custom classes.
   */
  public static get Worker(): typeof Worker {
    const psychicWorkersApp = PsychicAppWorkers.getOrFail()
    return (psychicWorkersApp.backgroundOptions.providers?.Worker || Worker) as typeof Worker
  }

  /**
   * @internal
   *
   * returns the provided Queue class, or the Queue class from BullMQ
   * if no override was provided. This is providable because BullMQ also
   * offers a pro version, which requires you to provide custom classes.
   */
  public static get Queue(): typeof Queue {
    const psychicWorkersApp = PsychicAppWorkers.getOrFail()
    return (psychicWorkersApp.backgroundOptions.providers?.Queue || Queue) as typeof Queue
  }

  /**
   * @internal
   *
   * Used when adding jobs to the default queue
   */
  private defaultQueue: Queue | null = null

  /**
   * @internal
   *
   * Used when adding jobs to the default transitional queue
   */
  private defaultTransitionalQueue: Queue | null = null

  /**
   * @internal
   *
   * Used when adding jobs to a named queue
   */
  private namedQueues: Record<string, Queue> = {}

  /**
   * @internal
   *
   * Used when adding grouped jobs
   */
  private groupNames: Record<string, string[]> = {}

  /**
   * @internal
   *
   * Used when adding workstreams
   */
  private workstreamNames: string[] = []

  /**
   * @internal
   *
   * Used when adding jobs to a named transitioanl queue
   */
  private namedTransitionalQueues: Record<string, Queue> = {}

  /**
   * @internal
   *
   * All of the workers that are currently registered
   */
  private _workers: Worker[] = []

  /**
   * @internal
   *
   * All of the redis connections that are currently registered
   */
  private redisConnections: RedisOrRedisClusterConnection[] = []

  /**
   * @internal
   *
   * For every queue built by `connect`: how it was configured, whether its
   * workers carry a BullMQ `limiter`, and what the workers are built from.
   * Written whether or not workers are activated here, so activation can happen
   * later without re-walking the configuration. Keyed by Queue identity rather
   * than name: a transitional workstream's queue has the same formatted name as
   * its current twin but its own configuration.
   */
  private queueWorkerRecords = new Map<Queue, QueueWorkerRecord>()

  /**
   * @internal
   *
   * set immediately before {@link buildRecordedWorkers} runs its build loop, so
   * that a second activation builds nothing
   */
  private workersActivated = false

  /**
   * Establishes connection to BullMQ via redis: builds the `Queue` objects for
   * the default and named workstreams and, only when `activateWorkers` is true,
   * the `Worker` objects that run jobs off them. Synchronous: it returns
   * nothing, so it is called without `await` even from async code.
   *
   * Connecting and activating are separate. `activateWorkers` defaults to
   * `false`, so connecting gets the producer side only. Queues are built once
   * per instance, but a later activation still builds workers, so a process that
   * connects first and calls `work()` afterwards gets its workers.
   *
   * You rarely call this yourself — Psychic connects on the
   * `server:init:after-routes` hook, on every enqueue path, in CLI codegen and
   * in the `WorkerTestUtils` helpers.
   */
  public connect({
    activateWorkers = false,
  }: {
    activateWorkers?: boolean
  } = {}) {
    if (!this.defaultQueue) {
      const psychicWorkersApp = PsychicAppWorkers.getOrFail()
      const defaultBullMQQueueOptions = psychicWorkersApp.backgroundOptions.defaultBullMQQueueOptions || {}

      if ((psychicWorkersApp.backgroundOptions as PsychicBackgroundNativeBullMQOptions).nativeBullMQ) {
        this.nativeBullMQConnect(
          defaultBullMQQueueOptions,
          psychicWorkersApp.backgroundOptions as PsychicBackgroundNativeBullMQOptions,
        )
      } else {
        this.simpleConnect(
          defaultBullMQQueueOptions,
          psychicWorkersApp.backgroundOptions as PsychicBackgroundSimpleOptions,
        )
      }
    }

    if (activateWorkers) this.buildRecordedWorkers()
  }

  /**
   * Returns all the queues in your application: the default queue, every named
   * queue, and their transitional twins when transitional workstreams are
   * configured.
   *
   * `connect` is what populates this, and before it has run the getter returns
   * an **empty array**, with no error and no warning — indistinguishable from
   * an application with nothing queued. Each `Queue` here carries the rewritten
   * Redis name rather than the name you configured.
   */
  public get queues(): Queue[] {
    return compact([
      this.defaultQueue,
      ...Object.values(this.namedQueues).map(queue => queue),
      this.defaultTransitionalQueue,
      ...Object.values(this.namedTransitionalQueues).map(queue => queue),
    ])
  }

  /**
   * Returns all the workers in your application: every BullMQ `Worker` this
   * process has built.
   *
   * Only a process that activated workers has any — `work()`, or a direct
   * `connect({ activateWorkers: true })`. Anywhere else the getter returns an
   * **empty array**, with no error and no warning, so a worker entrypoint that
   * attaches failure listeners by looping over it before `work()` runs attaches
   * nothing and logs nothing to say so.
   */
  public get workers(): Worker[] {
    // the explicit `Worker[]` keeps the emitted declaration free of BullMQ 6's
    // extra type parameters, which BullMQ 5 consumers' `Worker` does not take
    return [...this._workers]
  }

  /**
   * @internal
   *
   * the last part of the shutdown total (`shutdownTimeoutMs`), kept back for
   * the `workers:shutdown` hooks, quitting Redis and closing the database.
   * Running jobs get the rest: the drain deadline is this long before the
   * total.
   */
  public static readonly SHUTDOWN_CLEANUP_RESERVE_MS = SHUTDOWN_CLEANUP_RESERVE_MS

  /**
   * @internal
   *
   * true once the shutdown in progress has reached its drain deadline. A
   * processor still running its job then hands the job back, and so does a
   * processor that starts later.
   */
  private drainDeadlineReached = false

  /**
   * @internal
   *
   * one callback for each processor that is waiting on its job. Each callback
   * is called when the drain deadline is reached, and each processor removes
   * its own callback when it settles.
   *
   * This is a set, not one shared promise. A shared promise would keep a
   * reaction for every job a worker ever ran, which a worker that never shuts
   * down would hold forever.
   */
  private drainDeadlineListeners = new Set<() => void>()

  /**
   * @internal
   *
   * the hard-stop time: the time, in epoch milliseconds, by which the
   * shutdown in progress must finish. It is the moment the shutdown began plus
   * `shutdownTimeoutMs`. It is undefined until a shutdown begins.
   *
   * {@link shutdown} sets it when it begins, before its first await.
   * {@link shutdownWithTimeout} sets the timer that forces the process to exit
   * for this time. {@link handBackAtDrainDeadline} delays a handed-back job
   * until SHUTDOWN_HAND_BACK_MARGIN_MS after it. A blocked event loop can make
   * the exit timer fire later than this.
   */
  private shutdownHardStopAt: number | undefined

  /**
   * @internal
   *
   * the problems the shutdown in progress has met so far. A problem is
   * recorded here and the shutdown carries on, so every cleanup step still
   * runs. If any problem was recorded, the shutdown rejects at the end, and
   * the process exits 1.
   */
  private shutdownProblems: string[] = []

  /**
   * @internal
   *
   * true once a fatal error has started a graceful shutdown. It has two
   * uses. A second fatal error during that shutdown exits at once instead of
   * starting cleanup again. And a job still running at the drain deadline is
   * failed instead of handed back (see {@link failAfterCrashAtDrainDeadline}).
   */
  private fatalErrorShutdownBegun = false

  /**
   * @internal
   *
   * the shutdown {@link shutdown} has begun, whether or not it has settled. A
   * later call joins it instead of starting another, so the hooks run once
   * and the first hard-stop time stands. {@link buildRecordedWorkers} clears
   * it, because a shutdown begun before the workers were built cannot close
   * them.
   */
  private shutdownBegun: Promise<void> | undefined

  /**
   * @internal
   *
   * runs after SIGTERM or SIGINT. It exits 0 after a clean shutdown. It exits
   * 1 if the shutdown fails or runs out of time, or if a fatal error arrived
   * while it ran.
   */
  private async shutdownAndExit() {
    let exitCode = 0

    try {
      await this.shutdownWithTimeout()
    } catch (error) {
      PsychicApp.logWithLevel('error', '[psychic-workers] error during graceful shutdown:', error)
      exitCode = 1
    }

    // https://docs.bullmq.io/guide/going-to-production#gracefully-shut-down-workers
    process.exit(this.fatalErrorShutdownBegun ? 1 : exitCode)
  }

  /**
   * @internal
   *
   * runs after an uncaught exception or unhandled rejection. It shuts down as
   * gracefully as it can within `shutdownTimeoutMs`, then exits 1 so
   * orchestrators know to restart the process.
   *
   * The shutdown runs as it does on SIGTERM, with one difference. A job still
   * running at the drain deadline is failed, using one attempt, instead of
   * handed back, because it may be the job that crashed the process (see
   * {@link failAfterCrashAtDrainDeadline}).
   */
  private async shutdownAndExitAfterFatalError() {
    if (!this.fatalErrorShutdownBegun) {
      this.fatalErrorShutdownBegun = true

      try {
        await this.shutdownWithTimeout()
      } catch (error) {
        PsychicApp.logWithLevel(
          'error',
          '[psychic-workers] error during graceful shutdown after fatal error:',
          error,
        )
      }
    }

    process.exit(1)
  }

  /**
   * @internal
   *
   * runs {@link Background.shutdown}, and rejects if it has not settled
   * within the app's `shutdownTimeoutMs`. This way a hung hook, database close
   * or worker close can never keep a dying process alive.
   *
   * The timer fires at the hard-stop time, {@link shutdownHardStopAt}, which
   * `shutdown` records before its first await. If a shutdown has already begun,
   * this joins it and keeps its hard-stop time. A handed-back job's delay is
   * counted from that same time, so the delay ends a fixed margin after the
   * exit is due.
   */
  private async shutdownWithTimeout() {
    const totalMs = PsychicAppWorkers.getOrFail().shutdownTimeoutMs

    const shuttingDown = this.shutdown()
    // recorded by shutdown() before its first await
    const hardStopAt = this.shutdownHardStopAt ?? Date.now() + totalMs

    await Promise.race([
      shuttingDown,
      new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(new Error(`[psychic-workers] graceful shutdown timed out after ${totalMs}ms`)),
          Math.max(0, hardStopAt - Date.now()),
        ).unref()
      }),
    ])
  }

  /**
   * Shuts the workers down, in this order:
   *
   * 1. Every worker stops taking new jobs, all at once.
   * 2. Running jobs have until the drain deadline to finish. The drain
   *    deadline is 5 seconds before the end of the app's `shutdownTimeoutMs`.
   * 3. A job still running at the drain deadline is handed back. It is moved
   *    back to its queue, delayed until 5 seconds after the shutdown's total,
   *    and told to stop through its `job.signal`. Whatever it does after that
   *    is ignored. The delay lets this process exit before the job runs
   *    again, unless the process's event loop is blocked for that long.
   *
   *    When a crash started the shutdown (Psychic's `uncaughtException` or
   *    `unhandledRejection` handler), the job is failed instead. It is told
   *    to stop and failed, using one attempt. BullMQ then retries it according
   *    to its attempts and backoff, without waiting for this process to exit
   *    (see {@link failAfterCrashAtDrainDeadline}).
   * 4. The `workers:shutdown` hooks run.
   * 5. The Redis connections are quit, then the database connections are
   *    closed.
   *
   * If a Redis step of the cleanup could not finish because Redis is
   * unreachable, this rejects once every step has run, so the process exits 1.
   * If a worker has still not finished closing by step 5, its Redis
   * connections are not quit. The process exit drops them instead (see
   * bullmq #4831).
   *
   * {@link work} calls this for you on SIGTERM, SIGINT and a fatal error. Call
   * it yourself when a worker process catches an error while it starts, before
   * it exits. It does not exit the process, and it can run past
   * `shutdownTimeoutMs`, for example when a hook hangs. So also set a timer that
   * exits the process. Step 5 of
   * {@link PsychicAppWorkers.requireBackgroundableDecorator} shows the code.
   *
   * A worker process shuts down once. Calling this again, or a SIGTERM that
   * arrives during the shutdown, joins the shutdown that has already begun. The
   * hooks run once, the time limit counts from the first call, and every caller
   * gets the same result.
   */
  public async shutdown() {
    await (this.shutdownBegun ??= this.runShutdown())
  }

  /**
   * @internal
   *
   * runs the steps {@link shutdown} documents. Only `shutdown` calls it.
   */
  private async runShutdown() {
    const psychicWorkersApp = PsychicAppWorkers.getOrFail()
    // before any await: shutdownWithTimeout reads it to time the process exit
    const hardStopAt = (this.shutdownHardStopAt = Date.now() + psychicWorkersApp.shutdownTimeoutMs)
    if (!EnvInternal.isTest) PsychicApp.log(`[psychic-workers] shutdown`)
    const problems: string[] = (this.shutdownProblems = [])

    // Stop every worker taking jobs at once, so no job starts after the
    // shutdown has begun. Each close() resolves once that worker's running jobs
    // have finished.
    let workersHaveClosed = false
    const workersClosed = this.closeWorkers().then(() => {
      workersHaveClosed = true
    })

    const drainDeadline = hardStopAt - SHUTDOWN_CLEANUP_RESERVE_MS
    if (!(await settlesWithin(workersClosed, drainDeadline - Date.now()))) {
      // Every processor still running now hands its job back (see
      // handBackAtDrainDeadline) and settles. That lets the workers finish
      // closing.
      this.reachDrainDeadline()

      const handBackMs = 2 * SHUTDOWN_REDIS_STEP_TIMEOUT_MS
      if (!(await settlesWithin(workersClosed, handBackMs)))
        problems.push(
          `the workers had not finished closing ${handBackMs}ms after the drain deadline, so Redis may be unreachable`,
        )
    }

    // The hooks run after the jobs, so a hook can release what the jobs used.
    // They run before Redis is quit, so a hook can still use the queues.
    for (const hook of psychicWorkersApp.hooks.workerShutdown) {
      await hook()
    }

    // Redis is quit before the database is closed. BullMQ's going-to-production
    // guide closes the workers' connections before any other cleanup. By now
    // every job has either reported its outcome to Redis or been moved to
    // delayed there.
    //
    // Redis is never quit under a worker that has not finished closing. Such a
    // worker can only be waiting for Redis to record a job's outcome. On
    // BullMQ 5, ending the connection it waits on makes it retry at once, over
    // and over. That pins the event loop at 100% CPU, so even the exit timer
    // never fires, and the process runs until it is killed (bullmq #4831,
    // fixed in 6.3.10). In that case the process exit drops the connections
    // instead.
    if (!workersHaveClosed)
      problems.push(
        'the Redis connections were left for the process exit to drop, since quitting them under a worker that has not finished closing can hang BullMQ 5 (bullmq #4831)',
      )
    else if (!(await this.quitRedisConnections()))
      problems.push(
        `a Redis connection did not quit within ${SHUTDOWN_REDIS_STEP_TIMEOUT_MS}ms and was disconnected`,
      )

    await this.closeDbConnections()

    if (problems.length)
      throw new Error(`[psychic-workers] shutdown did not complete cleanly: ${problems.join('; ')}`)
  }

  /**
   * closes every worker, all at once, then quits every Redis connection this
   * instance holds. A worker's close() waits for its running jobs to finish.
   * The connections are quit only after every worker has closed, because
   * quitting Redis under a pending close hangs BullMQ 5 at 100% CPU
   * (bullmq #4831).
   */
  public async closeAllRedisConnections() {
    if (!EnvInternal.isTest) PsychicApp.log(`[psychic-workers] closeAllRedisConnections`)

    await this.closeWorkers()
    await this.quitRedisConnections()
  }

  /**
   * @internal
   *
   * starts closing every worker at once, and resolves once every close has
   * settled. A closing worker takes no new job. A close that rejects is
   * logged, and does not stop the others. Closing a worker that is already
   * closing returns its pending close.
   */
  private async closeWorkers() {
    const results = await Promise.allSettled(this.workers.map(worker => worker.close()))

    for (const result of results) {
      if (result.status === 'rejected' && !EnvInternal.isTest)
        PsychicApp.logWithLevel('error', `[psychic-workers] error closing worker:`, result.reason)
    }
  }

  /**
   * @internal
   *
   * quits every Redis connection at once. Resolves false if any connection
   * did not quit within SHUTDOWN_REDIS_STEP_TIMEOUT_MS.
   *
   * ioredis holds a command for an unreachable connection until it can reach
   * it again. So a quit still pending after that time means Redis is
   * unreachable. That connection is then disconnected, so it stops retrying
   * and the shutdown can go on. A quit that is refused is logged, and its
   * connection is disconnected.
   */
  private async quitRedisConnections(): Promise<boolean> {
    const quitInTime = await Promise.all(
      this.redisConnections.map(async connection => {
        const quit = connection.quit().catch((error: unknown) => {
          if (!EnvInternal.isTest)
            PsychicApp.logWithLevel('error', `[psychic-workers] error quitting Redis:`, error)
          connection.disconnect()
        })

        if (await settlesWithin(quit, SHUTDOWN_REDIS_STEP_TIMEOUT_MS)) return true

        PsychicApp.logWithLevel(
          'error',
          `[psychic-workers] a Redis connection did not quit within ${SHUTDOWN_REDIS_STEP_TIMEOUT_MS}ms, so Redis may be unreachable; disconnecting it`,
        )
        connection.disconnect()
        return false
      }),
    )

    return quitInTime.every(Boolean)
  }

  /**
   * @internal
   *
   * closes every database connection. It is a method of its own so specs can
   * observe the order of the shutdown steps.
   */
  private async closeDbConnections() {
    await closeAllDbConnections()
  }

  /**
   * @internal
   *
   * marks the drain deadline as reached. Every processor waiting on its job
   * is told now, and a processor that starts later sees it at once.
   */
  private reachDrainDeadline() {
    this.drainDeadlineReached = true
    for (const listener of this.drainDeadlineListeners) listener()
  }

  /**
   * @internal
   *
   * resolves 'finished' when `work` resolves, or 'drain deadline' if the
   * shutdown's drain deadline passes first; rejects if `work` rejects first
   */
  private async untilDrainDeadline(work: Promise<void>): Promise<'finished' | 'drain deadline'> {
    let onDrainDeadline: () => void = () => {}
    const drainDeadline = new Promise<'drain deadline'>(resolve => {
      onDrainDeadline = () => resolve('drain deadline')
      if (this.drainDeadlineReached) onDrainDeadline()
    })
    this.drainDeadlineListeners.add(onDrainDeadline)

    try {
      return await Promise.race([work.then(() => 'finished' as const), drainDeadline])
    } finally {
      this.drainDeadlineListeners.delete(onDrainDeadline)
    }
  }

  /**
   * @internal
   *
   * hands back a job still running at the drain deadline. The job neither
   * stalls nor uses an attempt. This takes three steps:
   *
   * 1. Move the job to delayed, until SHUTDOWN_HAND_BACK_MARGIN_MS after the
   *    hard-stop time ({@link shutdownHardStopAt}). This process should have
   *    exited by then, so a second copy cannot start while this one may still
   *    be running. This is BullMQ's step-job pattern
   *    (https://docs.bullmq.io/patterns/process-step-jobs#delaying). A second
   *    copy can still start if the event loop is blocked past the hard-stop
   *    time for longer than the margin. It can also start if the host that promotes
   *    the job has a clock that runs ahead by more than the margin.
   * 2. Abort the job's `job.signal` through `worker.cancelJob`. This must
   *    happen before the processor settles. BullMQ drops the job's
   *    AbortController as soon as the processor settles, and cancelJob then
   *    reaches nothing.
   * 3. Settle the processor with `DelayedError`. BullMQ neither completes nor
   *    fails a job for that error.
   *
   * The job's code keeps running until it stops or the process exits. What it
   * returns or throws is ignored.
   *
   * If the move is refused, BullMQ has most likely already taken the job's
   * lock back, because lock renewal failed. BullMQ's own stalled-job handling
   * then decides what happens to the job. The refusal is logged, and the job
   * is still told to stop.
   *
   * If the move does not finish within SHUTDOWN_REDIS_STEP_TIMEOUT_MS, Redis
   * is unreachable. The job is told to stop, and the shutdown goes on and
   * exits 1.
   *
   * Once a crash has started the shutdown, this is not used: see
   * {@link failAfterCrashAtDrainDeadline}.
   */
  private async handBackAtDrainDeadline(
    job: Job,
    token: string | undefined,
    queue: Queue,
    worker: Worker | undefined,
    work: Promise<void>,
  ): Promise<never> {
    const jobDescription = `job ${job.id} on queue ${queue.name}`

    work.then(
      () =>
        PsychicApp.logWithLevel(
          'info',
          `[psychic-workers] ${jobDescription} finished after it was moved back to its queue at shutdown; it runs again after its delay`,
        ),
      () =>
        PsychicApp.logWithLevel(
          'info',
          `[psychic-workers] ${jobDescription} stopped after it was moved back to its queue at shutdown; it runs again after its delay`,
        ),
    )

    const delayUntil = (this.shutdownHardStopAt ?? Date.now()) + SHUTDOWN_HAND_BACK_MARGIN_MS
    let moveError: unknown
    const moved = job.moveToDelayed(delayUntil, token).catch((error: unknown) => {
      moveError = error ?? new Error('moveToDelayed rejected')
    })

    if (!(await settlesWithin(moved, SHUTDOWN_REDIS_STEP_TIMEOUT_MS))) {
      const problem = `${jobDescription} could not be moved to delayed within ${SHUTDOWN_REDIS_STEP_TIMEOUT_MS}ms at the drain deadline, so Redis may be unreachable`
      this.shutdownProblems.push(problem)
      PsychicApp.logWithLevel('error', `[psychic-workers] ${problem}`)
    } else if (moveError) {
      PsychicApp.logWithLevel(
        'warn',
        `[psychic-workers] ${jobDescription} could not be moved to delayed at the drain deadline, most likely because BullMQ has already taken its lock back; BullMQ's own stalled-job handling decides what happens to it:`,
        moveError,
      )
    }

    worker?.cancelJob(job.id!, SHUTDOWN_ABORT_REASON)
    throw new DelayedError()
  }

  /**
   * @internal
   *
   * fails a job still running at the drain deadline, when a crash started
   * the shutdown (Psychic's `uncaughtException` or `unhandledRejection`
   * handler).
   *
   * That job may be the one that crashed the process. A job does that when it
   * throws outside its own promise chain. Handing such a job back uses no
   * attempt, so it would crash every worker that ran it, forever. Failing it
   * uses one attempt instead. BullMQ retries it according to its attempts and
   * backoff, so a job that keeps crashing its worker ends failed once its
   * attempts are used. There is no way to tell which job crashed the process,
   * so every job still running at the drain deadline is failed the same way.
   *
   * This takes two steps:
   *
   * 1. Abort the job's `job.signal` through `worker.cancelJob`, before the
   *    processor settles (see {@link handBackAtDrainDeadline}).
   * 2. Settle the processor with an ordinary Error. BullMQ fails the job for
   *    it, as for any job that throws.
   *
   * The job's code keeps running until it stops or the process exits. What it
   * returns or throws is ignored.
   *
   * Unlike a handed-back job, the retry does not wait for this process to
   * exit. BullMQ schedules it by the job's own backoff. This is deliberate:
   * BullMQ's retry settings and defaults decide when a failed job runs again.
   * With no backoff, which is BullMQ's default, the job can run again at once.
   * This process exits at the hard-stop time, SHUTDOWN_CLEANUP_RESERVE_MS
   * after the drain deadline, or later if its event loop is blocked. So
   * a job can start on another worker while this process still runs this
   * copy, if it has attempts left, ignores its signal, and has a backoff no
   * longer than that reserve. The public docs (`PsychicJob.signal`,
   * `shutdownTimeoutMs`) say so. They name two remedies: check `job.signal`
   * at safe points, or use a longer backoff.
   *
   * If BullMQ has already taken the job's lock back, it refuses to fail the
   * job, and its own stalled-job handling decides what happens to it. Either
   * way, the job is logged with its id and queue.
   */
  private failAfterCrashAtDrainDeadline(
    job: Job,
    queue: Queue,
    worker: Worker | undefined,
    work: Promise<void>,
  ): never {
    const jobDescription = `job ${job.id} on queue ${queue.name}`

    work.then(
      () =>
        PsychicApp.logWithLevel(
          'info',
          `[psychic-workers] ${jobDescription} finished after it was failed at a shutdown a crash started; BullMQ retries it if it has attempts left`,
        ),
      () =>
        PsychicApp.logWithLevel(
          'info',
          `[psychic-workers] ${jobDescription} stopped after it was failed at a shutdown a crash started; BullMQ retries it if it has attempts left`,
        ),
    )

    PsychicApp.logWithLevel(
      'warn',
      `[psychic-workers] ${jobDescription} was still running at the drain deadline after the worker process crashed; failing it, so it uses one attempt and BullMQ retries it per its attempts and backoff (unless BullMQ has already taken its lock back, when BullMQ's own stalled-job handling decides what happens to it)`,
    )

    worker?.cancelJob(job.id!, CRASH_ABORT_REASON)
    throw new Error(CRASH_FAILURE_MESSAGE)
  }

  /**
   * @internal
   *
   * connects to BullMQ using workstream-based arguments
   */
  private simpleConnect(
    defaultBullMQQueueOptions: Omit<QueueOptions, 'connection'>,
    backgroundOptions: PsychicBackgroundSimpleOptions,
  ) {
    // refused before any queue or worker of this connect exists, for the current and the
    // transitional workstreams alike
    this.assertNamedWorkstreamRateLimits(backgroundOptions.namedWorkstreams, false)
    this.assertNamedWorkstreamRateLimits(backgroundOptions.transitionalWorkstreams?.namedWorkstreams, true)

    for (const { name, transitional, level, own: namedWorkstream, ...connections } of backgroundQueues(
      backgroundOptions,
    )) {
      this.redisConnections.push(...connections.ownConnections)

      // transitional queues must have the same names they had prior to making them
      // transitional since the name is what identifies the queues and enables the
      // queues to be worked off
      const queue = new Background.Queue(
        nameToRedisQueueName(name ?? Background.defaultQueueName, connections.queueConnection),
        { ...defaultBullMQQueueOptions, connection: connections.queueConnection },
      )

      if (name === undefined) {
        if (transitional) this.defaultTransitionalQueue = queue
        else this.defaultQueue = queue
      } else if (transitional) {
        this.namedTransitionalQueues[name] = queue
      } else {
        this.namedQueues[name] = queue
        this.workstreamNames.push(name)
      }

      const workstream = namedWorkstream ?? level.defaultWorkstream
      const workerOptions = {
        autorun: !EnvInternal.isTest,
        ...level.defaultBullMQWorkerOptions,
        ...(namedWorkstream
          ? {
              // open-source BullMQ rate limiting (queue-wide, shared by every worker on this queue);
              // conditional spread so the key is absent when no rateLimit is configured
              ...(namedWorkstream.rateLimit ? { limiter: namedWorkstream.rateLimit } : {}),
              // BullMQ Pro option (ignored by open-source BullMQ); Psychic can't be aware of BullMQ Pro options
              group: {
                // Pro's worker `group` option is `{ limit, concurrency }` with no `id` (grouping
                // happens at job add, see `_addToQueue`); not verified against an installed Pro build
                id: namedWorkstream.name,
                limit: namedWorkstream.rateLimit,
              },
            }
          : {}),
        concurrency: workstream?.concurrency || DEFAULT_CONCURRENCY,
      }

      this.recordQueueWorkers(
        queue,
        workerOptions,
        connections.workerConnection,
        workstream?.workerCount ?? 1,
        {
          mode: 'simple',
          isDefaultQueue: name === undefined,
          configuredName: name ?? Background.defaultQueueName,
          transitional,
        },
      )
    }
  }

  /**
   * @internal
   *
   * connects to BullMQ using native BullMQ arguments
   */
  private nativeBullMQConnect(
    defaultBullMQQueueOptions: Omit<QueueOptions, 'connection'>,
    backgroundOptions: PsychicBackgroundNativeBullMQOptions,
  ) {
    const nativeBullMQ = backgroundOptions.nativeBullMQ

    for (const { name, own: queueOptions, ...connections } of backgroundQueues(backgroundOptions)) {
      this.redisConnections.push(...connections.ownConnections)

      if (!connections.queueConnection) {
        if (name === undefined)
          throw new DefaultBullMQNativeOptionsMissingQueueConnectionAndDefaultQueueConnection()
        throw new NamedBullMQNativeOptionsMissingQueueConnectionAndDefaultQueueConnection(name)
      }

      const queue = new Background.Queue(
        nameToRedisQueueName(name ?? Background.defaultQueueName, connections.queueConnection),
        { ...defaultBullMQQueueOptions, ...queueOptions, connection: connections.queueConnection },
      )

      let workerOptions: Omit<WorkerOptions, 'connection'> = {
        autorun: !EnvInternal.isTest,
        ...backgroundOptions.defaultBullMQWorkerOptions,
      }
      let workerCount: number

      if (name === undefined) {
        this.defaultQueue = queue
        workerOptions = { ...workerOptions, ...nativeBullMQ.defaultWorkerOptions }
        workerCount = nativeBullMQ.defaultWorkerCount ?? 1
      } else {
        this.namedQueues[name] = queue

        // extra workers
        const extraWorkerOptions: BullMQNativeWorkerOptions | undefined =
          nativeBullMQ.namedQueueWorkers?.[name]
        workerOptions = { ...workerOptions, ...extraWorkerOptions }
        workerCount = extraWorkerOptions ? (extraWorkerOptions.workerCount ?? 1) : 0

        this.groupNames[name] ||= []
        if (extraWorkerOptions?.group?.id) this.groupNames[name].push(extraWorkerOptions.group.id)
      }

      this.recordQueueWorkers(queue, workerOptions, connections.workerConnection, workerCount, {
        mode: 'native',
        isDefaultQueue: name === undefined,
        configuredName: name ?? Background.defaultQueueName,
        transitional: false,
      })
    }
  }

  /**
   * @internal
   *
   * the sole writer of {@link queueWorkerRecords}. `workerOptions` is the very
   * object the workers are built from (minus the connection), so the record and
   * the workers cannot disagree.
   */
  private recordQueueWorkers(
    queue: Queue,
    workerOptions: Omit<WorkerOptions, 'connection'>,
    workerConnection: RedisOrRedisClusterConnection | undefined,
    workerCount: number,
    description: WorkerQueueDescription,
  ) {
    this.queueWorkerRecords.set(queue, {
      description,
      hasLimiter: Boolean(workerOptions.limiter),
      workerOptions,
      workerConnection,
      workerCount,
    })
  }

  /**
   * @internal
   *
   * builds every worker `connect` recorded a queue for, in the order the queues
   * were built, so the default missing-connection throw still pre-empts the
   * named one. The activation flag is set before the loop, not after it, because
   * `_workers` is append-only and a build that throws partway must not be
   * retryable into a second copy of the workers it already constructed.
   */
  private buildRecordedWorkers() {
    if (this.workersActivated) return
    this.workersActivated = true
    // a shutdown begun before now has no workers to close. If a later one joined
    // it, the process would exit with jobs still running, and they would stall
    this.shutdownBegun = undefined

    for (const [queue, record] of this.queueWorkerRecords) {
      if (!record.workerConnection) {
        if (record.description.isDefaultQueue)
          throw new ActivatingBackgroundWorkersWithoutDefaultWorkerConnection()
        throw new ActivatingNamedQueueBackgroundWorkersWithoutWorkerConnection(
          record.description.configuredName,
        )
      }

      for (let i = 0; i < record.workerCount; i++) {
        const built: { worker?: Worker } = {}
        built.worker = new Background.Worker(
          queue.name,
          this.processorFor(queue, () => built.worker),
          {
            ...record.workerOptions,
            connection: record.workerConnection,
          },
        )
        this._workers.push(built.worker)
      }
    }
  }

  /**
   * @internal
   *
   * throws {@link NamedWorkstreamRateLimitMissingMaxOrDuration} for the first
   * workstream whose `rateLimit` lacks a positive integer `max` or `duration`.
   * The type requires both but admits any number, and open-source BullMQ does
   * not validate a `limiter`: a fractional `duration` floors to 0ms and rate
   * limits nothing, and one past Redis's integer range fails every job fetch.
   */
  private assertNamedWorkstreamRateLimits(
    namedWorkstreams: PsychicBackgroundWorkstreamOptions[] | undefined,
    transitional: boolean,
  ) {
    for (const { name, rateLimit } of namedWorkstreams ?? []) {
      if (!rateLimit) continue

      for (const field of ['max', 'duration'] as const) {
        const value: unknown = rateLimit[field]
        if (!(typeof value === 'number' && Number.isSafeInteger(value) && value > 0))
          throw new NamedWorkstreamRateLimitMissingMaxOrDuration(name, transitional, field, value)
      }
    }
  }

  /**
   * @internal
   *
   * when `err` is a {@link RateLimitedPsychicJob} thrown on a queue whose workers
   * carry no BullMQ `limiter`, returns the misconfiguration error to fail the job
   * with instead; otherwise undefined. Declared as `Error` so the concrete,
   * unexported class stays out of the emitted declarations. Four callers, one
   * across a module boundary in `WorkerTestUtils`.
   */
  public misconfiguredRateLimitSignal(err: unknown, queue: Queue): Error | undefined {
    if (!(err instanceof RateLimitedPsychicJob)) return

    const record = this.queueWorkerRecords.get(queue)
    if (!record || record.hasLimiter) return

    return new RateLimitedPsychicJobThrownFromWorkerWithoutLimiter(err, record.description)
  }

  /**
   * @internal
   *
   * the processor every worker on `queue` runs: {@link doWork}, with a
   * {@link RateLimitedPsychicJob} translated into BullMQ's own rate-limit
   * signal — the queue's limiter key is set, pausing every worker on the queue,
   * then `RateLimitError` moves the job back without counting an attempt or
   * emitting `failed`. Thrown where the workers carry no `limiter`, it is
   * instead a misconfiguration: see {@link misconfiguredRateLimitSignal}.
   *
   * The processor declares all three of BullMQ's processor parameters, and
   * none of them may have a default. BullMQ creates a job's AbortController,
   * and passes its signal to the processor, only when the processor's
   * `length` is 3 or more (`processorAcceptsSignal`). That signal becomes the
   * job's `job.signal`. So `worker.cancelJob(job.id, reason)` reaches the
   * job's code, as long as BullMQ still tracks the job. BullMQ stops tracking
   * it as soon as this processor settles.
   *
   * A job still running at the shutdown's drain deadline is handed back: see
   * {@link handBackAtDrainDeadline}. That needs the token passed to this
   * processor, and the worker running it. The worker comes from `workerOf`,
   * because the worker is built from this processor and does not exist yet
   * when the processor is made. Once a crash has started the shutdown, the job
   * is failed instead: see {@link failAfterCrashAtDrainDeadline}.
   */
  private processorFor(queue: Queue, workerOf: () => Worker | undefined) {
    return async (job: Job, token?: string, signal?: AbortSignal) => {
      const work = this.doWork(jobWithSignal(job, signal))
      let outcome: 'finished' | 'drain deadline'

      try {
        outcome = await this.untilDrainDeadline(work)
      } catch (err) {
        const misconfigured = this.misconfiguredRateLimitSignal(err, queue)
        if (misconfigured) throw misconfigured

        if (err instanceof RateLimitedPsychicJob) {
          // a fractional number of seconds rounds up: the field is a lower bound on the pause
          const pauseForSeconds = Math.ceil(err.pauseQueueForSeconds)

          // short of PTTL on the limiter key, nothing else shows that this queue is stalled
          PsychicApp.logWithLevel(
            'warn',
            `[psychic-workers] pausing queue ${queue.name} for ${pauseForSeconds}s: a job threw RateLimitedPsychicJob`,
          )
          await queue.rateLimit(pauseForSeconds * 1000)
          throw new RateLimitError()
        }

        throw err
      }

      if (outcome === 'drain deadline') {
        if (this.fatalErrorShutdownBegun) this.failAfterCrashAtDrainDeadline(job, queue, workerOf(), work)
        await this.handBackAtDrainDeadline(job, token, queue, workerOf(), work)
      }
    }
  }

  /**
   * starts background workers: connects if this process has not connected yet,
   * then builds the `Worker` objects for every queue `connect` recorded, and
   * installs the process-level fatal-error and signal handlers that shut them
   * down. An earlier producer-only `connect()` no longer leaves `work()` with
   * nothing to do. A process with no `defaultWorkerConnection` configured throws
   * here rather than returning quietly.
   */
  public work() {
    process.on('uncaughtException', (error: Error) => {
      PsychicApp.logWithLevel('error', '[psychic-workers] uncaughtException:', error)
      void this.shutdownAndExitAfterFatalError()
    })

    process.on('unhandledRejection', (reason: unknown) => {
      PsychicApp.logWithLevel('error', '[psychic-workers] unhandledRejection:', reason)
      void this.shutdownAndExitAfterFatalError()
    })

    process.on('SIGTERM', () => {
      if (!EnvInternal.isTest) PsychicApp.log('[psychic-workers] handle SIGTERM')

      void this.shutdownAndExit()
    })

    process.on('SIGINT', () => {
      if (!EnvInternal.isTest) PsychicApp.log('[psychic-workers] handle SIGINT')

      void this.shutdownAndExit()
    })

    this.connect({ activateWorkers: true })
  }

  /**
   * adds the static method of a provided class to BullMQ
   *
   * @param ObjectClass - the class you wish to background
   * @param method - the method you wish to background
   * @param globalName - the globalName of the class you are processing
   * @param args - (optional) a list of arguments to provide to your method when it is called
   * @param delaySeconds - (optional) the number of seconds you wish to wait before allowing this job to process
   * @param importKey - (optional) the import key for the class
   * @param jobConfig - (optional) the background job config to use when backgrounding this method
   */
  private async staticMethod(
    ObjectClass: Record<'name', string>,
    method: string,
    {
      globalName,
      delaySeconds,
      jobId,
      args = [],
      jobConfig = {},
    }: {
      globalName: string
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      args?: any[]
      filepath?: string
      delaySeconds?: number
      jobId?: string | undefined
      importKey?: string
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      jobConfig?: BackgroundJobConfig<any>
    },
  ) {
    const jobData = { globalName, method, args }
    if (PsychicAppWorkers.getOrFail().requireBackgroundableDecorator)
      refuseUnrunnableMethod(ObjectClass, jobData, 'class')

    this.connect()

    await this._addToQueue(`BackgroundJobQueueStaticJob`, jobData, {
      delaySeconds,
      jobId,
      jobConfig,
      groupId: this.jobConfigToGroupId(jobConfig),
      priority: this.jobConfigToPriority(jobConfig),
    })
  }

  /**
   * adds the static method of a provided class to BullMQ,
   * to be scheduled to run at a specified cron pattern
   *
   * @param ObjectClass - the class you wish to background
   * @param pattern - the cron string, evaluated in UTC, governing the scheduling for this job
   * @param method - the method you wish to background
   * @param globalName - the globalName of the class you are processing
   * @param args - (optional) a list of arguments to provide to your method when it is called
   * @param importKey - (optional) the import key for the class
   * @param jobConfig - (optional) the background job config to use when backgrounding this method
   */
  private async scheduledMethod(
    ObjectClass: Record<'name', string>,
    pattern: string,
    method: string,
    {
      globalName,
      args = [],
      jobConfig = {},
      scheduleOpts = {},
    }: {
      globalName: string
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      args?: any[]
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      jobConfig?: BackgroundJobConfig<any>
      scheduleOpts?: JobSchedulerTemplateOptions
    },
  ) {
    const jobData = { globalName, method, args }
    if (PsychicAppWorkers.getOrFail().requireBackgroundableDecorator)
      refuseUnrunnableMethod(ObjectClass, jobData, 'class')

    this.connect()

    const schedulerId = this.jobSchedulerId(globalName, method)
    const queueInstance = this.queueInstance(jobConfig)
    if (!queueInstance) throw new Error(`Missing queue for: ${jobConfig.queue?.toString()}`)

    await queueInstance.upsertJobScheduler(
      schedulerId,
      { pattern, tz: 'UTC' },
      {
        name: 'BackgroundJobQueueStaticJob',

        // the priority from the service's `backgroundJobConfig`, written where open-source
        // BullMQ reads it. Without it BullMQ enqueues every cron run at no priority at all,
        // into the `wait` list, which it drains before it looks at the prioritized set — so
        // a priority-less cron job is fetched ahead of every prioritized job on its queue.
        opts: {
          ...scheduleOpts,
          priority:
            scheduleOpts.priority ??
            this.mapPriorityWordToPriorityNumber(this.jobConfigToPriority(jobConfig)),
        },

        data: jobData,
      },
    )
  }

  /**
   * @internal
   *
   * Returns the id a scheduled job is registered with BullMQ under.
   *
   * `jobId` is used to determine uniqueness along with name and repeat pattern.
   * Since the name is really a job type and never changes, the `jobId` is the only
   * way to allow multiple jobs with the same cron repeat pattern. Uniqueness is
   * enforced by combining the global name and the method name.
   *
   * See: https://docs.bullmq.io/guide/jobs/repeatable
   *
   * @param globalName - the globalName of the class the method belongs to
   * @param method - the name of the scheduled method
   */
  public jobSchedulerId(globalName: string, method: string) {
    return `${globalName}:${method}`
  }

  /**
   * removes a scheduled job from BullMQ, preventing it from being run again
   *
   * Every queue is checked, rather than the one the job's current
   * `backgroundJobConfig` routes to, so that a job can still be unscheduled
   * after its workstream has changed, or after the class that scheduled it has
   * been deleted.
   *
   * @param jobSchedulerId - the id the job was scheduled under
   * @returns true if a scheduled job was removed, false if none was found
   */
  public async unschedule(jobSchedulerId: string): Promise<boolean> {
    this.connect()

    const removed = await Promise.all(this.queues.map(queue => queue.removeJobScheduler(jobSchedulerId)))

    return removed.some(Boolean)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private queueInstance(values: BackgroundJobConfig<any>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const workstreamConfig = values as WorkstreamBackgroundJobConfig<any>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const queueConfig = values as QueueBackgroundJobConfig<any>
    const queueInstance: Queue | undefined =
      typeof workstreamConfig.workstream === 'string'
        ? this.namedQueues[workstreamConfig.workstream]
        : typeof queueConfig.queue === 'string'
          ? this.namedQueues[queueConfig.queue]
          : this.defaultQueue!

    if (!queueInstance) {
      if (typeof workstreamConfig.workstream === 'string')
        throw new NoQueueForSpecifiedWorkstream(workstreamConfig.workstream)
      if (typeof queueConfig.queue === 'string') throw new NoQueueForSpecifiedQueueName(queueConfig.queue)
    }

    return queueInstance
  }

  /**
   * adds the instance method of a provided dream model to BullMQ
   *
   * @param modelInstance - the dream model instance you wish to background
   * @param method - the method you wish to background
   * @param globalName - the globalName of the class you are processing
   * @param args - (optional) a list of arguments to provide to your method when it is called
   * @param importKey - (optional) the import key for the class
   * @param jobConfig - (optional) the background job config to use when backgrounding this method
   */
  private async modelInstanceMethod(
    modelInstance: Dream,
    method: string,
    {
      delaySeconds,
      jobId,
      args = [],
      jobConfig = {},
    }: {
      delaySeconds?: number
      jobId?: string | undefined
      importKey?: string
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      args?: any[]
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      jobConfig?: BackgroundJobConfig<any>
    },
  ) {
    const jobData = {
      id: modelInstance.primaryKeyValue() as string | number,
      globalName: (modelInstance.constructor as typeof Dream).globalName,
      method,
      args,
    }
    if (PsychicAppWorkers.getOrFail().requireBackgroundableDecorator)
      refuseUnrunnableMethod(modelInstance, jobData, 'model instance')

    this.connect()

    await this._addToQueue('BackgroundJobQueueModelInstanceJob', jobData, {
      delaySeconds,
      jobId,
      jobConfig,
      groupId: this.jobConfigToGroupId(jobConfig),
      priority: this.jobConfigToPriority(jobConfig),
    })
  }

  // should be private, but public so we can test
  public async _addToQueue(
    jobType: JobTypes,
    jobData: BackgroundJobData,
    {
      delaySeconds,
      jobId,
      jobConfig,
      priority,
      groupId,
    }: {
      delaySeconds?: number | undefined
      jobId?: string | undefined
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      jobConfig: BackgroundJobConfig<any>
      priority: BackgroundQueuePriority
      groupId?: string | undefined
    },
  ) {
    ;(jobData.args as unknown[]).forEach(arg => {
      if (arg instanceof Dream) throw new AttemtedToBackgroundEntireDreamModel(jobData.method, arg)
    })

    // set this variable out side of the conditional so that
    // mismatches will raise exceptions even in tests
    const queueInstance = this.queueInstance(jobConfig)

    // reads the raw `delaySeconds`, before the truthiness coercion below collapses
    // 0, -0 and NaN into `undefined`, and runs outside the test short-circuit so
    // that mismatches raise even in tests.
    if (jobId !== undefined) {
      const requestedDelay = (delaySeconds ?? NaN) * 1000

      // an empty string is a `jobId` given rather than omitted, and the
      // deduplication block below would read it as falsy and enqueue an ordinary
      // delayed job with no key and no signal.
      if (
        jobId === '' ||
        !Number.isFinite(requestedDelay) ||
        Math.abs(requestedDelay) > Number.MAX_SAFE_INTEGER ||
        requestedDelay < MINIMUM_DEBOUNCE_DELAY_MS
      )
        throw new DebouncedJobRequiresMinimumDelay(jobId, delaySeconds, MINIMUM_DEBOUNCE_DELAY_MS)

      // a legal delay can still be too short for the queue it lands on: the key
      // lifetime is the fastest this `jobId` can produce jobs, and a limiter bounds
      // how fast the queue can start them. Compared against the key lifetime rather
      // than the delay, so a burst that would have been fine is refused too.
      const record = queueInstance ? this.queueWorkerRecords.get(queueInstance) : undefined
      const limiter = record?.workerOptions.limiter

      // `connect` validates `max` and `duration` for named workstreams only, so
      // a global or native-mode limiter can be anything the type admits; a
      // cadence derived from one of those is not worth refusing a job over
      if (record && limiter && limiter.max > 0 && limiter.duration > 0 && Number.isFinite(limiter.duration)) {
        const keyLifetime = requestedDelay - DEBOUNCE_KEY_MARGIN_MS

        if (keyLifetime < limiter.duration / limiter.max)
          throw new DebouncedJobOutpacesRateLimit(
            jobId,
            requestedDelay,
            keyLifetime,
            limiter,
            record.description,
          )
      }
    }

    // if delaySeconds is 0, we will intentionally treat
    // this as `undefined`
    const delay = delaySeconds ? delaySeconds * 1000 : undefined

    const workersApp = PsychicAppWorkers.getOrFail()

    // only an instance that never connected has no queue here: `connect()` either
    // builds the default queue or throws, and `queueInstance` throws for a named
    // queue it cannot find
    if (!queueInstance) throw new Error(`missing queue: ${jobConfig?.queue?.toString() || 'N/A'}`)

    // in test environments, this block will short-circuit adding to the queue,
    // causing the job to immediately invoke instead. This behavior can be bypassed
    // by setting `testInvocation=manual` in the workers config.
    if (EnvInternal.isTest && workersApp.testInvocation === 'automatic') {
      // the job is carried by the queue it would have been added to, as a
      // worker's job is. Building a queue here instead would open a Redis
      // connection for every job run inline, in a process spec files share.
      const job = new Job(queueInstance, jobType, jobData, {})

      try {
        await this.doWork(job)
      } catch (err) {
        // the job's queue decides whether a RateLimitedPsychicJob is a usable
        // signal or a misconfiguration, exactly as the worker would in production
        throw this.misconfiguredRateLimitSignal(err, queueInstance) || err
      }

      return
    }

    const jobOptions: Partial<JobsOptions> = {}

    if (delay) jobOptions.delay = delay

    if (delay && jobId) {
      jobOptions.deduplication = {
        id: jobId,
        // deliberately shorter than the delay: see DEBOUNCE_KEY_MARGIN_MS.
        // `Math.floor` is live — Redis `SET ... PX` rejects a fractional
        // argument, and `{ seconds: 3.0005 }` is fractional. `Math.max(1, …)`
        // cannot fire at the current floor, but a `ttl <= 0` fails
        // `deduplicateJob.lua:32` and sets the deduplication key with no expiry
        // at all, so anyone lowering the floor should revisit this line first.
        ttl: Math.max(1, Math.floor(delay - DEBOUNCE_KEY_MARGIN_MS)),
        extend: true,
        replace: true,
      }
    }

    const priorityNumber = this.mapPriorityWordToPriorityNumber(priority)

    const groupConfig = this.groupIdToGroupConfig(groupId)

    // Open-source `JobsOptions` does not declare `group`, so without this annotation
    // TypeScript checks nothing about the key or its body at the `add` call: spread
    // properties escape excess-property checking.
    const priorityOptions: { priority?: number; group?: { id: string; priority: number } } = {}

    // BullMQ Pro's group and group priority: the priority of this job among the other jobs
    // of its group. Open-source BullMQ stores the key and never schedules on it.
    if (groupConfig) priorityOptions.group = { ...groupConfig, priority: priorityNumber }

    // The job priority, and the only priority open-source BullMQ reads, so there it is
    // written on every job, grouped or not: a priority living only inside `group` would do
    // nothing, and every named workstream job carries a group id (see
    // `jobConfigToGroupId`). BullMQ Pro refuses a job that carries both a priority and a
    // group ("Priority and Group options can not be used together. Try group.priority
    // option") before it writes anything to Redis, so on a Pro queue a grouped job's
    // priority travels inside its group alone.
    if (!groupConfig || !this.isBullMQProQueue(queueInstance)) priorityOptions.priority = priorityNumber

    await queueInstance.add(jobType, jobData, { ...jobOptions, ...priorityOptions })
  }

  /**
   * Whether a queue is BullMQ Pro's `QueuePro`, or a subclass of it. This package does not
   * depend on BullMQ Pro, so it cannot ask `instanceof QueuePro`: it recognizes the queue
   * by `getGroups`, part of the group API that only a Pro queue has.
   */
  private isBullMQProQueue(queue: Queue): boolean {
    return typeof (queue as unknown as { getGroups?: unknown }).getGroups === 'function'
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private jobConfigToPriority(jobConfig?: BackgroundJobConfig<any>): BackgroundQueuePriority {
    if (!jobConfig) return 'default'
    return jobConfig.priority || 'default'
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private jobConfigToGroupId(jobConfig?: BackgroundJobConfig<any>): string | undefined {
    if (!jobConfig) return

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const workstreamConfig = jobConfig as WorkstreamBackgroundJobConfig<any>
    if (typeof workstreamConfig.workstream === 'string') return workstreamConfig.workstream

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const queueConfig = jobConfig as QueueBackgroundJobConfig<any>
    if (typeof queueConfig.groupId === 'string') return queueConfig.groupId

    return
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private jobConfigToGroup(jobConfig?: BackgroundJobConfig<any>): { id: string } | undefined {
    return this.groupIdToGroupConfig(this.jobConfigToGroupId(jobConfig))
  }

  private groupIdToGroupConfig(groupId: string | undefined): { id: string } | undefined {
    if (!groupId) return
    return { id: groupId }
  }

  // a priority is only honoured while the job is fetched from the prioritized set. BullMQ
  // returns a recovered stalled job to `wait`, which a worker drains ahead of the
  // prioritized set, so a job that stalls is re-run ahead of higher-priority work.
  private mapPriorityWordToPriorityNumber(priority: BackgroundQueuePriority) {
    switch (priority) {
      case 'urgent':
        return 1
      case 'default':
        return 2
      case 'not_urgent':
        return 3
      case 'last':
        return 4
      default:
        return 2
    }
  }

  /**
   * runs the app code a job names. The code is passed the job, as a
   * `PsychicJob`, as its last argument, unless the method is marked
   * `@Backgroundable` without `jobParam: true`. A job that arrives without a
   * `signal` (one run inline or by `WorkerTestUtils`) is given a signal that
   * never aborts.
   *
   * Job data is not trusted to name just any method, since anyone who can write
   * to the queue can write it. The class must extend a workers base class
   * (BaseBackgroundedModel for a model instance job), and the app must declare
   * the method. A name the base class or Dream declares is refused even when the
   * app overrides it. On a model, such as `create` or `destroy`, it fails the job
   * for good, and so does a name every service base class declares, such as
   * `setGlobalName`. Any other refusal is an ordinary error, retried per the
   * job's `attempts`, because a newer release may declare what this one does not,
   * or may have moved a service to the other service base class, where a name
   * such as `schedule` is free for the app to use. What is left to a queue
   * writer is any method the app declares on such a class, private ones
   * included, with any arguments. With
   * {@link PsychicAppWorkers.requireBackgroundableDecorator} on, it is only a
   * method the app marks `@Backgroundable`. An unmarked one is refused with an
   * ordinary error, because a newer release may mark it.
   *
   * The class and the framework's names are checked before a model instance
   * job's record is loaded. A record that is gone then completes the job
   * quietly; otherwise the method is looked up on the loaded record.
   */
  public async doWork(unsignalledJob: Job) {
    const job = jobWithSignal(unsignalledJob, undefined)
    const jobType = job.name as JobTypes
    const jobData = job.data as BackgroundJobData
    const { id, globalName } = jobData
    const args = jobData.args as unknown[]
    const requireDecorator = PsychicAppWorkers.getOrFail().requireBackgroundableDecorator
    let objectClass: object | undefined
    let dreamClass: typeof Dream | undefined

    switch (jobType) {
      case 'BackgroundJobQueueStaticJob': {
        if (globalName) {
          objectClass = PsychicApp.lookupClassByGlobalName(globalName) as object | undefined
        }

        if (!objectClass) throw new NoClassForSpecifiedGlobalName(globalName)

        const boundary = frameworkBoundary(objectClass, jobData, 'class')
        const { jobMethod, jobParam } = jobMethodToRun(objectClass, boundary, jobData, { requireDecorator })

        await jobMethod.apply(objectClass, jobParam ? [...args, job] : args)
        break
      }

      case 'BackgroundJobQueueModelInstanceJob': {
        if (globalName) {
          dreamClass = PsychicApp.lookupClassByGlobalName(globalName) as typeof Dream | undefined
        }

        if (!dreamClass) throw new NoClassForSpecifiedGlobalName(globalName)

        const boundary = frameworkBoundary(dreamClass, jobData, 'model instance')

        const modelInstance = await dreamClass.connection('primary').find(id)
        if (!modelInstance) return

        const { jobMethod, jobParam } = jobMethodToRun(modelInstance, boundary, jobData, { requireDecorator })

        await jobMethod.apply(modelInstance, jobParam ? [...args, job] : args)
        break
      }
    }
  }
}

const background = new Background()
export default background

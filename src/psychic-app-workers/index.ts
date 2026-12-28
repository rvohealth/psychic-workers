import { PsychicApp } from '@rvoh/psychic'
import { Queue, QueueOptions, Worker, WorkerOptions } from 'bullmq'
import { Cluster, Redis } from 'ioredis'
import background from '../background/index.js'
import { distinctQueueConnections } from '../background/helpers/backgroundQueues.js'
import waitForClusterQueueConnectionsReady from '../background/helpers/waitForClusterQueueConnectionsReady.js'
import ASTWorkersSchemaBuilder from '../cli/ASTWorkersSchemaBuilder.js'
import PsychicTypesDeprecation from '../cli/PsychicTypesDeprecation.js'
import { SHUTDOWN_CLEANUP_RESERVE_MS } from '../background/helpers/shutdownTimings.js'
import ShutdownTimeoutTooShort from '../error/background/ShutdownTimeoutTooShort.js'
import { PsychicBackgroundOptions } from '../types/background.js'
import { cachePsychicWorkersApp, getCachedPsychicWorkersAppOrFail } from './cache.js'

export default class PsychicAppWorkers {
  /**
   * Runs the callback that configures the workers plugin, then waits for every
   * ioredis `Cluster` queue connection it configured to be `'ready'` before
   * resolving, so app code is never handed a producer ioredis would reject.
   *
   * A Cluster that cannot become ready rejects `init` (with ioredis's last
   * error, or a timeout) and is disconnected, so any process that inits the
   * workers plugin, including dream CLI commands such as `db:migrate`, needs a
   * reachable Redis Cluster to finish booting. Standalone `Redis` connections and
   * `lazyConnect` Clusters still at `'wait'` are not waited on, and init never
   * connects them.
   */
  public static async init(psychicApp: PsychicApp, cb: (app: PsychicAppWorkers) => void | Promise<void>) {
    const psychicWorkersApp = new PsychicAppWorkers(psychicApp)

    await cb(psychicWorkersApp)

    await waitForClusterQueueConnectionsReady(distinctQueueConnections(psychicWorkersApp.backgroundOptions))

    psychicApp.on('cli:sync', async () => {
      await new ASTWorkersSchemaBuilder().build()
      await new PsychicTypesDeprecation().deprecate()
    })

    psychicApp.on('server:shutdown', async () => {
      await background.closeAllRedisConnections()
    })

    psychicApp.on('server:init:after-routes', () => {
      background.connect()
    })

    cachePsychicWorkersApp(psychicWorkersApp)

    return psychicWorkersApp
  }

  /**
   * Returns the cached psychic application if it has been set.
   * If it has not been set, an exception is raised.
   *
   * The psychic application can be set by calling PsychicApp#init
   */
  public static getOrFail() {
    return getCachedPsychicWorkersAppOrFail()
  }

  public psychicApp: PsychicApp

  constructor(psychicApp: PsychicApp) {
    this.psychicApp = psychicApp
  }

  /**
   * Returns the background options provided by the user
   */
  public get backgroundOptions() {
    return this._backgroundOptions
  }
  private _backgroundOptions: PsychicBackgroundOptions

  /**
   * Returns the testInvocation option provided by the user
   *
   * With "automatic" (the default), one-off backgrounded jobs invoke their
   * methods immediately during tests, ignoring delays. The backgrounding call
   * awaits the method's completion.
   *
   * With "manual", one-off jobs are queued for explicit processing with
   * `WorkerTestUtils.work()`, or `WorkerTestUtils.workScheduled()` for delayed
   * jobs, so tests can choose when to invoke them.
   *
   * Under either mode, `schedule()` registers or updates a scheduler in Redis
   * without invoking the scheduled method inline. Use
   * `WorkerTestUtils.workScheduled()` to exercise its dispatch, or invoke the
   * method directly to test its body.
   */
  public get testInvocation() {
    return this._testInvocation
  }
  private _testInvocation: PsychicWorkersAppTestInvocationType = 'automatic'

  /**
   * if set to true, it will bypass deprecation checks that run
   * during the sync hook. Defaults to false, we only recommend
   * overriding this if you are having issues with the deprecation
   * check.
   */
  public get bypassDeprecationChecks() {
    return this._bypassDeprecationChecks
  }
  private _bypassDeprecationChecks: boolean = false

  /**
   * When true, only a method marked `@Backgroundable` can run as a background
   * job. Backgrounding or scheduling any other method throws, before anything is
   * written to Redis, and a worker refuses to run a job that names one. Defaults
   * to false. Set it with
   * `workersApp.set('requireBackgroundableDecorator', true)`.
   *
   * It catches a method that was backgrounded by mistake. It also limits what
   * someone who can write to the app's Redis can run to the marked methods,
   * though still with any arguments. So keep Redis private to the app.
   *
   * To turn it on in an existing app:
   *
   * 1. **Upgrade,** and follow the upgrade notes in the changelog. The decorator
   *    and this setting change nothing until the app uses them.
   *
   * 2. **Mark every method that runs as a job.** Find the calls to `background`,
   *    `backgroundWith`, `backgroundWithDelay` and `schedule`, and mark the
   *    method each call names. In `this.background('_syncHost', host.id)` that is
   *    `_syncHost`, not the method that makes the call.
   *
   *    A mark takes effect at once, even with this setting off. A method marked
   *    `@Backgroundable()` is no longer passed its job. One that uses its job
   *    needs `@Backgroundable({ jobParam: true })`, and the compiler says so only
   *    when the parameter is typed `PsychicJob` or `Job`. Check two cases
   *    yourself:
   *
   *    - a job parameter typed any other way: `any`, or part of the job, such as
   *      `job?: Pick<PsychicJob, 'signal'>`. Type it `PsychicJob`, and mark the
   *      method `@Backgroundable({ jobParam: true })`.
   *    - a subclass that overrides a marked method without a decorator of its own.
   *      If the override uses its job, give it its own
   *      `@Backgroundable({ jobParam: true })`.
   *
   * 3. **Turn it on outside production, and run the specs:**
   *
   *    ```ts
   *    workersApp.set('requireBackgroundableDecorator', process.env.NODE_ENV !== 'production')
   *    ```
   *
   *    A spec that mocks `background` or `schedule` never reaches the check, so
   *    passing specs do not prove that every method is marked. Then deploy. In
   *    production, a method you missed still runs.
   *
   * 4. **Remove old schedules from production's Redis.** A schedule stays there
   *    until it is removed, even after its method is gone, and with the setting
   *    on every run of an unmarked method is refused. In a production console,
   *    list the schedules, and remove each one whose method no longer exists or
   *    is not marked:
   *
   *    ```ts
   *    background.connect()
   *    for (const queue of background.queues)
   *      for (const { key } of await queue.getJobSchedulers()) console.log(key)
   *
   *    await ApplicationScheduledService.unschedule('services/OldReport:send')
   *    ```
   *
   * 5. **Shut down properly when a worker process fails to start.** With the
   *    setting on, scheduling an unmarked method throws, usually while the
   *    process starts. If `background.work()` has already run, exiting at once
   *    abandons the jobs that are running, and they stall. So schedule before
   *    `background.work()`, and call `background.shutdown()` before exiting:
   *
   *    ```ts
   *    import { background, PsychicAppWorkers } from '@rvoh/psychic-workers'
   *
   *    async function startWorkers() {
   *      await initializePsychicApp()
   *      await DailyReport.schedule('0 9 * * *', 'send')
   *      background.work()
   *    }
   *
   *    startWorkers().catch(async (error: unknown) => {
   *      console.error('Failed to start the workers:', error)
   *
   *      try {
   *        // exit on time even if the shutdown below hangs
   *        setTimeout(() => process.exit(1), PsychicAppWorkers.getOrFail().shutdownTimeoutMs)
   *
   *        await background.shutdown()
   *      } catch (shutdownError) {
   *        console.error('Failed to shut down cleanly:', shutdownError)
   *      }
   *      process.exit(1)
   *    })
   *    ```
   *
   *    Running jobs get time to finish, and one that does not is moved back to
   *    its queue (see {@link PsychicAppWorkers.shutdownTimeoutMs}). With no job
   *    running, the process exits right after the cleanup. If the app failed
   *    before the workers plugin was set up, `getOrFail()` throws, and the
   *    process exits 1 at once.
   *
   * 6. **Turn it on everywhere,** with `true`, and deploy.
   *
   * From then on, a deploy that marks a method for the first time can enqueue it
   * while a worker on the old release is still running. That worker refuses the
   * job, and BullMQ retries it according to its `attempts` and `backoff`, so give
   * jobs more than one attempt.
   */
  public get requireBackgroundableDecorator() {
    return this._requireBackgroundableDecorator
  }
  private _requireBackgroundableDecorator: boolean = false

  /**
   * The total time, in milliseconds, a worker process takes to shut down on
   * SIGTERM, SIGINT or a fatal error. Defaults to 15000. Set it with
   * `workersApp.set('shutdownTimeoutMs', 25000)`.
   *
   * Running jobs get all of it but the last 5 seconds, which are kept back
   * for cleanup. So the total must be at least 5001. The shutdown runs in
   * this order (see {@link PsychicAppWorkers.on}):
   *
   * 1. Every worker stops taking new jobs, all at once.
   * 2. Running jobs have until 5 seconds before the total to finish.
   * 3. A job still running then is moved back to its queue, delayed until
   *    5 seconds after the total. It is told to stop through its
   *    `job.signal`. It uses none of its attempts and never stalls. Whatever
   *    it does after that is ignored. Once the delay is over, the next worker
   *    to pick it up runs it again from the start.
   *
   *    The delay keeps a second copy from starting while this process may
   *    still be running the first. Two things can defeat it. One is this
   *    process's event loop being blocked past the total for longer than the
   *    delay, for example by a job that ignores the signal and runs a long
   *    synchronous step. The other is the host that picks the job up having a
   *    clock that far ahead.
   * 4. The `workers:shutdown` hooks run. Then the Redis connections are quit,
   *    then the database connections are closed, and the process exits 0.
   *
   * If cleanup runs past the total, or Redis cannot be reached during it, the
   * process exits 1 instead.
   *
   * A crash (an uncaught exception or unhandled rejection, which Psychic's
   * handlers catch) also starts this shutdown. It runs the same way and exits
   * 1, with one difference at step 3. A job still running then may be the one
   * that crashed the process, so it is not moved back. Instead it is told to
   * stop through its `job.signal`, and failed with an ordinary Error ("the
   * worker process crashed while this job was running"). That uses one of its
   * attempts. BullMQ retries it according to the job's `attempts` and
   * `backoff`. So a job that keeps crashing its worker ends failed once its
   * attempts are used, instead of being handed back forever. BullMQ's default
   * is a single attempt, so by default the job fails at once. There is no way
   * to tell which job crashed the process, so every job still running at that
   * point is failed the same way.
   *
   * Unlike step 3's hand-back, nothing holds the retry back until this process
   * has exited. BullMQ makes the job runnable once its backoff has passed, or
   * at once with no backoff (BullMQ's default). Meanwhile this process may run
   * for up to the last 5 seconds of the total, or longer if its event loop is
   * blocked past the total. So a job can briefly run on another worker while
   * this process still runs its copy, if the job has attempts left, ignores
   * its `job.signal`, and has a backoff of 5 seconds or less. To avoid this,
   * check `job.signal` at safe points, or use a backoff longer than 5 seconds.
   * A shutdown started by SIGTERM or SIGINT is not affected.
   *
   * Your platform's kill timer must be longer than the total. Otherwise the
   * platform kills the process before the shutdown can finish. Kubernetes
   * (`terminationGracePeriodSeconds`), ECS (`stopTimeout`) and Heroku all
   * default to 30 seconds, and `docker stop` defaults to 10. Under pm2, raise
   * `kill_timeout` above the total: by default pm2 sends SIGKILL 1.6 seconds
   * after asking the process to stop.
   *
   * With the default total of 15000, a job still running about 10 seconds
   * into a shutdown is moved back to its queue and starts over. To give long
   * jobs more time, raise the total, and raise the platform's kill timer with
   * it.
   */
  public get shutdownTimeoutMs() {
    return this._shutdownTimeoutMs
  }
  private _shutdownTimeoutMs: number = 15000

  private _hooks: PsychicWorkersAppHooks = {
    workerShutdown: [],
  }
  public get hooks() {
    return this._hooks
  }

  /**
   * Registers a hook.
   *
   * `'workers:shutdown'` hooks run when a worker process shuts down, on
   * SIGTERM, SIGINT or a fatal error. They run after every worker has stopped
   * taking jobs. By then every running job has either finished or been handed
   * back. A job is handed back if it is still running at the drain deadline,
   * 5 seconds before {@link PsychicAppWorkers.shutdownTimeoutMs}: it is moved
   * back to its queue and told to stop through its `job.signal`.
   *
   * So a hook can release clients the jobs used, without pulling them out
   * from under a running job. A hook can also still use the queues: the Redis
   * connections are quit after the hooks, and the database connections are
   * closed after that.
   *
   * Hooks share the last 5 seconds of the total with quitting Redis and
   * closing the database. A hook still running when the total is reached is
   * cut off, and the process exits 1. None of this happens if the platform
   * kills the process first, so its kill timer must be longer than the total.
   * The kill timer is 30 seconds by default on Kubernetes, ECS and Heroku.
   * Under pm2, raise `kill_timeout`, which defaults to 1.6 seconds.
   *
   * After a crash (an uncaught exception or unhandled rejection), the hooks
   * run at the same point. But a job still running at the drain deadline is
   * not moved back to its queue. It is told to stop and failed, using one
   * attempt. If it has attempts left, its retry may already be running on
   * another worker while the hooks run: see
   * {@link PsychicAppWorkers.shutdownTimeoutMs}.
   */
  public on<T extends PsychicWorkersHookEventType>(
    hookEventType: T,
    cb: T extends 'workers:shutdown' ? () => void | Promise<void> : never,
  ) {
    switch (hookEventType) {
      case 'workers:shutdown':
        this._hooks.workerShutdown.push(cb)
        break

      default:
        throw new Error(`unrecognized event provided to PsychicWorkersApp#on: ${hookEventType}`)
    }
  }

  public set<Opt extends PsychicWorkersAppOption>(
    option: Opt,
    value: Opt extends 'background'
      ? PsychicBackgroundOptions
      : Opt extends 'testInvocation'
        ? PsychicWorkersAppTestInvocationType
        : Opt extends 'bypassDeprecationChecks'
          ? boolean
          : Opt extends 'requireBackgroundableDecorator'
            ? boolean
            : Opt extends 'shutdownTimeoutMs'
              ? number
              : unknown,
  ) {
    switch (option) {
      case 'background':
        this._backgroundOptions = {
          ...{
            providers: {
              Queue,
              Worker,
            },
          },

          ...(value as PsychicBackgroundOptions),
        }
        break

      case 'testInvocation':
        this._testInvocation = value as PsychicWorkersAppTestInvocationType
        break

      case 'bypassDeprecationChecks':
        this._bypassDeprecationChecks = value as boolean
        break

      case 'requireBackgroundableDecorator':
        this._requireBackgroundableDecorator = value as boolean
        break

      case 'shutdownTimeoutMs': {
        const totalMs = value as number
        if (!Number.isSafeInteger(totalMs) || totalMs <= SHUTDOWN_CLEANUP_RESERVE_MS)
          throw new ShutdownTimeoutTooShort(totalMs, SHUTDOWN_CLEANUP_RESERVE_MS)
        this._shutdownTimeoutMs = totalMs
        break
      }

      default:
        throw new Error(`Unhandled option type passed to PsychicWorkersApp#set: ${option}`)
    }
  }
}

export interface PsychicWorkersTypeSync {
  workstreamNames: string[]
  queueGroupMap: Record<string, string[]>
}

export type PsychicWorkersAppOption =
  | 'background'
  | 'testInvocation'
  | 'bypassDeprecationChecks'
  | 'requireBackgroundableDecorator'
  | 'shutdownTimeoutMs'

export type PsychicWorkersAppTestInvocationType = 'automatic' | 'manual'

export type PsychicWorkersHookEventType = 'workers:shutdown'

export interface PsychicWorkersAppHooks {
  workerShutdown: (() => void | Promise<void>)[]
}

/**
 * Native worker options omit `connection`: Psychic supplies the resolved
 * queue-side worker connection when constructing each worker. A `connection`
 * previously supplied here was ignored; deleting it preserves runtime behavior.
 *
 * To deliberately configure a worker's Redis/Cluster instance, use
 * `nativeBullMQ.defaultQueueOptions.workerConnection`,
 * `nativeBullMQ.namedQueueOptions[name].workerConnection`, or the app-wide
 * `defaultWorkerConnection`. See {@link QueueOptionsWithConnectionInstance}.
 */
export interface BullMQNativeWorkerOptions extends Omit<WorkerOptions, 'connection'> {
  group?: {
    id?: string
    maxSize?: number
    limit?: {
      max?: number
      duration?: number
    }
    concurrency?: number
    priority?: number
  }
  /**
   * How many jobs each worker built from this configuration runs at once
   * (https://docs.bullmq.io/guide/workers/concurrency).
   *
   * Native BullMQ mode writes none, so BullMQ's default of **1** applies unless
   * this or `defaultBullMQWorkerOptions.concurrency` sets it. See
   * `PsychicBackgroundWorkstreamOptions.concurrency`.
   */
  concurrency?: number
  /**
   * the number of workers to create with this configuration, in this process.
   *
   * Read **only** for `nativeBullMQ.namedQueueWorkers`, where it defaults to 1
   * (a named queue with no entry in `namedQueueWorkers` gets no workers at
   * all). It is *not* read for `nativeBullMQ.defaultWorkerOptions`: the default
   * queue's worker count comes from `nativeBullMQ.defaultWorkerCount`. See
   * `PsychicBackgroundWorkstreamOptions.workerCount` for the
   * `workerCount × concurrency` product.
   */
  workerCount?: number
}

export interface PsychicBackgroundNativeBullMQOptions extends PsychicBackgroundSharedOptions {
  /**
   * See https://docs.bullmq.io/guide/going-to-production for the different settings to use between
   * queue and worker connections.
   */
  defaultQueueConnection?: RedisOrRedisClusterConnection | undefined
  /**
   * App-wide worker Redis/Cluster instance, used when
   * `nativeBullMQ.defaultQueueOptions.workerConnection` is omitted. Named queues
   * inherit that resolved default unless their own queue options provide a
   * `workerConnection`. Worker-entry `connection` options are never used.
   */
  defaultWorkerConnection?: RedisOrRedisClusterConnection | undefined

  nativeBullMQ: {
    // QueueOptionsWithConnectionInstance instead of QueueOptions because we need to be able to
    // automatically wrap the queue name with {} on a cluster, and the best way to test if on
    // a redis cluster is when we have connection instances, not just connection configs
    defaultQueueOptions?: QueueOptionsWithConnectionInstance
    /**
     * named queues are useful for dispersing queues among nodes in a Redis cluster
     * and for running queues on different Redis instances
     */
    namedQueueOptions?: Record<string, QueueOptionsWithConnectionInstance>

    /**
     * Native BullMQ options for the default workers, spread over
     * `defaultBullMQWorkerOptions` — where `concurrency`, `limiter` and every
     * other BullMQ worker option for them comes from. A `workerCount` set here
     * is never read; the count comes from `defaultWorkerCount` below.
     */
    defaultWorkerOptions?: BullMQNativeWorkerOptions

    /**
     * The number of default workers to run in this process, and the only source
     * of that count in native mode. Defaults to 1, and takes effect only in a
     * process that activates workers. See
     * `PsychicBackgroundWorkstreamOptions.workerCount`.
     */
    defaultWorkerCount?: number

    /**
     * namedQueueWorkers are necessary to work off namedQueues.
     * A named queue's workers can be rate limited with BullMQ's `limiter`
     * option (https://docs.bullmq.io/guide/rate-limiting; useful for
     * interacting with external APIs) on open-source BullMQ and BullMQ Pro alike
     */
    namedQueueWorkers?: Record<string, BullMQNativeWorkerOptions>
  }
}

interface PsychicBackgroundSharedOptions {
  /**
   * If using BullMQ, these can be omitted. However, if you are using
   * BullMQ Pro, you will need to provide the Queue and Worker
   * classes custom from them.
   *
   * A provided Queue is treated as BullMQ Pro's when it has `getGroups`, part
   * of the group API that only `QueuePro` and its subclasses have. On such a
   * queue, a job that carries a group id (every job on a named workstream, and
   * any job given a `groupId`) is added with its priority inside `group`
   * alone, since BullMQ Pro refuses a job that carries both a top-level
   * `priority` and a `group`.
   */
  providers?: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Queue: any

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Worker: any
  }

  defaultBullMQQueueOptions?: Omit<QueueOptions, 'connection'>
  defaultBullMQWorkerOptions?: Omit<WorkerOptions, 'connection'>
}

// QueueOptionsWithConnectionInstance instead of QueueOptions because we need to be able to
// automatically wrap the queue name with {} on a cluster, and the best way to test if on
// a redis cluster is when we have connection instances, not just connection configs
export type QueueOptionsWithConnectionInstance = Omit<QueueOptions, 'connection'> & {
  /**
   * See https://docs.bullmq.io/guide/going-to-production for the different settings to use between
   * queue and worker connections.
   */
  queueConnection?: RedisOrRedisClusterConnection | undefined
  /**
   * Worker Redis/Cluster instance for this queue, not a plain BullMQ connection
   * options object. In native mode a named queue's value takes precedence over
   * `nativeBullMQ.defaultQueueOptions.workerConnection`, which takes precedence
   * over the app-wide `defaultWorkerConnection`.
   *
   * This deliberately configures topology; do not move a formerly ignored
   * worker-entry `connection` here just to migrate its literal. Delete that
   * property to preserve behavior. Omit worker connections on producer-only
   * processes; activating workers still requires a resolved instance.
   */
  workerConnection?: RedisOrRedisClusterConnection | undefined
}

export interface PsychicBackgroundSimpleOptions extends PsychicBackgroundSharedOptions {
  /**
   * See https://docs.bullmq.io/guide/going-to-production for the different settings to use between
   * queue and worker connections.
   */
  defaultQueueConnection: RedisOrRedisClusterConnection
  /**
   * defaultWorkerConnection is only optional when workers will not be activated (e.g. on the webserver)
   */
  defaultWorkerConnection: RedisOrRedisClusterConnection | undefined

  /**
   * The default workstream, whose queue carries every job not backgrounded to a
   * named workstream. Both fields mean exactly what they mean on a named
   * workstream — see `PsychicBackgroundWorkstreamOptions.workerCount` and
   * `.concurrency`.
   */
  defaultWorkstream?: {
    /** The number of workers working through the default queue, in this process. Defaults to 1. */
    workerCount?: number
    /**
     * How many jobs each default worker runs at once
     * (https://docs.bullmq.io/guide/workers/concurrency). Left unset, psychic
     * falls back to 10, as everywhere in simple mode. See
     * `PsychicBackgroundWorkstreamOptions.concurrency`.
     */
    concurrency?: number
  }

  /**
   * When running background jobs on BullMQ, each named workstream corresponds
   * to a specific queue, and jobs backgrounded to a named workstream are added
   * with a group id equal to the workstream name (a BullMQ Pro concept, ignored
   * by open-source BullMQ)
   *
   * named workstreams are useful for dispersing queues among nodes in a Redis cluster,
   * for running queues on different Redis instances, and for rate limiting, on
   * open-source BullMQ and BullMQ Pro alike (see
   * `PsychicBackgroundWorkstreamOptions.rateLimit`). A rate limit targets one external
   * limit, so give each rate-limited service its own named workstream — and where a
   * service meters its endpoints separately, one workstream per limit
   */
  namedWorkstreams?: PsychicBackgroundWorkstreamOptions[]

  /**
   * When transitioning from one instance of Redis to another, we can set up transitionalWorkstreams
   * so that jobs already added to the legacy Redis instance continue to be worked. Once all jobs
   * from the legacy Redis have been run, this configuration may be removed.
   */
  transitionalWorkstreams?: TransitionalPsychicBackgroundSimpleOptions
}

export interface PsychicBackgroundWorkstreamOptions {
  /**
   * This will be the name of the queue (and the group if using BullMQ Pro)
   */
  name: string

  /**
   * The number of workers you want to run on this configuration, in **this
   * process**. Defaults to 1. These are BullMQ `Worker` objects sharing the
   * activating process's event loop, not forked processes, so raising this buys
   * concurrent waiting rather than concurrent CPU.
   *
   * `workerCount × concurrency` is the ceiling on this workstream's jobs in
   * flight in one process, and that product is what to size against a
   * downstream limit such as a connection pool or an external API's quota.
   */
  workerCount?: number
  /**
   * How many jobs each of this workstream's workers runs at once
   * (https://docs.bullmq.io/guide/workers/concurrency).
   *
   * **In simple mode this defaults to 10.** Psychic always writes a
   * `concurrency` onto a simple-mode worker, falling back to 10 when the
   * workstream does not set one — which also means it overrides any
   * `concurrency` placed in `defaultBullMQWorkerOptions`. Native BullMQ mode
   * writes none, so BullMQ's own default of 1 applies there. Moving a queue
   * between the two modes therefore changes how many jobs it runs at once by a
   * factor of ten, with nothing in either configuration saying so.
   *
   * See `workerCount` above for the `workerCount × concurrency` product.
   */
  concurrency?: number

  /**
   * Rate-limit this workstream: at most `max` jobs start in any `duration`
   * milliseconds. Works on open-source BullMQ and on BullMQ Pro.
   *
   * The limit is per queue, not per worker: every one of this workstream's
   * workers, in every process running it, shares one counter kept in Redis, so
   * `{ max: 1, duration: 1000 }` means one job per second for the workstream as
   * a whole. `concurrency` caps how many jobs each worker runs at once;
   * `rateLimit` caps how many may start per window across the whole workstream.
   * For this workstream's workers it takes precedence over a global
   * `defaultBullMQWorkerOptions.limiter`.
   *
   * A job on this workstream that is told to slow down (an HTTP 429, say) can
   * throw `RateLimitedPsychicJob` from `@rvoh/psychic-workers/errors` to pause
   * the whole workstream without burning a retry attempt; see that class for
   * the pause semantics and for the `maxStartedAttempts` bound.
   *
   * A debounced job on this workstream must carry a delay long enough that it
   * cannot enqueue faster than this limit starts jobs, or it is refused at
   * enqueue: see `DelayedJobOpts.jobId`.
   *
   * `max` and `duration` are both required positive integers (`duration` in
   * milliseconds): open-source BullMQ floors a fractional `duration` to 0ms
   * (rate limiting nothing) and fails every job fetch on one past Redis's
   * integer range. A `rateLimit` that reaches `connect()` without both fails
   * `connect()` naming the workstream and the field, before any queue or worker
   * is built.
   *
   * Implemented as BullMQ's worker `limiter` option, and on BullMQ Pro also as
   * the workstream group's rate limit (unverified against an installed Pro
   * build).
   */
  rateLimit?: {
    max: number
    duration: number
  }

  /**
   * Optional redis connection. If not provided, the default background redis connection will be used.
   * See https://docs.bullmq.io/guide/going-to-production for the different settings to use between
   * queue and worker connections.
   */
  queueConnection?: RedisOrRedisClusterConnection
  workerConnection?: RedisOrRedisClusterConnection
}

export type TransitionalPsychicBackgroundSimpleOptions = Omit<
  PsychicBackgroundSimpleOptions,
  'providers' | 'defaultBullMQQueueOptions' | 'transitionalWorkstreams'
>

export type RedisOrRedisClusterConnection = Redis | Cluster

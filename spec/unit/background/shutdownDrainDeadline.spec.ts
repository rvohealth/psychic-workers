import assert from 'node:assert/strict'
import net from 'node:net'
import { PsychicApp } from '@rvoh/psychic'
import { Job, Queue } from 'bullmq'
import { Redis } from 'ioredis'
import type { MockInstance } from 'vitest'
import { SHUTDOWN_HAND_BACK_MARGIN_MS } from '../../../src/background/helpers/shutdownTimings.js'
import { background, Background, PsychicAppWorkers } from '../../../src/package-exports/index.js'
import { PsychicJob } from '../../../src/package-exports/types.js'
import WorkerTestUtils from '../../../src/test-utils/WorkerTestUtils.js'
import User from '../../../test-app/src/app/models/User.js'
import DummyService from '../../../test-app/src/app/services/DummyService.js'
import initializePsychicApp from '../../../test-app/src/cli/helpers/initializePsychicApp.js'

// the smallest total the setting accepts plus half a second: running jobs get
// the half second, and the 5 seconds after it are for cleanup
const TOTAL_MS = 5500
const DRAIN_MS = TOTAL_MS - 5000

// BullMQ scores a delayed job by the time it is delayed until, in ms, times
// this; the low 12 bits order jobs delayed until the same millisecond. Divide
// a score by it to get that time back. See BullMQ's
// commands/includes/getDelayedScore.lua.
const BULLMQ_DELAYED_SCORE_MULTIPLIER = 0x1000

/**
 * What `Background#shutdown` does with a job still running at the drain
 * deadline, against real BullMQ and Redis. Each example starts the worker's
 * own loop on a job that is still running when the deadline arrives, then
 * sends SIGTERM through the handler `work()` installs (`process.exit` is
 * spied on, so the spec process lives on). The app methods are spied on to
 * hold the job open; nothing of BullMQ or Redis is mocked.
 *
 * Only the test app's `snazzy` workstream has a worker under test, so jobs are
 * enqueued there (User's `backgroundJobConfig` names it).
 */
describe('Background#shutdown with a job still running at the drain deadline', () => {
  let backgroundInstance: Background
  let exitSpy: MockInstance<typeof process.exit>
  let logSpy: MockInstance<typeof PsychicApp.logWithLevel>
  let handlers: Record<string, (...args: unknown[]) => void>
  let running: Promise<void>[]
  let redis: Redis

  function snazzyQueue(): Queue {
    const queue = backgroundInstance.queues.find(
      queue => queue.name === WorkerTestUtils.parallelTestSafeQueueName('snazzy'),
    )
    assert(queue)
    return queue
  }

  /** a job body that hands back its job and then runs until told to stop, or for good */
  function holdsTheJob({ honoursTheSignal }: { honoursTheSignal: boolean }) {
    let handedJob: PsychicJob | undefined
    let notifyStarted: () => void = () => {}

    async function implementation(...args: unknown[]) {
      handedJob = args.at(-1) as PsychicJob
      notifyStarted()
      await new Promise(resolve => {
        if (honoursTheSignal) handedJob!.signal.addEventListener('abort', resolve, { once: true })
      })
      handedJob.signal.throwIfAborted()
    }

    async function started() {
      while (!handedJob) await new Promise<void>(resolve => (notifyStarted = resolve))
      return handedJob
    }

    return { implementation, started }
  }

  function startWorkerLoops() {
    for (const worker of backgroundInstance.workers) {
      worker.on('error', () => {})
      running.push(worker.run())
    }
  }

  beforeEach(async () => {
    // the shutdown quits the Redis connections the app config holds when the
    // instance under test connects. Initialize the app again first, so those
    // are not the ones the root beforeEach just built the `background`
    // singleton's queues on (it builds them once per process)
    await initializePsychicApp()

    const workersApp = PsychicAppWorkers.getOrFail()
    workersApp.set('testInvocation', 'manual')
    workersApp.set('shutdownTimeoutMs', TOTAL_MS)
    await WorkerTestUtils.clean()

    vi.spyOn(PsychicApp, 'log').mockReturnValue(undefined)
    logSpy = vi.spyOn(PsychicApp, 'logWithLevel').mockReturnValue(undefined)
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    handlers = {}
    vi.spyOn(process, 'on').mockImplementation(((event: string, handler: (...args: unknown[]) => void) => {
      handlers[event] = handler
      return process
    }) as typeof process.on)

    running = []
    redis = new Redis({
      host: process.env.REDIS_HOST || '127.0.0.1',
      port: process.env.REDIS_PORT ? Number(process.env.REDIS_PORT) : 6379,
      username: process.env.REDIS_USER!,
      password: process.env.REDIS_PASSWORD!,
    })
    backgroundInstance = new Background()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.allSettled(running)
    await WorkerTestUtils.clean()
    await redis.quit()
  })

  it('moves the job to delayed until after the process’s total, aborts its signal, and ignores what it does next: no attempt used, never stalled', async () => {
    const { implementation, started } = holdsTheJob({ honoursTheSignal: true })
    vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
    await User.background('classRunInBGWithJobArg', 'bottlearum')

    backgroundInstance.work()
    startWorkerLoops()
    const handedJob = await started()
    expect(handedJob.signal.aborted).toBe(false)

    const shutdownBegan = Date.now()
    handlers['SIGTERM']!()
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS })
    expect(exitSpy).toHaveBeenCalledWith(0)
    expect(Date.now() - shutdownBegan).toBeLessThan(TOTAL_MS)

    // told to stop, and only after the drain deadline
    expect(handedJob.signal.aborted).toBe(true)

    // read through the singleton's queue: this instance's connections are quit
    const queue = backgroundQueueNamed(snazzyQueue().name)
    const jobAfter = (await Job.fromId(queue, handedJob.id!))!
    expect(await jobAfter.getState()).toEqual('delayed')
    expect(jobAfter.attemptsMade).toEqual(0)
    expect(jobAfter.stalledCounter).toEqual(0)
    expect(jobAfter.failedReason).toBeFalsy()
    expect(await queue.getFailedCount()).toEqual(0)
    expect(await queue.getCompletedCount()).toEqual(0)

    // delayed until the margin past the total, by when this process has exited
    const score = Number(await redis.zscore(queue.toKey('delayed'), handedJob.id!))
    const delayedUntil = Math.floor(score / BULLMQ_DELAYED_SCORE_MULTIPLIER)
    expect(delayedUntil).toBeGreaterThanOrEqual(shutdownBegan + TOTAL_MS + SHUTDOWN_HAND_BACK_MARGIN_MS)
    expect(delayedUntil).toBeLessThan(shutdownBegan + TOTAL_MS + SHUTDOWN_HAND_BACK_MARGIN_MS + 1000)

    // once the delay is over, the next worker runs it again from the start
    let ranAgainWith: PsychicJob | undefined
    vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation((_arg, job) => {
      ranAgainWith = job
      return Promise.resolve()
    })
    await jobAfter.promote()
    await WorkerTestUtils.work()
    expect(ranAgainWith?.id).toEqual(handedJob.id)
    expect(await (await Job.fromId(queue, handedJob.id!))!.getState()).toEqual('completed')
  })

  it('does the same for a job that ignores the signal and keeps running', async () => {
    const { implementation, started } = holdsTheJob({ honoursTheSignal: false })
    vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
    await User.background('classRunInBGWithJobArg', 'bottlearum')

    backgroundInstance.work()
    startWorkerLoops()
    const handedJob = await started()

    handlers['SIGTERM']!()
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS })
    expect(exitSpy).toHaveBeenCalledWith(0)
    expect(handedJob.signal.aborted).toBe(true)

    const queue = backgroundQueueNamed(snazzyQueue().name)
    const jobAfter = (await Job.fromId(queue, handedJob.id!))!
    expect(await jobAfter.getState()).toEqual('delayed')
    expect(jobAfter.attemptsMade).toEqual(0)
    expect(jobAfter.stalledCounter).toEqual(0)
  })

  // a job that ignores the signal and runs synchronous chunks blocks the event
  // loop, so the total's timer fires late; a hook still running at the total
  // keeps the process alive until that timer fires. The job must not become
  // runnable on another worker before this process has exited, as long as the
  // loop is blocked for less than the hand-back margin (a longer chunk still
  // opens that window)
  it('keeps the job delayed until after the process exits, even when a job’s synchronous chunk makes the total’s timer fire late', async () => {
    const CHUNK_MS = 3500
    let stopChunks = false
    let chunksDone: Promise<void> = Promise.resolve()
    let handedJob: PsychicJob | undefined
    let notifyStarted: () => void = () => {}
    const startedJob = new Promise<void>(resolve => (notifyStarted = resolve))

    vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(async (...args: unknown[]) => {
      handedJob = args.at(-1) as PsychicJob
      notifyStarted()
      await new Promise<void>(resolve =>
        handedJob!.signal.addEventListener(
          'abort',
          () => {
            // told to stop, it carries on in CPU-bound chunks, yielding between them
            chunksDone = (async () => {
              while (!stopChunks) {
                await new Promise(resolve => setImmediate(resolve))
                const chunkEndsAt = Date.now() + CHUNK_MS
                while (Date.now() < chunkEndsAt && !stopChunks) {
                  // busy
                }
              }
            })()
            resolve()
          },
          { once: true },
        ),
      )
      await chunksDone
    })
    await User.background('classRunInBGWithJobArg', 'bottlearum')

    let releaseHook: () => void = () => {}
    const hookReleased = new Promise<void>(resolve => (releaseHook = resolve))
    PsychicAppWorkers.getOrFail().on('workers:shutdown', () => hookReleased)

    let exitedAt: number | undefined
    exitSpy.mockImplementation(() => {
      exitedAt ??= Date.now()
      return undefined as never
    })

    backgroundInstance.work()
    startWorkerLoops()
    await startedJob

    try {
      handlers['SIGTERM']!()
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS + 3 * CHUNK_MS })
      expect(exitSpy).toHaveBeenCalledWith(1)

      const queue = backgroundQueueNamed(snazzyQueue().name)
      const score = Number(await redis.zscore(queue.toKey('delayed'), handedJob!.id!))
      const delayedUntil = Math.floor(score / BULLMQ_DELAYED_SCORE_MULTIPLIER)
      expect(delayedUntil).toBeGreaterThan(exitedAt!)
    } finally {
      stopChunks = true
      releaseHook()
      await chunksDone
    }
  }, 30_000)

  it('runs the hooks only once every worker is closing and no job is running', async () => {
    const { implementation, started } = holdsTheJob({ honoursTheSignal: true })
    vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
    await User.background('classRunInBGWithJobArg', 'bottlearum')

    let observed: { closing: boolean[]; active: number; aborted: boolean } | undefined
    const handed: { job?: PsychicJob } = {}
    PsychicAppWorkers.getOrFail().on('workers:shutdown', async () => {
      observed = {
        closing: backgroundInstance.workers.map(worker => worker.closing !== undefined),
        active: await snazzyQueue().getActiveCount(),
        aborted: handed.job!.signal.aborted,
      }
    })

    backgroundInstance.work()
    startWorkerLoops()
    handed.job = await started()

    handlers['SIGTERM']!()
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS })
    expect(exitSpy).toHaveBeenCalledWith(0)

    expect(observed).toEqual({
      closing: backgroundInstance.workers.map(() => true),
      active: 0,
      aborted: true,
    })
  })

  it('leaves a job that finishes before the deadline completed, as before', async () => {
    let finish: () => void = () => {}
    let notifyStarted: () => void = () => {}
    const startedJob = new Promise<void>(resolve => (notifyStarted = resolve))
    vi.spyOn(DummyService, 'backgroundJobConfig', 'get').mockReturnValue({ workstream: 'snazzy' })
    vi.spyOn(DummyService, 'classRunInBGWithJobArg').mockImplementation(async () => {
      notifyStarted()
      await new Promise<void>(resolve => (finish = resolve))
    })
    await DummyService.background('classRunInBGWithJobArg', 'bottlearum')

    backgroundInstance.work()
    startWorkerLoops()
    await startedJob

    handlers['SIGTERM']!()
    await new Promise(resolve => setTimeout(resolve, DRAIN_MS / 2))
    finish()
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS })
    expect(exitSpy).toHaveBeenCalledWith(0)

    const queue = backgroundQueueNamed(snazzyQueue().name)
    expect(await queue.getCompletedCount()).toEqual(1)
    expect(await queue.getDelayedCount()).toEqual(0)
  })

  // Psychic's `uncaughtException` and `unhandledRejection` handlers shut the
  // process down too. A job still running at that shutdown's drain deadline
  // may be the one that crashed the process, so it is failed, using one
  // attempt, and BullMQ retries it per the job's attempts and backoff: a job
  // that crashes every worker that runs it ends failed once its attempts are
  // used, instead of being handed back for good. A SIGTERM shutdown still
  // hands a job back with no attempt used (the examples above)
  context('when a crash started the shutdown', () => {
    for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
      it(`fails a job still running at the drain deadline with an ordinary Error after an ${event}, using one attempt, so BullMQ retries it after its backoff`, async () => {
        const { implementation, started } = holdsTheJob({ honoursTheSignal: false })
        vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
        await User.background('classRunInBGWithJobArg', 'bottlearum')

        backgroundInstance.work()
        startWorkerLoops()
        const failedWith: unknown[] = []
        for (const worker of backgroundInstance.workers)
          worker.on('failed', (_job, error) => failedWith.push(error))
        const handedJob = await started()

        const shutdownBegan = Date.now()
        handlers[event]!(new Error('a crash outside any job’s promise chain'))
        await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS })
        expect(exitSpy).toHaveBeenCalledWith(1)
        expect(Date.now() - shutdownBegan).toBeLessThan(TOTAL_MS)
        expect(handedJob.signal.aborted).toBe(true)

        // the test app's jobs have 20 attempts and an exponential backoff of
        // one second, so BullMQ delays the job for its first backoff
        const queue = backgroundQueueNamed(snazzyQueue().name)
        const jobAfter = (await Job.fromId(queue, handedJob.id!))!
        expect({
          state: await jobAfter.getState(),
          attemptsMade: jobAfter.attemptsMade,
          stalledCounter: jobAfter.stalledCounter,
        }).toEqual({ state: 'delayed', attemptsMade: 1, stalledCounter: 0 })
        expect(jobAfter.failedReason).toContain('the worker process crashed while this job was running')
        expect(failedWith).toEqual([expect.any(Error)])

        // delayed for its backoff, not handed back until past the total
        const score = Number(await redis.zscore(queue.toKey('delayed'), handedJob.id!))
        expect(Math.floor(score / BULLMQ_DELAYED_SCORE_MULTIPLIER)).toBeLessThan(shutdownBegan + TOTAL_MS)
      })
    }

    it('ends the job failed when that was its last attempt, as with BullMQ’s default of one attempt', async () => {
      const { implementation, started } = holdsTheJob({ honoursTheSignal: false })
      vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
      await User.background('classRunInBGWithJobArg', 'bottlearum')

      // the job as an app that leaves BullMQ's default attempts would enqueue it
      const enqueuedOn = backgroundQueueNamed(WorkerTestUtils.parallelTestSafeQueueName('snazzy'))
      const [enqueued] = await enqueuedOn.getJobs(['prioritized', 'wait'])
      assert(enqueued)
      const defaultOpts = { ...enqueued.opts }
      delete defaultOpts.attempts
      delete defaultOpts.backoff
      await redis.hset(enqueuedOn.toKey(enqueued.id!), 'opts', JSON.stringify(defaultOpts))

      backgroundInstance.work()
      startWorkerLoops()
      const handedJob = await started()

      handlers['uncaughtException']!(new Error('a crash outside any job’s promise chain'))
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS })
      expect(exitSpy).toHaveBeenCalledWith(1)
      expect(handedJob.signal.aborted).toBe(true)

      const queue = backgroundQueueNamed(snazzyQueue().name)
      const jobAfter = (await Job.fromId(queue, handedJob.id!))!
      expect({
        state: await jobAfter.getState(),
        attemptsMade: jobAfter.attemptsMade,
        stalledCounter: jobAfter.stalledCounter,
      }).toEqual({ state: 'failed', attemptsMade: 1, stalledCounter: 0 })
      expect(jobAfter.failedReason).toContain('the worker process crashed while this job was running')
      expect(await queue.getDelayedCount()).toEqual(0)
    })

    it('logs the job id and queue, so a job BullMQ has already taken the lock of back is still logged', async () => {
      const { implementation, started } = holdsTheJob({ honoursTheSignal: true })
      vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
      await User.background('classRunInBGWithJobArg', 'bottlearum')

      backgroundInstance.work()
      startWorkerLoops()
      const handedJob = await started()

      const queue = backgroundQueueNamed(snazzyQueue().name)
      const lockKey = `${queue.toKey(handedJob.id!)}:lock`
      await redis.set(lockKey, 'another-worker', 'PX', 30000)

      try {
        handlers['uncaughtException']!(new Error('a crash outside any job’s promise chain'))
        await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS })
        expect(exitSpy).toHaveBeenCalledWith(1)

        expect(handedJob.signal.aborted).toBe(true)
        const logged = logSpy.mock.calls.map(args => args.map(String).join(' '))
        expect(logged).toEqual(
          expect.arrayContaining([
            expect.stringMatching(
              new RegExp(`job ${handedJob.id} on queue ${queue.name} .*worker process crashed`),
            ),
          ]),
        )

        // BullMQ refused to fail it under another owner's lock: its own path owns the job
        const jobAfter = (await Job.fromId(queue, handedJob.id!))!
        expect(await jobAfter.getState()).toEqual('active')
        expect(jobAfter.attemptsMade).toEqual(0)
      } finally {
        await redis.del(lockKey)
        await (await Job.fromId(queue, handedJob.id!))?.remove()
      }
    })
  })

  context('when BullMQ has already taken the job’s lock back', () => {
    it('logs the job id and queue, aborts the job’s signal, and lets the shutdown finish', async () => {
      const { implementation, started } = holdsTheJob({ honoursTheSignal: true })
      vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
      await User.background('classRunInBGWithJobArg', 'bottlearum')

      backgroundInstance.work()
      startWorkerLoops()
      const handedJob = await started()

      // another owner holds the lock now, as after the stalled-job check has
      // moved the job on and another worker has fetched it
      const queue = backgroundQueueNamed(snazzyQueue().name)
      const lockKey = `${queue.toKey(handedJob.id!)}:lock`
      await redis.set(lockKey, 'another-worker', 'PX', 30000)

      try {
        handlers['SIGTERM']!()
        await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS })
        expect(exitSpy).toHaveBeenCalledWith(0)

        expect(handedJob.signal.aborted).toBe(true)
        const logged = logSpy.mock.calls.map(args => args.map(String).join(' '))
        expect(logged).toEqual(
          expect.arrayContaining([expect.stringContaining(`job ${handedJob.id} on queue ${queue.name}`)]),
        )

        // BullMQ's own path owns the job: Psychic neither moved nor failed it
        const jobAfter = (await Job.fromId(queue, handedJob.id!))!
        expect(await jobAfter.getState()).toEqual('active')
        expect(jobAfter.attemptsMade).toEqual(0)
      } finally {
        await redis.del(lockKey)
        await (await Job.fromId(queue, handedJob.id!))?.remove()
      }
    })
  })

  context('when Redis is unreachable at the deadline', () => {
    let proxy: net.Server
    let sockets: Set<net.Socket>
    let proxyPort: number
    let handedJobId: string | undefined
    let proxiedConnections: Redis[]
    let answering: boolean
    const redisHost = process.env.REDIS_HOST || '127.0.0.1'
    const redisPort = process.env.REDIS_PORT ? Number(process.env.REDIS_PORT) : 6379

    function listen(port = 0) {
      return new Promise<number>(resolve => {
        proxy = net.createServer(client => {
          const track = (socket: net.Socket) => {
            sockets.add(socket)
            socket.on('error', () => {})
            socket.on('close', () => sockets.delete(socket))
          }
          track(client)
          // accepted but never answered, as by a Redis that has stopped responding
          if (!answering) return

          const upstream = net.connect(redisPort, redisHost)
          track(upstream)
          client.pipe(upstream).pipe(client)
        })
        proxy.listen(port, '127.0.0.1', () => resolve((proxy.address() as net.AddressInfo).port))
      })
    }

    async function cutRedisOff() {
      await new Promise<void>(resolve => {
        proxy.close(() => resolve())
        for (const socket of sockets) socket.destroy()
      })
    }

    function stopRedisAnswering() {
      answering = false
      for (const socket of sockets) socket.destroy()
    }

    beforeEach(async () => {
      handedJobId = undefined
      proxiedConnections = []
      answering = true
      sockets = new Set()
      proxyPort = await listen()

      // a Redis reached only through the proxy, and otherwise the test app's
      // own: the default queue gets one worker here
      const connection = (overrides: Record<string, unknown>) => {
        const redis = new Redis({
          host: '127.0.0.1',
          port: proxyPort,
          username: process.env.REDIS_USER!,
          password: process.env.REDIS_PASSWORD!,
          ...overrides,
        })
        redis.on('error', () => {})
        proxiedConnections.push(redis)
        return redis
      }
      PsychicAppWorkers.getOrFail().set('background', {
        defaultQueueConnection: connection({ enableOfflineQueue: false }),
        defaultWorkerConnection: connection({ maxRetriesPerRequest: null }),
        defaultWorkstream: { workerCount: 1 },
        defaultBullMQQueueOptions: { defaultJobOptions: { attempts: 20 } },
      })
    })

    afterEach(async () => {
      // let anything still trying to reach Redis through the proxy finish
      if (!answering) {
        answering = true
        for (const socket of sockets) socket.destroy()
      }
      if (!proxy.listening) await listen(proxyPort)
      await Promise.allSettled(backgroundInstance.workers.map(worker => worker.close(true)))
      for (const connection of proxiedConnections) connection.disconnect()
      await new Promise<void>(resolve => {
        proxy.close(() => resolve())
        for (const socket of sockets) socket.destroy()
      })

      // Redis could not be told about the job, so it is still active under the
      // closed worker's lock: BullMQ's stalled-job check would recover it once
      // the lock expires, after this example. Remove it, since clean() leaves a
      // locked job alone and the next example would count it
      if (handedJobId) {
        const queue = backgroundQueueNamed(
          WorkerTestUtils.parallelTestSafeQueueName(Background.defaultQueueName),
        )
        await redis.del(`${queue.toKey(handedJobId)}:lock`)
        await (await Job.fromId(queue, handedJobId))?.remove()
      }
    })

    // BullMQ 5 retries a job's completion with no delay while a worker is
    // closing, so once the connection it waits on is quit or disconnected, the
    // retries never end and starve the event loop at 100% CPU: no timer fires,
    // not even the total's, and the process runs until it is killed (bullmq
    // #4831, fixed in 6.3.10). Here Redis stops answering and the job then
    // finishes, so its completion waits for Redis and its worker cannot finish
    // closing.
    // `disconnect` is stubbed so that, if the shutdown does disconnect, this
    // example fails on that rather than hanging on BullMQ 5
    it('leaves the Redis connections alone while a worker cannot finish closing, still runs the hooks and closes the database, and exits 1 within the total', async () => {
      let finish: () => void = () => {}
      let notifyStarted: () => void = () => {}
      const startedJob = new Promise<void>(resolve => (notifyStarted = resolve))
      vi.spyOn(DummyService, 'classRunInBGWithJobArg').mockImplementation(async () => {
        notifyStarted()
        await new Promise<void>(resolve => (finish = resolve))
      })
      await DummyService.background('classRunInBGWithJobArg', 'bottlearum')

      let hookRan = false
      PsychicAppWorkers.getOrFail().on('workers:shutdown', () => {
        hookRan = true
      })
      const closeDbConnections = vi.spyOn(
        backgroundInstance as unknown as { closeDbConnections: () => Promise<void> },
        'closeDbConnections',
      )

      backgroundInstance.work()
      startWorkerLoops()
      await startedJob
      stopRedisAnswering()
      // every connection, BullMQ's blocking one included, has reconnected to the
      // Redis that no longer answers and waits on it
      await vi.waitFor(() => {
        expect(proxiedConnections.map(connection => connection.status)).toEqual(
          proxiedConnections.map(() => 'connect'),
        )
        expect(sockets.size).toEqual(proxiedConnections.length + backgroundInstance.workers.length)
      })

      const quits = proxiedConnections.map(connection => vi.spyOn(connection, 'quit').mockResolvedValue('OK'))
      const disconnects = proxiedConnections.map(connection =>
        vi.spyOn(connection, 'disconnect').mockReturnValue(undefined),
      )

      try {
        // its completion now waits in ioredis's offline queue
        finish()

        const shutdownBegan = Date.now()
        handlers['SIGTERM']!()
        await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS + 1000 })
        expect(exitSpy).toHaveBeenCalledWith(1)
        expect(Date.now() - shutdownBegan).toBeLessThan(TOTAL_MS)

        expect(hookRan).toBe(true)
        expect(closeDbConnections).toHaveBeenCalled()
        for (const spy of [...quits, ...disconnects]) expect(spy).not.toHaveBeenCalled()

        const logged = logSpy.mock.calls.map(args => args.map(String).join(' ')).join('\n')
        expect(logged).not.toContain('timed out after')
        expect(logged).toContain('shutdown did not complete cleanly')
        expect(logged).toContain('the Redis connections were left for the process exit to drop')
      } finally {
        for (const spy of [...quits, ...disconnects]) spy.mockRestore()
      }
    })

    it('still runs the hooks and closes the database within the total, and exits 1', async () => {
      const { implementation, started } = holdsTheJob({ honoursTheSignal: true })
      vi.spyOn(DummyService, 'classRunInBGWithJobArg').mockImplementation(implementation)
      await DummyService.background('classRunInBGWithJobArg', 'bottlearum')

      let hookRan = false
      PsychicAppWorkers.getOrFail().on('workers:shutdown', () => {
        hookRan = true
      })
      const closeDbConnections = vi.spyOn(
        backgroundInstance as unknown as { closeDbConnections: () => Promise<void> },
        'closeDbConnections',
      )

      backgroundInstance.work()
      startWorkerLoops()
      const handedJob = await started()
      handedJobId = handedJob.id
      await cutRedisOff()

      const shutdownBegan = Date.now()
      handlers['SIGTERM']!()
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: TOTAL_MS + 1000 })
      expect(exitSpy).toHaveBeenCalledWith(1)
      expect(Date.now() - shutdownBegan).toBeLessThan(TOTAL_MS)

      expect(hookRan).toBe(true)
      expect(closeDbConnections).toHaveBeenCalled()
      expect(handedJob.signal.aborted).toBe(true)

      // it ended because cleanup could not finish cleanly, not at the total
      const logged = logSpy.mock.calls.map(args => args.map(String).join(' '))
      expect(logged.join('\n')).not.toContain('timed out after')
      expect(logged.join('\n')).toContain('shutdown did not complete cleanly')
      expect(logged.join('\n')).toContain(
        `job ${handedJob.id} on queue ${handedJob.queueName} could not be moved to delayed within`,
      )
    })
  })
})

/**
 * the `background` singleton's queue of this name, whose connection stays open
 * after the instance under test has quit its own
 */
function backgroundQueueNamed(name: string): Queue {
  const queue = background.queues.find(queue => queue.name === name)
  assert(queue)
  return queue
}

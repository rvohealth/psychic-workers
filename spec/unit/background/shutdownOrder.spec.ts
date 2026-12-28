import { PsychicApp } from '@rvoh/psychic'
import type { MockInstance } from 'vitest'
import ShutdownTimeoutTooShort from '../../../src/error/background/ShutdownTimeoutTooShort.js'
import { Background, PsychicAppWorkers } from '../../../src/package-exports/index.js'
import { fakeRedisConnection, installBullMQRecorders } from '../../helpers/bullmqRecorders.js'

/**
 * The order `Background#shutdown` runs in, and the total time it is allowed,
 * against recorder workers and stand-in Redis connections, so the steps can be
 * held open and observed one at a time. What happens to a job still running at
 * the drain deadline needs real BullMQ and Redis: see
 * shutdownDrainDeadline.spec.ts.
 */
describe('Background#shutdown order and total time', () => {
  const bullmq = installBullMQRecorders()

  let backgroundInstance: Background
  let exitSpy: MockInstance<typeof process.exit>
  let handlers: Record<string, (...args: unknown[]) => void>
  let events: string[]
  let releaseWorkers: () => void

  function closeDbConnectionsOf(instance: Background) {
    return instance as unknown as { closeDbConnections: () => Promise<void> }
  }

  beforeEach(() => {
    vi.spyOn(PsychicApp, 'log').mockReturnValue(undefined)
    vi.spyOn(PsychicApp, 'logWithLevel').mockReturnValue(undefined)
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)

    handlers = {}
    vi.spyOn(process, 'on').mockImplementation(((event: string, handler: (...args: unknown[]) => void) => {
      handlers[event] = handler
      return process
    }) as typeof process.on)

    events = []
    const queueConnection = fakeRedisConnection('queue')
    const workerConnection = fakeRedisConnection('worker')
    for (const connection of [queueConnection, workerConnection]) {
      vi.spyOn(connection, 'quit').mockImplementation(() => {
        events.push('redis quit')
        return Promise.resolve('OK')
      })
    }

    const workersApp = PsychicAppWorkers.getOrFail()
    workersApp.set('background', {
      nativeBullMQ: { defaultWorkerCount: 2 },
      defaultQueueConnection: queueConnection,
      defaultWorkerConnection: workerConnection,
    })
    workersApp.on('workers:shutdown', () => {
      events.push('hook')
    })

    backgroundInstance = new Background()
    backgroundInstance.work()

    // each worker's close() resolves only once its running jobs have finished
    let resolveWorkers!: () => void
    const workersFinished = new Promise<void>(resolve => (resolveWorkers = resolve))
    releaseWorkers = resolveWorkers
    bullmq.workers.forEach((worker, index) => {
      vi.spyOn(worker, 'close').mockImplementation((() => {
        events.push(`worker ${index} close`)
        return workersFinished.then(() => events.push(`worker ${index} closed`))
      }) as unknown as () => null)
    })

    vi.spyOn(closeDbConnectionsOf(backgroundInstance), 'closeDbConnections').mockImplementation(() => {
      events.push('db close')
      return Promise.resolve()
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('stops every worker taking jobs at once, before any hook runs or anything closes', async () => {
    expect(bullmq.workers).toHaveLength(2)
    handlers['SIGTERM']!()
    await new Promise(resolve => setImmediate(resolve))

    expect(events).toEqual(['worker 0 close', 'worker 1 close'])
    releaseWorkers()
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0))
  })

  it('runs the hooks once running jobs finish, then quits Redis, then closes the database, then exits 0', async () => {
    handlers['SIGTERM']!()
    await new Promise(resolve => setImmediate(resolve))
    releaseWorkers()

    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0))
    expect(events).toEqual([
      'worker 0 close',
      'worker 1 close',
      'worker 0 closed',
      'worker 1 closed',
      'hook',
      'redis quit',
      'redis quit',
      'db close',
    ])
  })

  context('when closing the database runs past the total', () => {
    it('exits 1 at the total, with Redis already quit', async () => {
      vi.useFakeTimers()
      vi.spyOn(closeDbConnectionsOf(backgroundInstance), 'closeDbConnections').mockImplementation(() => {
        events.push('db close')
        return new Promise(() => {})
      })
      releaseWorkers()

      handlers['SIGTERM']!()
      await vi.advanceTimersByTimeAsync(PsychicAppWorkers.getOrFail().shutdownTimeoutMs - 1)
      expect(exitSpy).not.toHaveBeenCalled()
      expect(events.slice(-3)).toEqual(['redis quit', 'redis quit', 'db close'])

      await vi.advanceTimersByTimeAsync(1)
      expect(exitSpy).toHaveBeenCalledWith(1)
    })
  })

  context('when a worker never finishes closing', () => {
    // quitting Redis under a worker still closing hangs BullMQ 5 (bullmq #4831),
    // so the connections are left for the process exit to drop
    it('still runs the hooks and closes the database after the drain deadline, leaving Redis unquit, then exits 1 before the total', async () => {
      vi.useFakeTimers()
      const totalMs = PsychicAppWorkers.getOrFail().shutdownTimeoutMs

      handlers['SIGTERM']!()
      await vi.advanceTimersByTimeAsync(totalMs - Background.SHUTDOWN_CLEANUP_RESERVE_MS - 1)
      expect(events).toEqual(['worker 0 close', 'worker 1 close'])

      await vi.advanceTimersByTimeAsync(Background.SHUTDOWN_CLEANUP_RESERVE_MS - 1)
      expect(events).toEqual(['worker 0 close', 'worker 1 close', 'hook', 'db close'])
      expect(exitSpy).toHaveBeenCalledWith(1)
    })
  })

  context('when a second shutdown is asked for', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    function holdAHookOpen() {
      let hookRuns = 0
      let releaseHook!: () => void
      const hookReleased = new Promise<void>(resolve => (releaseHook = resolve))
      PsychicAppWorkers.getOrFail().on('workers:shutdown', () => {
        hookRuns++
        return hookReleased
      })

      return { hookRuns: () => hookRuns, releaseHook }
    }

    it('joins the shutdown a failed start began: each step runs once, and the failed start still exits 1', async () => {
      const { hookRuns, releaseHook } = holdAHookOpen()
      releaseWorkers()

      const failedStart = backgroundInstance.shutdown().then(() => process.exit(1))
      await vi.waitFor(() => expect(hookRuns()).toEqual(1))

      handlers['SIGTERM']!()
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(hookRuns()).toEqual(1)
      expect(exitSpy).not.toHaveBeenCalled()

      releaseHook()
      await failedStart
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(2))
      // the first exit is the one that ends a real process
      expect(exitSpy.mock.calls[0]).toEqual([1])
      expect(events).toEqual([
        'worker 0 close',
        'worker 1 close',
        'worker 0 closed',
        'worker 1 closed',
        'hook',
        'redis quit',
        'redis quit',
        'db close',
      ])
    })

    it('keeps the first deadline', async () => {
      vi.useFakeTimers()
      holdAHookOpen()
      releaseWorkers()

      void backgroundInstance.shutdown()
      await vi.advanceTimersByTimeAsync(4000)
      handlers['SIGTERM']!()

      await vi.advanceTimersByTimeAsync(PsychicAppWorkers.getOrFail().shutdownTimeoutMs - 4001)
      expect(exitSpy).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(exitSpy).toHaveBeenCalledWith(1)
    })

    it('rejects for every caller when the shutdown rejects', async () => {
      let hookRuns = 0
      PsychicAppWorkers.getOrFail().on('workers:shutdown', () => {
        hookRuns++
        throw new Error('hook failure')
      })
      releaseWorkers()

      const results = await Promise.allSettled([backgroundInstance.shutdown(), backgroundInstance.shutdown()])
      const afterItSettled = await Promise.allSettled([backgroundInstance.shutdown()])

      expect([...results, ...afterItSettled].map(result => result.status)).toEqual([
        'rejected',
        'rejected',
        'rejected',
      ])
      expect(hookRuns).toEqual(1)
    })

    it('exits 1 when a crash joins the shutdown a signal began', async () => {
      const { hookRuns, releaseHook } = holdAHookOpen()
      releaseWorkers()

      handlers['SIGTERM']!()
      await vi.waitFor(() => expect(hookRuns()).toEqual(1))
      handlers['uncaughtException']!(new Error('a crash during the shutdown'))
      releaseHook()

      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(2))
      expect(hookRuns()).toEqual(1)
      expect(exitSpy.mock.calls).toEqual([[1], [1]])
    })

    // the earlier shutdown had no workers to close, so joining it would exit
    // with this instance's jobs still running, and they would stall
    it('closes workers that were started after an earlier shutdown', async () => {
      const lateStarter = new Background()
      vi.spyOn(closeDbConnectionsOf(lateStarter), 'closeDbConnections').mockResolvedValue(undefined)
      await lateStarter.shutdown()

      lateStarter.work()
      const closes = lateStarter.workers.map(worker => vi.spyOn(worker, 'close'))
      expect(closes).toHaveLength(2)

      handlers['SIGTERM']!()
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0))
      for (const close of closes) expect(close).toHaveBeenCalledTimes(1)
    })
  })

  context('the total-time setting', () => {
    it('defaults to 15000 ms', () => {
      expect(PsychicAppWorkers.getOrFail().shutdownTimeoutMs).toEqual(15000)
    })

    it('sets the total, of which running jobs get all but the last 5 seconds', async () => {
      vi.useFakeTimers()
      PsychicAppWorkers.getOrFail().set('shutdownTimeoutMs', 25000)

      handlers['SIGTERM']!()
      await vi.advanceTimersByTimeAsync(19999)
      expect(events).toEqual(['worker 0 close', 'worker 1 close'])

      releaseWorkers()
      vi.spyOn(closeDbConnectionsOf(backgroundInstance), 'closeDbConnections').mockImplementation(
        () => new Promise(() => {}),
      )
      await vi.advanceTimersByTimeAsync(5000)
      expect(exitSpy).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(exitSpy).toHaveBeenCalledWith(1)
    })

    for (const tooShort of [5000, 1000, 0, -1]) {
      it(`rejects ${tooShort} ms, which leaves nothing for running jobs, with an error that says what to set`, () => {
        expect(() => PsychicAppWorkers.getOrFail().set('shutdownTimeoutMs', tooShort)).toThrow(
          ShutdownTimeoutTooShort,
        )
        expect(() => PsychicAppWorkers.getOrFail().set('shutdownTimeoutMs', tooShort)).toThrow(
          "workersApp.set('shutdownTimeoutMs', 25000)",
        )
      })
    }

    for (const notAWholeNumber of [5500.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      it(`rejects ${notAWholeNumber}`, () => {
        expect(() => PsychicAppWorkers.getOrFail().set('shutdownTimeoutMs', notAWholeNumber)).toThrow(
          ShutdownTimeoutTooShort,
        )
      })
    }
  })
})

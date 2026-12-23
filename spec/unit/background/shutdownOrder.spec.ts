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

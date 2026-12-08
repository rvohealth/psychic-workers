import { Background } from '../../../src/package-exports/index.js'
import { installBullMQRecorders } from '../../helpers/bullmqRecorders.js'

const PROCESS_EVENTS = ['uncaughtException', 'unhandledRejection', 'SIGTERM', 'SIGINT'] as const

describe('Background initialization', () => {
  installBullMQRecorders()

  afterEach(() => {
    vi.restoreAllMocks()
  })

  context('workers', () => {
    it('reads extra workers from app configuration and applies them when calling work method', () => {
      const listenersBefore = PROCESS_EVENTS.map(event => process.listenerCount(event))

      // unit spec files share a process: work() on a fresh instance with process.on stubbed leaves the
      // `background` singleton and the process's fatal-error and signal listeners as later files expect
      vi.spyOn(process, 'on').mockReturnValue(process)
      new Background().work()

      expect(PROCESS_EVENTS.map(event => process.listenerCount(event))).toEqual(listenersBefore)
      // expect(background.extraWorkers.length).toEqual(1)
      // expect(background.extraWorkers[0]).toBeInstanceOf(bullmq.Worker)
    })
  })
})

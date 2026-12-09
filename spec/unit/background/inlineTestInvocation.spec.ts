import { Job, Queue, Worker } from 'bullmq'
import background, { Background } from '../../../src/background/index.js'
import PsychicAppWorkers from '../../../src/psychic-app-workers/index.js'
import DummyService from '../../../test-app/src/app/services/DummyService.js'
import LastDummyServiceInNamedWorkstream from '../../../test-app/src/app/services/LastDummyServiceInNamedWorkstream.js'

const JOB_COUNT = 25

/**
 * Under `testInvocation: 'automatic'` (the default) a backgrounded job is not
 * enqueued: it runs inline, in the process that backgrounded it. Spec files
 * share that process (`isolate: false`), so whatever one inline job leaves open
 * is still open for every job after it.
 */
describe('a job run inline under automatic test invocation', () => {
  /**
   * the TCP sockets this process holds open, its Redis connections among them.
   * ioredis opens a connection's socket on a later turn of the event loop than
   * the one that built the client, so the count is taken after a short wait.
   */
  async function openSocketCount() {
    await new Promise(resolve => setTimeout(resolve, 50))
    return process.getActiveResourcesInfo().filter(resource => resource === 'TCPSocketWrap').length
  }

  async function runJobsInline(count: number) {
    for (let i = 0; i < count; i++) await DummyService.background('classRunInBG', 'bottlearum')
  }

  /** the BullMQ job the backgrounded method was handed as its last argument */
  function jobHandedTo(spy: { mock: { calls: unknown[][] } }) {
    return spy.mock.calls[0]!.at(-1) as Job
  }

  beforeEach(() => {
    expect(PsychicAppWorkers.getOrFail().testInvocation).toEqual('automatic')
  })

  it('opens no connection per job', async () => {
    const classRunInBG = vi.spyOn(DummyService, 'classRunInBG').mockResolvedValue(undefined)

    // the first job is outside the measurement, so the count covers only what
    // each further job adds
    await runJobsInline(1)
    const socketsBefore = await openSocketCount()
    // the app's own Redis connections are open, so the count is known to see sockets
    expect(socketsBefore).toBeGreaterThan(0)

    await runJobsInline(JOB_COUNT)

    expect(classRunInBG).toHaveBeenCalledTimes(JOB_COUNT + 1)
    expect(await openSocketCount()).toBeLessThanOrEqual(socketsBefore)
  })

  it('builds no queue per job', async () => {
    let queuesBuilt = 0

    // a real BullMQ Queue that only counts its own construction, handed to the
    // app the way an app hands it BullMQ Pro's QueuePro. The singleton built its
    // queues before this example, so every construction counted here is one an
    // inline job caused.
    class CountingQueue extends Queue {
      constructor(...args: ConstructorParameters<typeof Queue>) {
        super(...args)
        queuesBuilt++
      }
    }

    const workersApp = PsychicAppWorkers.getOrFail()
    workersApp.set('background', {
      ...workersApp.backgroundOptions,
      providers: { Queue: CountingQueue, Worker },
    })
    vi.spyOn(DummyService, 'classRunInBG').mockResolvedValue(undefined)

    await runJobsInline(JOB_COUNT)

    expect(queuesBuilt).toEqual(0)
  })

  it('hands a job on the default queue the default queue', async () => {
    const classRunInBG = vi.spyOn(DummyService, 'classRunInBG').mockResolvedValue(undefined)

    await DummyService.background('classRunInBG', 'bottlearum')

    const defaultQueue = background.queues[0]!
    expect(jobHandedTo(classRunInBG).queueName).toEqual(defaultQueue.name)
    expect((jobHandedTo(classRunInBG) as unknown as { queue: Queue }).queue).toBe(defaultQueue)
  })

  it('hands a job on a named workstream that workstream’s queue', async () => {
    const classRunInBG = vi
      .spyOn(LastDummyServiceInNamedWorkstream, 'classRunInBG')
      .mockResolvedValue(undefined)

    await LastDummyServiceInNamedWorkstream.background('classRunInBG', 'bottlearum')

    const snazzyQueue = background.queues[1]!
    expect(jobHandedTo(classRunInBG).queueName).toEqual(snazzyQueue.name)
    expect((jobHandedTo(classRunInBG) as unknown as { queue: Queue }).queue).toBe(snazzyQueue)
  })

  it('leaves the job’s queue usable from inside the job', async () => {
    let waitingCount: number | undefined
    vi.spyOn(DummyService, 'classRunInBG').mockImplementation(async (...args: unknown[]) => {
      const job = args.at(-1) as { queue: Queue }
      waitingCount = await job.queue.getWaitingCount()
    })

    await DummyService.background('classRunInBG', 'bottlearum')

    expect(waitingCount).toEqual(expect.any(Number))
  })

  // only reachable by calling `_addToQueue` directly: every public entry point
  // connects first, and `connect()` builds the default queue or throws
  it('refuses a job on an instance that never connected, as a real enqueue does', async () => {
    await expect(
      new Background()._addToQueue(
        'BackgroundJobQueueStaticJob',
        { globalName: 'services/DummyService', method: 'classRunInBG', args: ['bottlearum'] },
        { jobConfig: {}, priority: 'default' },
      ),
    ).rejects.toThrow('missing queue')
  })
})

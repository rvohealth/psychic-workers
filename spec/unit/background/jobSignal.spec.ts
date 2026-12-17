import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { Job, Worker } from 'bullmq'
import { Background, background, PsychicAppWorkers } from '../../../src/package-exports/index.js'
import { PsychicJob } from '../../../src/package-exports/types.js'
import { PsychicWorkersAppTestInvocationType } from '../../../src/psychic-app-workers/index.js'
import WorkerTestUtils from '../../../src/test-utils/WorkerTestUtils.js'
import { BackgroundJobData } from '../../../src/types/background.js'
import createUser from '../../../test-app/spec/factories/UserFactory.js'
import User from '../../../test-app/src/app/models/User.js'
import DummyScheduledService from '../../../test-app/src/app/services/DummyScheduledService.js'
import DummyService from '../../../test-app/src/app/services/DummyService.js'

// named without the word the serialization example looks for
const LOCK_TOKEN = 'psychic-stop-request-spec-worker'

/**
 * Job code reads BullMQ's per-job stop request as `job.signal`, on the job it
 * is handed last. These examples enqueue real jobs into Redis
 * (`testInvocation: 'manual'`) and run them through a Worker built by
 * `Background#connect`, so the job passes through the processor every worker
 * runs and through `doWork` into the app's method, then abort that job's
 * signal the way BullMQ does (`worker.cancelJob`). The app methods are spied
 * on so the spec can hold a job open and see the job it was handed; nothing
 * of BullMQ or Redis is mocked.
 *
 * Only the test app's `snazzy` workstream has a worker (the default
 * workstream's `workerCount` is 0 under test), so the services are pointed at
 * it through their `backgroundJobConfig`.
 */
describe('job.signal', () => {
  let originalTestInvocation: PsychicWorkersAppTestInvocationType
  let backgroundInstance: Background

  function snazzyWorker(): Worker {
    const worker = backgroundInstance.workers.find(
      worker => worker.name === WorkerTestUtils.parallelTestSafeQueueName('snazzy'),
    )
    assert(worker)
    return worker
  }

  /**
   * an app method body that hands back the job it was given, waits until that
   * job's signal aborts, then honours it the documented way
   */
  function stopsWhenAborted() {
    const startedJobs: PsychicJob[] = []
    let notifyStarted: () => void = () => {}

    async function implementation(...args: unknown[]) {
      const job = args.at(-1) as PsychicJob
      startedJobs.push(job)
      notifyStarted()
      await new Promise(resolve => job.signal.addEventListener('abort', resolve, { once: true }))
      job.signal.throwIfAborted()
    }

    async function started(count: number) {
      while (startedJobs.length < count) await new Promise<void>(resolve => (notifyStarted = resolve))
      return startedJobs
    }

    return { implementation, started }
  }

  beforeEach(async () => {
    const workersApp = PsychicAppWorkers.getOrFail()
    originalTestInvocation = workersApp.testInvocation
    workersApp.set('testInvocation', 'manual')
    await WorkerTestUtils.clean()

    backgroundInstance = new Background()
    backgroundInstance.connect({ activateWorkers: true })
    // a quick example closes its workers in afterEach; on BullMQ 5 + ioredis 5,
    // closing a worker whose connections are still being set up leaks an
    // unhandled 'Connection is closed' rejection, so start from ready workers
    await Promise.all(backgroundInstance.workers.map(worker => worker.waitUntilReady()))
  })

  afterEach(async () => {
    // only the workers: the Redis connections are the test app's own, shared
    // with the `background` singleton every other spec uses
    for (const worker of backgroundInstance.workers) await worker.close()

    await WorkerTestUtils.clean()
    PsychicAppWorkers.getOrFail().set('testInvocation', originalTestInvocation)
  })

  context('on a job run by a worker', () => {
    /**
     * fetches the one job waiting on `snazzy`, processes it the way the
     * worker's own loop does, aborts its signal once the app method is
     * running, and returns the job the app method was handed
     */
    async function abortWhileRunning(started: (count: number) => Promise<PsychicJob[]>) {
      const worker = snazzyWorker()
      const job = await worker.getNextJob(LOCK_TOKEN, { block: false })
      assert(job)

      const processing = worker.processJob(job, LOCK_TOKEN, () => false)
      const [handedJob] = await started(1)
      assert(handedJob)

      expect(handedJob.signal).toBeInstanceOf(AbortSignal)
      expect(handedJob.signal.aborted).toBe(false)

      expect(worker.cancelJob(job.id!, 'spec cancel')).toBe(true)
      await processing

      expect(handedJob.signal.aborted).toBe(true)
      expect(handedJob.signal.reason).toEqual('spec cancel')
      return { job, handedJob }
    }

    it('reaches a backgrounded static method on a model', async () => {
      const { implementation, started } = stopsWhenAborted()
      vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
      await User.background('classRunInBGWithJobArg', 'bottlearum')

      const { job, handedJob } = await abortWhileRunning(started)
      expect(handedJob).toBe(job)
    })

    it('reaches a backgrounded instance method on a model', async () => {
      const { implementation, started } = stopsWhenAborted()
      vi.spyOn(User.prototype, 'instanceRunInBG').mockImplementation(implementation)
      const user = await createUser()
      await user.background('instanceRunInBG', 'bottlearum')

      await abortWhileRunning(started)
    })

    it('reaches a backgrounded service', async () => {
      const { implementation, started } = stopsWhenAborted()
      vi.spyOn(DummyService, 'backgroundJobConfig', 'get').mockReturnValue({ workstream: 'snazzy' })
      vi.spyOn(DummyService, 'classRunInBGWithJobArg').mockImplementation(implementation)
      await DummyService.background('classRunInBGWithJobArg', 'bottlearum')

      await abortWhileRunning(started)
    })

    it('reaches a scheduled service, whose method declares the job without schedule() requiring it', async () => {
      const { implementation, started } = stopsWhenAborted()
      vi.spyOn(DummyScheduledService, 'backgroundJobConfig', 'get').mockReturnValue({ workstream: 'snazzy' })
      vi.spyOn(DummyScheduledService, 'classRunInBgWithJobArg').mockImplementation(implementation)
      await DummyScheduledService.schedule('* * * * *', 'classRunInBgWithJobArg', 'bottlearum')

      // the scheduler's next run waits in `delayed` until the next minute
      const scheduledJobs: Job[] = []
      for (const queue of background.queues) {
        for (const delayed of await queue.getDelayed()) {
          if ((delayed.data as BackgroundJobData).method === 'classRunInBgWithJobArg')
            scheduledJobs.push(delayed)
        }
      }
      expect(scheduledJobs).toHaveLength(1)
      await scheduledJobs[0]!.promote()

      const { job } = await abortWhileRunning(started)
      expect(job.repeatJobKey).toBeDefined()
    })

    it('leaves BullMQ’s own outcome for an abort Psychic did not ask for: the job’s throw counts an attempt', async () => {
      const { implementation, started } = stopsWhenAborted()
      vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
      await User.background('classRunInBGWithJobArg', 'bottlearum')

      const { job } = await abortWhileRunning(started)

      const queue = backgroundInstance.queues.find(queue => queue.name === job.queueName)
      assert(queue)
      const jobAfter = (await Job.fromId(queue, job.id!))!
      expect(jobAfter.attemptsMade).toEqual(1)
      expect(await jobAfter.getState()).not.toEqual('completed')
    })

    it('keeps the signal out of JSON.stringify and util.inspect', async () => {
      const { implementation, started } = stopsWhenAborted()
      vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
      await User.background('classRunInBGWithJobArg', 'bottlearum')

      const { handedJob } = await abortWhileRunning(started)

      expect(handedJob.signal).toBeInstanceOf(AbortSignal)
      expect(Object.keys(handedJob)).not.toContain('signal')
      expect(JSON.stringify(handedJob)).not.toContain('signal')
      expect(inspect(handedJob, { depth: 0 })).not.toContain('signal')
    })

    it('is read-only', async () => {
      const { implementation, started } = stopsWhenAborted()
      vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
      await User.background('classRunInBGWithJobArg', 'bottlearum')

      const { handedJob } = await abortWhileRunning(started)

      expect(() => {
        ;(handedJob as { signal: AbortSignal }).signal = new AbortController().signal
      }).toThrow(TypeError)
    })

    it('gives each of a worker’s concurrent jobs only its own signal', async () => {
      const worker = snazzyWorker()
      expect(worker.opts.concurrency).toBeGreaterThan(1)

      const { implementation, started } = stopsWhenAborted()
      vi.spyOn(User, 'classRunInBGWithJobArg').mockImplementation(implementation)
      await User.background('classRunInBGWithJobArg', 'bottlearum')
      await User.background('classRunInBGWithJobArg', 'bottlearum')

      // the worker's own loop, which runs up to `concurrency` jobs at once
      const running = worker.run()
      const [first, second] = await started(2)
      assert(first && second)
      expect(first.id).not.toEqual(second.id)

      expect(worker.cancelJob(first.id!, 'first only')).toBe(true)
      await new Promise(resolve => setImmediate(resolve))

      expect(first.signal.aborted).toBe(true)
      expect(first.signal.reason).toEqual('first only')
      expect(second.signal.aborted).toBe(false)

      expect(worker.cancelJob(second.id!, 'second only')).toBe(true)
      expect(second.signal.reason).toEqual('second only')

      await worker.close()
      await running
    })
  })

  context('on a job that no worker runs', () => {
    it('exists and never aborts when the job is run inline (testInvocation: automatic)', async () => {
      PsychicAppWorkers.getOrFail().set('testInvocation', 'automatic')
      let handedJob: PsychicJob | undefined
      vi.spyOn(DummyService, 'classRunInBGWithJobArg').mockImplementation((_arg, job) => {
        handedJob = job
        return Promise.resolve()
      })

      await DummyService.background('classRunInBGWithJobArg', 'bottlearum')

      assert(handedJob)
      expect(handedJob.signal).toBeInstanceOf(AbortSignal)
      expect(handedJob.signal.aborted).toBe(false)
      expect(JSON.stringify(handedJob)).not.toContain('signal')
    })

    it('exists and never aborts when the job is run by WorkerTestUtils.work()', async () => {
      let handedJob: PsychicJob | undefined
      vi.spyOn(DummyService, 'classRunInBGWithJobArg').mockImplementation((_arg, job) => {
        handedJob = job
        return Promise.resolve()
      })

      await DummyService.background('classRunInBGWithJobArg', 'bottlearum')
      await WorkerTestUtils.work()

      assert(handedJob)
      expect(handedJob.signal).toBeInstanceOf(AbortSignal)
      expect(handedJob.signal.aborted).toBe(false)
    })

    it('exists and never aborts when the job is run by WorkerTestUtils.workScheduled()', async () => {
      let handedJob: PsychicJob | undefined
      vi.spyOn(DummyScheduledService, 'classRunInBgWithJobArg').mockImplementation((_arg, job) => {
        handedJob = job
        return Promise.resolve()
      })

      await DummyScheduledService.schedule('* * * * *', 'classRunInBgWithJobArg', 'bottlearum')
      await WorkerTestUtils.workScheduled({ for: { globalName: DummyScheduledService.globalName } })

      assert(handedJob)
      expect(handedJob.signal).toBeInstanceOf(AbortSignal)
      expect(handedJob.signal.aborted).toBe(false)
    })
  })
})

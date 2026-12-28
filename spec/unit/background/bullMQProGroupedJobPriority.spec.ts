import { Job, JobJson, JobsOptions, Queue, Worker } from 'bullmq'
import parallelTestSafeQueueName from '../../../src/background/helpers/parallelTestSafeQueueName.js'
import { Background, PsychicAppWorkers } from '../../../src/package-exports/index.js'
import { PsychicWorkersAppTestInvocationType } from '../../../src/psychic-app-workers/index.js'
import WorkerTestUtils from '../../../src/test-utils/WorkerTestUtils.js'
import { BackgroundJobConfig, PsychicBackgroundOptions } from '../../../src/types/background.js'
import DummyService from '../../../test-app/src/app/services/DummyService.js'

type JobsOptionsWithGroup = JobsOptions & { group?: { id: string; priority?: number } }

/**
 * The rule BullMQ Pro's `JobPro` adds to a job's options, with its message: a job may carry a
 * top-level `priority` or a `group`, never both. It is checked as the job is added, before
 * anything is written to Redis.
 */
class JobRefusingPriorityWithGroup extends Job {
  protected override validateOptions(jobData: JobJson) {
    super.validateOptions(jobData)

    const opts = this.opts as JobsOptionsWithGroup
    if (opts.group && opts.priority)
      throw new Error('Priority and Group options can not be used together. Try group.priority option')
  }
}

/**
 * A stand-in for BullMQ Pro's `QueuePro`, which this repository cannot install (it is
 * licensed, and published to a private registry). It is a real BullMQ queue that keeps the two
 * things about `QueuePro` these specs depend on: its group API, and its job class, which
 * refuses the option pair above.
 */
class QueueWithProGroups extends Queue {
  protected override get Job(): typeof Job {
    // `typeof Job` constructs a job generic in its data, result and name; this subclass fixes them
    return JobRefusingPriorityWithGroup as typeof Job
  }

  public getGroups() {
    return Promise.resolve([])
  }
}

/**
 * Needs Redis, and runs with `testInvocation: 'manual'`: a job run inline is never added to
 * its queue, so only a job that is really enqueued reaches the check BullMQ Pro makes.
 */
describe('priority on a BullMQ Pro queue', () => {
  let originalTestInvocation: PsychicWorkersAppTestInvocationType
  let originalBackgroundOptions: PsychicBackgroundOptions
  let backgroundInstance: Background

  beforeEach(async () => {
    const workersApp = PsychicAppWorkers.getOrFail()
    originalTestInvocation = workersApp.testInvocation
    workersApp.set('testInvocation', 'manual')
    await WorkerTestUtils.clean()

    // handed over the way an app hands over BullMQ Pro's `QueuePro`
    originalBackgroundOptions = workersApp.backgroundOptions
    workersApp.set('background', {
      ...originalBackgroundOptions,
      providers: { Queue: QueueWithProGroups, Worker },
    })
    backgroundInstance = new Background()
    backgroundInstance.connect()
  })

  afterEach(async () => {
    PsychicAppWorkers.getOrFail().set('background', originalBackgroundOptions)
    // the queues of `backgroundInstance` share their names, and so their Redis keys, with
    // the queues of the `background` singleton that `clean()` empties
    await WorkerTestUtils.clean()
    PsychicAppWorkers.getOrFail().set('testInvocation', originalTestInvocation)
  })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function enqueue(jobConfig: BackgroundJobConfig<any>) {
    await backgroundInstance['staticMethod'](DummyService, 'classRunInBG', {
      globalName: 'services/DummyService',
      args: ['bottlearum'],
      jobConfig,
    })
  }

  async function theOnlyJobIn(queue: Queue) {
    const jobs = await queue.getJobs(['waiting', 'prioritized', 'delayed', 'active', 'failed'])
    expect(jobs).toHaveLength(1)
    return jobs[0]!
  }

  context('a job on a named workstream, which carries the workstream name as its group id', () => {
    it('is enqueued with its priority inside the group alone', async () => {
      await enqueue({ workstream: 'snazzy', priority: 'last' })

      const snazzyQueue = backgroundInstance.queues.find(
        queue => queue.name === parallelTestSafeQueueName('snazzy'),
      )!
      expect(snazzyQueue).toBeInstanceOf(QueueWithProGroups)
      const job = await theOnlyJobIn(snazzyQueue)
      const opts = job.opts as JobsOptionsWithGroup
      // 'last'
      expect(opts.group).toEqual({ id: 'snazzy', priority: 4 })
      expect(opts.priority).toBeUndefined()
    })
  })

  context('a job with no group id', () => {
    it('is enqueued with a top-level priority and no group', async () => {
      await enqueue({ priority: 'urgent' })

      const defaultQueue = backgroundInstance.queues[0]!
      const job = await theOnlyJobIn(defaultQueue)
      const opts = job.opts as JobsOptionsWithGroup
      expect(opts.priority).toEqual(1)
      expect(opts.group).toBeUndefined()
      expect(await job.getState()).toEqual('prioritized')
    })
  })
})

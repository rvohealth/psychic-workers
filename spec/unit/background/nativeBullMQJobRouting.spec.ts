import { Redis } from 'ioredis'
import nameToRedisQueueName from '../../../src/background/helpers/nameToRedisQueueName.js'
import NoQueueForSpecifiedQueueName from '../../../src/error/background/NoQueueForSpecifiedQueueName.js'
import NoQueueForSpecifiedWorkstream from '../../../src/error/background/NoQueueForSpecifiedWorkstream.js'
import { Background, PsychicAppWorkers } from '../../../src/package-exports/index.js'
import { BackgroundJobConfig, PsychicBackgroundOptions } from '../../../src/types/background.js'
import DummyService from '../../../test-app/src/app/services/DummyService.js'
import { fakeRedisConnection, installBullMQRecorders } from '../../helpers/bullmqRecorders.js'

describe('Background#queueInstance routing in native BullMQ mode', () => {
  const bullmq = installBullMQRecorders()

  let queueConnection: Redis
  let workerConnection: Redis
  let backgroundInstance: Background

  const nativeBackgroundOptions = (): PsychicBackgroundOptions => ({
    defaultQueueConnection: queueConnection,
    defaultWorkerConnection: workerConnection,
    nativeBullMQ: {
      namedQueueOptions: { alpha: {}, beta: {} },
      namedQueueWorkers: { alpha: {}, beta: {} },
    },
  })

  function connectNative() {
    PsychicAppWorkers.getOrFail().set('background', nativeBackgroundOptions())
    backgroundInstance = new Background()
    backgroundInstance.connect()
    return backgroundInstance
  }

  function queueNamed(queueName: string) {
    return bullmq.queues.find(queue => queue.queueName === nameToRedisQueueName(queueName, queueConnection))!
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function background(jobConfig: BackgroundJobConfig<any>) {
    await backgroundInstance['staticMethod'](DummyService, 'classRunInBG', {
      globalName: 'services/DummyService',
      args: ['bottlearum'],
      jobConfig,
    })
  }

  beforeEach(() => {
    queueConnection = fakeRedisConnection('queue')
    workerConnection = fakeRedisConnection('worker')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  context('with testInvocation set to manual, so jobs are really enqueued', () => {
    beforeEach(() => {
      PsychicAppWorkers.getOrFail().set('testInvocation', 'manual')
      connectNative()
    })

    it('routes to the named queue identified by `queue`', async () => {
      await background({ queue: 'beta' })

      expect(queueNamed('beta').adds.length).toEqual(1)
      expect(queueNamed('beta').adds[0]!.jobType).toEqual('BackgroundJobQueueStaticJob')
      expect(queueNamed('alpha').adds.length).toEqual(0)
      expect(queueNamed(Background.defaultQueueName).adds.length).toEqual(0)
    })

    it('routes to the default queue when `queue` is omitted', async () => {
      await background({})

      expect(queueNamed(Background.defaultQueueName).adds.length).toEqual(1)
      expect(queueNamed('alpha').adds.length).toEqual(0)
      expect(queueNamed('beta').adds.length).toEqual(0)
    })

    it('resolves `workstream` against the same named queue map, even in native mode', async () => {
      // the generated types forbid `workstream` in native mode, but the runtime
      // indexes one map for both forms, so a named queue name resolves either way
      await background({ workstream: 'alpha' })

      expect(queueNamed('alpha').adds.length).toEqual(1)
    })

    it('routes a scheduled job to the named queue identified by `queue`', async () => {
      await backgroundInstance['scheduledMethod'](DummyService, '* * * * *', 'classRunInBG', {
        globalName: 'services/DummyService',
        args: ['bottlearum'],
        jobConfig: { queue: 'beta' },
      })

      expect(queueNamed('beta').jobSchedulers.length).toEqual(1)
      expect(queueNamed('beta').jobSchedulers[0]![0]).toEqual('services/DummyService:classRunInBG')
      expect(queueNamed('alpha').jobSchedulers.length).toEqual(0)
      expect(queueNamed(Background.defaultQueueName).jobSchedulers.length).toEqual(0)
    })

    context('priority', () => {
      it('writes a top-level priority when there is no group id', async () => {
        await background({ queue: 'alpha', priority: 'urgent' })

        expect(queueNamed('alpha').adds[0]!.opts).toEqual({ priority: 1 })
        // `toEqual` ignores undefined-valued keys on both sides, so it cannot tell
        // "written as undefined" from "never written". An ungrouped job must carry no
        // `group` key at all, so assert its absence outright.
        expect(queueNamed('alpha').adds[0]!.opts).not.toHaveProperty('group')
      })

      it('defaults to `default` priority', async () => {
        await background({ queue: 'alpha' })

        expect(queueNamed('alpha').adds[0]!.opts).toEqual({ priority: 2 })
        expect(queueNamed('alpha').adds[0]!.opts).not.toHaveProperty('group')
      })

      it('writes the priority both at the top level and into the group when a group id is present', async () => {
        await background({ queue: 'alpha', groupId: 'alphaGroup', priority: 'not_urgent' })

        // the top-level priority is the one open-source BullMQ reads; the group
        // priority is BullMQ Pro's, and is ignored without Pro
        expect(queueNamed('alpha').adds[0]!.opts).toEqual({
          priority: 3,
          group: { id: 'alphaGroup', priority: 3 },
        })
      })

      it('maps `last` to 4', async () => {
        await background({ queue: 'alpha', priority: 'last' })

        expect(queueNamed('alpha').adds[0]!.opts).toEqual({ priority: 4 })
        expect(queueNamed('alpha').adds[0]!.opts).not.toHaveProperty('group')
      })

      it('treats a workstream name as the group id, and still writes a top-level priority', async () => {
        await background({ workstream: 'alpha', priority: 'urgent' })

        expect(queueNamed('alpha').adds[0]!.opts).toEqual({
          priority: 1,
          group: { id: 'alpha', priority: 1 },
        })
      })
    })
  })

  context('with the default automatic test invocation', () => {
    beforeEach(() => {
      connectNative()
    })

    it('invokes the job immediately instead of adding it to the routed queue', async () => {
      const classRunInBG = vi.spyOn(DummyService, 'classRunInBG').mockResolvedValue(undefined)
      const queuesBuiltByConnect = bullmq.queues.length

      await background({ queue: 'alpha' })

      expect(queueNamed('alpha').adds.length).toEqual(0)
      // the Job the method is handed is carried by the routed queue itself, and
      // no queue is built to run it
      const job = classRunInBG.mock.calls[0]!.at(-1) as unknown as { queue: unknown }
      expect(job.queue).toBe(queueNamed('alpha'))
      expect(bullmq.queues).toHaveLength(queuesBuiltByConnect)
    })

    it('raises for an unrecognized queue name before short-circuiting job invocation', async () => {
      await expect(background({ queue: 'ghost' })).rejects.toThrow(NoQueueForSpecifiedQueueName)
    })

    it('raises for an unrecognized workstream name before short-circuiting job invocation', async () => {
      await expect(background({ workstream: 'ghost' })).rejects.toThrow(NoQueueForSpecifiedWorkstream)
    })
  })
})

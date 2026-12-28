import assert from 'node:assert/strict'
import { Job, Queue, UnrecoverableError, Worker } from 'bullmq'
import {
  Background,
  background,
  Backgroundable,
  PsychicAppWorkers,
} from '../../../src/package-exports/index.js'
import { markBackgroundable } from '../../../src/background/helpers/backgroundableMarks.js'
import * as publicErrors from '../../../src/package-exports/errors.js'
import { PsychicBackgroundSimpleOptions } from '../../../src/psychic-app-workers/index.js'
import { BackgroundJobData, JobTypes, PsychicBackgroundOptions } from '../../../src/types/background.js'
import createUser from '../../../test-app/spec/factories/UserFactory.js'
import ApplicationModel from '../../../test-app/src/app/models/ApplicationModel.js'
import User from '../../../test-app/src/app/models/User.js'
import ApplicationBackgroundedService from '../../../test-app/src/app/services/ApplicationBackgroundedService.js'
import ApplicationScheduledService from '../../../test-app/src/app/services/ApplicationScheduledService.js'
import DummyService from '../../../test-app/src/app/services/DummyService.js'
import withRegisteredServices from '../../helpers/withRegisteredServices.js'

const GLOBAL_NAME = 'services/JobMethodRefusalSpec'

/**
 * A job in Redis names the class and method to run, and anyone who can write
 * to the queue can write a job. These examples pin which of those methods
 * `doWork` runs: the ones an app declares on a class extending a workers base
 * class, never the ones the base class or Dream declares.
 *
 * A name Dream declares on a model, or that every service base class declares,
 * can never become valid, so it fails with BullMQ's `UnrecoverableError`. Any
 * other refusal fails with an ordinary error and is retried, since a newer
 * release may declare the method. That includes a name only one of the two
 * service base classes declares: a newer release may have moved the service to
 * the other one.
 */
describe('the methods a job may name', () => {
  function staticJob(globalName: string, method: string, ...args: unknown[]) {
    return buildJob('BackgroundJobQueueStaticJob', { globalName, method, args })
  }

  function instanceJob(globalName: string, id: unknown, method: string, ...args: unknown[]) {
    return buildJob('BackgroundJobQueueModelInstanceJob', { globalName, id: id as string, method, args })
  }

  // carried by the app's default queue, as an inline job is, so no example
  // opens a Redis connection
  function buildJob(jobType: JobTypes, jobData: BackgroundJobData) {
    return new Job(background.queues[0]!, jobType, jobData, {})
  }

  /** runs `block` with `klass` registered under `GLOBAL_NAME` */
  async function registered(klass: object, block: () => Promise<void>) {
    // a class outside the bases has no `setGlobalName`, and a Dream's is private
    if (!('setGlobalName' in klass)) Object.assign(klass, { setGlobalName: () => {} })
    const registrable = klass as { setGlobalName(globalName: string): void }
    await withRegisteredServices({ [GLOBAL_NAME]: registrable }, block)
  }

  async function errorFrom(job: Job): Promise<Error> {
    try {
      await background.doWork(job)
    } catch (error) {
      return error as Error
    }
    throw new Error(`expected doWork to refuse ${(job.data as BackgroundJobData).method}, but it ran`)
  }

  async function expectRefusedForGood(job: Job) {
    const error = await errorFrom(job)
    expect(error).toBeInstanceOf(UnrecoverableError)
    // BullMQ recognizes an error from another copy of itself by this name alone
    expect(error.name).toEqual('UnrecoverableError')
    const { globalName, method } = job.data as BackgroundJobData
    expect(error.message).toContain(`Refused to run \`${method}\` on "${globalName}"`)
    expect(error.message).toContain('To fix this, declare')
  }

  async function expectRefusedWithRetries(job: Job) {
    const error = await errorFrom(job)
    expect(error).not.toBeInstanceOf(UnrecoverableError)
    expect(error.name).not.toEqual('UnrecoverableError')
    const { globalName, method } = job.data as BackgroundJobData
    expect(error.message).toContain(`Refused to run \`${method}\` on "${globalName}"`)
    expect(error.message).toContain('To fix this, declare')
    return error
  }

  context('a name Dream, the model base class or every service base class declares', () => {
    it('is refused for good on a static model job', async () => {
      await expectRefusedForGood(staticJob('User', 'create', { email: 'attacker@example.com' }))
      expect(await User.count()).toEqual(0)

      const classRunInBG = vi.spyOn(User, 'classRunInBG')
      await expectRefusedForGood(staticJob('User', 'background', 'classRunInBG', 'bottlearum'))
      expect(classRunInBG).not.toHaveBeenCalled()

      await expectRefusedForGood(staticJob('User', 'setGlobalName', 'Renamed'))
      expect(User.globalName).toEqual('User')
    })

    it('is refused for good on a static service job', async () => {
      class Service extends DummyService {}

      await registered(Service, async () => {
        await expectRefusedForGood(staticJob(GLOBAL_NAME, 'setGlobalName', 'services/Renamed'))
        expect(Service.globalName).toEqual(GLOBAL_NAME)
        await expectRefusedForGood(staticJob(GLOBAL_NAME, 'backgroundJobConfig'))
      })
    })

    it('is refused for good on a scheduled service job', async () => {
      class Service extends ApplicationScheduledService {}

      await registered(Service, async () => {
        await expectRefusedForGood(staticJob(GLOBAL_NAME, 'setGlobalName', 'services/Renamed'))
        expect(Service.globalName).toEqual(GLOBAL_NAME)
        await expectRefusedForGood(staticJob(GLOBAL_NAME, 'backgroundJobConfig'))
      })
    })

    it('is refused for good on a model instance job', async () => {
      const user = await createUser()

      await expectRefusedForGood(instanceJob('User', user.id, 'destroy'))
      await expectRefusedForGood(instanceJob('User', user.id, 'update', { email: 'attacker@example.com' }))
      await expectRefusedForGood(instanceJob('User', user.id, 'background', 'testBackground', 'howyadoin'))
      await expectRefusedForGood(instanceJob('User', user.id, 'constructor'))

      expect((await User.findOrFail(user.id)).email).toEqual(user.email)
    })

    it('is refused for good when the app’s class overrides it as a static method', async () => {
      const created = vi.fn()
      class UserWithOwnCreate extends User {
        public static override create = created as unknown as typeof User.create
      }

      await registered(UserWithOwnCreate, async () => {
        await expectRefusedForGood(staticJob(GLOBAL_NAME, 'create', { email: 'attacker@example.com' }))
      })
      expect(created).not.toHaveBeenCalled()
    })

    it('is refused for good when the app’s class overrides it as an instance method', async () => {
      const destroyed = vi.fn()
      class UserWithOwnDestroy extends User {
        public override async destroy() {
          destroyed()
          return Promise.resolve(this as never)
        }
      }
      const user = await createUser()

      await registered(UserWithOwnDestroy, async () => {
        await expectRefusedForGood(instanceJob(GLOBAL_NAME, user.id, 'destroy'))
      })
      expect(destroyed).not.toHaveBeenCalled()
    })

    it('is refused for good even when the record is gone', async () => {
      await expectRefusedForGood(instanceJob('User', '9999999', 'destroy'))
    })
  })

  context('a name only the service’s own base class declares', () => {
    it.each(['background', 'backgroundWith', 'backgroundWithDelay'])(
      'is refused, with retries, on a backgrounded service job naming `%s`',
      async method => {
        const overridden = vi.fn()
        class Service extends ApplicationBackgroundedService {}
        class ServiceWithOverride extends ApplicationBackgroundedService {}
        Object.assign(ServiceWithOverride, { [method]: overridden })

        for (const klass of [Service, ServiceWithOverride]) {
          await registered(klass, async () => {
            const error = await expectRefusedWithRetries(staticJob(GLOBAL_NAME, method))
            expect(error.message).toContain(`\`${method}\` belongs to BaseBackgroundedService`)
          })
        }
        expect(overridden).not.toHaveBeenCalled()
      },
    )

    it.each(['schedule', 'unschedule', 'unscheduleId'])(
      'is refused, with retries, on a scheduled service job naming `%s`',
      async method => {
        const overridden = vi.fn()
        class Service extends ApplicationScheduledService {}
        class ServiceWithOverride extends ApplicationScheduledService {}
        Object.assign(ServiceWithOverride, { [method]: overridden })

        for (const klass of [Service, ServiceWithOverride]) {
          await registered(klass, async () => {
            const error = await expectRefusedWithRetries(staticJob(GLOBAL_NAME, method))
            expect(error.message).toContain(`\`${method}\` belongs to BaseScheduledService`)
          })
        }
        expect(overridden).not.toHaveBeenCalled()
      },
    )
  })

  context('a class that extends no workers base class', () => {
    it('is refused, with retries, on a static job', async () => {
      const ran = vi.fn()
      class PlainService {
        public static run() {
          ran()
        }
      }

      await registered(PlainService, async () => {
        await expectRefusedWithRetries(staticJob(GLOBAL_NAME, 'run'))
      })
      expect(ran).not.toHaveBeenCalled()
    })

    it('is refused, with retries, for a model that is not backgrounded, before its record is looked up', async () => {
      class PlainUser extends ApplicationModel {
        public override get table() {
          return 'users' as const
        }
      }
      const connection = vi.spyOn(PlainUser, 'connection')
      const user = await createUser()

      await registered(PlainUser, async () => {
        await expectRefusedWithRetries(staticJob(GLOBAL_NAME, 'create', { email: 'attacker@example.com' }))
        await expectRefusedWithRetries(instanceJob(GLOBAL_NAME, user.id, 'destroy'))
      })
      expect(connection).not.toHaveBeenCalled()
      expect(await User.count()).toEqual(1)
    })

    it('is refused, with retries, when a model instance job names a service', async () => {
      await expectRefusedWithRetries(instanceJob(DummyService.globalName, '1', 'classRunInBG', 'bottlearum'))
    })

    it('is refused, with retries, when the name only reaches a JavaScript built-in', async () => {
      await expectRefusedWithRetries(staticJob('constructor', 'keys', {}))
    })
  })

  context('a method the class does not declare', () => {
    it.each(['noSuchMethod', 'call', 'bind', 'toString', 'constructor', 'name'])(
      'is refused, with retries, on a static job naming `%s`',
      async method => {
        await expectRefusedWithRetries(staticJob(DummyService.globalName, method))
        await expectRefusedWithRetries(staticJob('User', method))
      },
    )

    it.each(['noSuchMethod', 'toString', 'hasOwnProperty', 'email'])(
      'is refused, with retries, on a model instance job naming `%s`',
      async method => {
        const user = await createUser()
        await expectRefusedWithRetries(instanceJob('User', user.id, method))
      },
    )
  })

  // the worker cannot see newer code than its own, so the message may only say
  // that the worker is out of date on the condition that the current code
  // already meets the whole requirement
  context('the reason a refusal gives when the class declares the method', () => {
    const KINDS =
      'a static method for a job on the class itself, or an instance method for a job on a model instance'
    const OLDER_RELEASE = 'this worker is running an older release than the process that enqueued the job'

    async function refusalMessage(job: Job) {
      const error = await expectRefusedWithRetries(job)
      return error.message.replace(/\s+/g, ' ')
    }

    function expectOlderReleaseOnlyIf(condition: string, message: string) {
      expect(message).toContain(`${condition}, ${OLDER_RELEASE}`)
      expect(message.split('older release')).toHaveLength(2)
    }

    it('is the missing base class, for a plain class', async () => {
      class PlainService {
        public static run() {}
      }

      await registered(PlainService, async () => {
        const message = await refusalMessage(staticJob(GLOBAL_NAME, 'run'))
        const bases = 'BaseBackgroundedModel, BaseBackgroundedService or BaseScheduledService'
        expect(message).toContain(`that class does not extend ${bases}.`)
        expect(message).toContain(KINDS)
        expect(message).toContain(
          `declare \`run\` as the kind of method the job needs, on a class that extends ${bases}`,
        )
        expectOlderReleaseOnlyIf('If your current code already meets every part of that', message)
      })
    })

    it('is the kind of method, for a static method named by a model instance job, or the reverse', async () => {
      class UserWithMovedMethods extends User {
        public static nowStatic() {}
        public nowInstance() {}
      }
      const user = await createUser()

      await registered(UserWithMovedMethods, async () => {
        for (const job of [
          instanceJob(GLOBAL_NAME, user.id, 'nowStatic'),
          staticJob(GLOBAL_NAME, 'nowInstance'),
        ]) {
          const message = await refusalMessage(job)
          expect(message).not.toContain('that class does not declare it')
          expect(message).toContain('that class declares no method of that name that this job can run')
          expect(message).toContain(KINDS)
          expect(message).toContain(
            'as the kind of method the job needs, on a class that extends BaseBackgroundedModel',
          )
          expectOlderReleaseOnlyIf('If your current code already meets every part of that', message)
        }
      })
    })

    it('is the name, for an override of a method the service’s own base class declares', async () => {
      class Service extends ApplicationScheduledService {}
      Object.assign(Service, { schedule: () => {} })

      await registered(Service, async () => {
        const message = await refusalMessage(staticJob(GLOBAL_NAME, 'schedule'))
        expect(message).toContain('`schedule` belongs to BaseScheduledService.')
        expect(message).toContain(
          'declare a static method of your own on a class that extends BaseScheduledService',
        )
        expectOlderReleaseOnlyIf(
          'If your current code already declares `schedule` as a static method of a class that extends another workers base class, one that does not use the name',
          message,
        )
      })
    })
  })

  context('a method the app declares', () => {
    it('runs on a static job, however the app declares it', async () => {
      const ran = vi.fn()
      class Parent extends ApplicationBackgroundedService {
        public static inherited(arg: string, job: Job) {
          ran('inherited', this.globalName, arg, job)
        }
      }
      class Child extends Parent {
        public static own(arg: string, job: Job) {
          ran('own', this.globalName, arg, job)
        }
        public static _underscored(arg: string, job: Job) {
          ran('_underscored', this.globalName, arg, job)
        }
        public static override call(arg: string, job: Job) {
          ran('call', this.globalName, arg, job)
        }
        public static functionProperty = (arg: string, job: Job) => {
          ran('functionProperty', this.globalName, arg, job)
        }
      }

      await registered(Child, async () => {
        for (const method of ['inherited', 'own', '_underscored', 'call', 'functionProperty']) {
          const job = staticJob(GLOBAL_NAME, method, 'howyadoin')
          await background.doWork(job)
          expect(ran).toHaveBeenLastCalledWith(method, GLOBAL_NAME, 'howyadoin', job)
        }
      })
      expect(ran).toHaveBeenCalledTimes(5)
    })

    it('runs on a scheduled service job, inherited or not', async () => {
      const ran = vi.fn()
      class Service extends ApplicationScheduledService {
        public static hourly(arg: string) {
          ran(this.globalName, arg)
        }
      }
      const inherited = vi.spyOn(ApplicationScheduledService, 'classRunInBg')

      await registered(Service, async () => {
        await background.doWork(staticJob(GLOBAL_NAME, 'hourly', 'howyadoin'))
        expect(ran).toHaveBeenCalledWith(GLOBAL_NAME, 'howyadoin')

        const job = staticJob(GLOBAL_NAME, 'classRunInBg', 'howyadoin')
        await background.doWork(job)
        expect(inherited).toHaveBeenCalledWith('howyadoin', job)
      })
    })

    it('runs on a model instance job, however the app declares it', async () => {
      const ran = vi.fn()
      class Parent extends User {
        public inherited(arg: string, job: Job) {
          ran('inherited', this.id, arg, job)
        }
      }
      class Child extends Parent {
        public own(arg: string, job: Job) {
          ran('own', this.id, arg, job)
        }
        public _underscored(arg: string, job: Job) {
          ran('_underscored', this.id, arg, job)
        }
        public call(arg: string, job: Job) {
          ran('call', this.id, arg, job)
        }
        // on the loaded record only, never on the class
        public functionProperty = (arg: string, job: Job) => {
          ran('functionProperty', this.id, arg, job)
        }
      }
      const user = await createUser()

      await registered(Child, async () => {
        for (const method of ['inherited', 'own', '_underscored', 'call', 'functionProperty']) {
          const job = instanceJob(GLOBAL_NAME, user.id, method, 'howyadoin')
          await background.doWork(job)
          expect(ran).toHaveBeenLastCalledWith(method, user.id, 'howyadoin', job)
        }
      })
      expect(ran).toHaveBeenCalledTimes(5)
    })
  })

  context('a getter that returns a function', () => {
    const read = vi.fn()
    const ran = vi.fn()

    class Service extends ApplicationBackgroundedService {
      public static get getter() {
        read()
        return ran
      }
    }
    class Model extends User {
      public get getter() {
        read()
        return ran
      }
    }

    async function runBoth(run: (job: Job) => Promise<unknown>) {
      const user = await createUser()
      await registered(Service, async () => {
        await run(staticJob(GLOBAL_NAME, 'getter'))
      })
      await registered(Model, async () => {
        await run(instanceJob(GLOBAL_NAME, user.id, 'getter'))
      })
    }

    it('is run as before, with requireBackgroundableDecorator off', async () => {
      await runBoth(job => background.doWork(job))
      expect(read).toHaveBeenCalledTimes(2)
      expect(ran).toHaveBeenCalledTimes(2)
    })

    it('is refused, with retries, without being read, with requireBackgroundableDecorator on', async () => {
      PsychicAppWorkers.getOrFail().set('requireBackgroundableDecorator', true)

      await runBoth(async job => {
        const error = await expectRefusedWithRetries(job)
        expect(error.message).toContain('that class declares no method of that name')
        expect(error.message).not.toContain('@Backgroundable')
      })
      expect(read).not.toHaveBeenCalled()
      expect(ran).not.toHaveBeenCalled()
    })
  })

  context('with requireBackgroundableDecorator on', () => {
    const ran = vi.fn()
    const NOT_MARKED = 'it is not marked with @Backgroundable'

    class Service extends ApplicationBackgroundedService {
      @Backgroundable()
      public static marked(arg: string) {
        ran('Service.marked', arg)
      }

      public static unmarked() {
        ran('Service.unmarked')
      }
    }
    class Scheduled extends ApplicationScheduledService {
      @Backgroundable()
      public static marked(arg: string) {
        ran('Scheduled.marked', arg)
      }

      public static unmarked() {
        ran('Scheduled.unmarked')
      }
    }
    class Model extends User {
      @Backgroundable()
      public static marked(arg: string) {
        ran('Model.marked', arg)
      }

      public static unmarked() {
        ran('Model.unmarked')
      }

      @Backgroundable()
      public marked(arg: string) {
        ran('Model#marked', arg)
      }

      public unmarked() {
        ran('Model#unmarked')
      }
    }

    beforeEach(() => {
      PsychicAppWorkers.getOrFail().set('requireBackgroundableDecorator', true)
    })

    it('runs a marked method, and refuses an unmarked one with retries', async () => {
      const user = await createUser()

      for (const [klass, name] of [
        [Service, 'Service.marked'],
        [Scheduled, 'Scheduled.marked'],
        [Model, 'Model.marked'],
      ] as const) {
        await registered(klass, async () => {
          await background.doWork(staticJob(GLOBAL_NAME, 'marked', 'a'))
          expect(ran.mock.lastCall).toEqual([name, 'a'])

          const error = await expectRefusedToRunUnmarked(staticJob(GLOBAL_NAME, 'unmarked'))
          expect(error).not.toBeInstanceOf(UnrecoverableError)
        })
      }

      await registered(Model, async () => {
        await background.doWork(instanceJob(GLOBAL_NAME, user.id, 'marked', 'a'))
        expect(ran.mock.lastCall).toEqual(['Model#marked', 'a'])

        await expectRefusedToRunUnmarked(instanceJob(GLOBAL_NAME, user.id, 'unmarked'))
      })

      expect(ran).toHaveBeenCalledTimes(4)
    })

    it('says how to mark the method, and what else can explain the job', async () => {
      await registered(Service, async () => {
        const error = await expectRefusedToRunUnmarked(staticJob(GLOBAL_NAME, 'unmarked'))
        const message = error.message.replace(/\s+/g, ' ')

        expect(message).toContain('add `@Backgroundable()` above `unmarked`')
        expect(message).toContain('`@Backgroundable({ jobParam: true })` if its final parameter is the job')
        expect(message).toContain(
          'If your current code already marks it, this worker is running an older release than the process that enqueued the job',
        )
        expect(message).toContain('unschedule it')
      })
    })

    it('keeps the message and the retries of every other refusal', async () => {
      const user = await createUser()

      await registered(Model, async () => {
        await expectRefusedForGood(staticJob(GLOBAL_NAME, 'create'))
        await expectRefusedForGood(instanceJob(GLOBAL_NAME, user.id, 'destroy'))
      })
      await registered(Service, async () => {
        await expectRefusedForGood(staticJob(GLOBAL_NAME, 'setGlobalName', 'Renamed'))
        for (const [method, reason] of [
          ['background', '`background` belongs to BaseBackgroundedService'],
          ['umarked', 'that class declares no method of that name'],
          ['call', 'that class declares no method of that name'],
        ] as const) {
          const error = await expectRefusedWithRetries(staticJob(GLOBAL_NAME, method))
          expect(error.message).toContain(reason)
          expect(error.message).not.toContain(NOT_MARKED)
        }
      })
    })

    async function expectRefusedToRunUnmarked(job: Job) {
      const error = await errorFrom(job)
      expect(error.name).not.toEqual('UnrecoverableError')
      expect(error.message).toContain(`Refused to run \`unmarked\` on "${GLOBAL_NAME}": ${NOT_MARKED}`)
      return error
    }
  })

  it('exports no error for a refusal: an app has no reason to throw or catch one', () => {
    expect(Object.keys(publicErrors).sort()).toEqual([
      'NoClassForSpecifiedGlobalName',
      'NoQueueForSpecifiedQueueName',
      'NoQueueForSpecifiedWorkstream',
      'RateLimitedPsychicJob',
    ])
  })

  /**
   * Nothing of BullMQ or Redis is mocked here: the jobs are written straight
   * to the queue, as someone with write access to it would, and run by the
   * worker's own loop. The workstream has a name of its own, so no other
   * spec's worker can take these jobs.
   */
  context('run by a real worker, with attempts to spare', () => {
    const ATTEMPTS = 3
    let originalOptions: PsychicBackgroundOptions
    let queue: Queue
    let worker: Worker
    let running: Promise<void>

    beforeEach(async () => {
      const workersApp = PsychicAppWorkers.getOrFail()
      originalOptions = workersApp.backgroundOptions
      const workstream = `job-method-refusal-spec-${process.pid}`
      workersApp.set('background', {
        ...(originalOptions as PsychicBackgroundSimpleOptions),
        namedWorkstreams: [{ name: workstream, workerCount: 1 }],
      })

      const backgroundInstance = new Background()
      backgroundInstance.connect({ activateWorkers: true })
      queue = backgroundInstance.queues.find(queue => queue.name.includes(workstream))!
      worker = backgroundInstance.workers.find(worker => worker.name === queue.name)!
      await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()])
      running = worker.run()
    })

    afterEach(async () => {
      // only the worker: the Redis connections are the test app's own
      await worker.close()
      await running
      await queue.obliterate({ force: true })
      PsychicAppWorkers.getOrFail().set('background', originalOptions)
    })

    /** adds the job and resolves once BullMQ will not run it again */
    async function settled(jobData: BackgroundJobData, onFailedAttempt: () => void = () => {}) {
      const failures: string[] = []
      const done = new Promise<void>(resolve => {
        worker.on('completed', () => resolve())
        worker.on('failed', (job, error) => {
          failures.push(error.message)
          onFailedAttempt()
          void job!.getState().then(state => state === 'failed' && resolve())
        })
      })
      const { id } = await queue.add('BackgroundJobQueueStaticJob', jobData, {
        attempts: ATTEMPTS,
        backoff: { type: 'fixed', delay: 10 },
      })
      await done

      const job = await Job.fromId(queue, id!)
      assert(job)
      return { job, failures }
    }

    context('with requireBackgroundableDecorator on', () => {
      const ran = vi.fn()

      beforeEach(() => {
        PsychicAppWorkers.getOrFail().set('requireBackgroundableDecorator', true)
      })

      it('completes a job for a marked method', async () => {
        class Service extends ApplicationBackgroundedService {
          @Backgroundable()
          public static marked(...args: [arg: string]) {
            ran(...args)
          }
        }

        await registered(Service, async () => {
          const { job, failures } = await settled({ globalName: GLOBAL_NAME, method: 'marked', args: ['a'] })

          expect(failures).toEqual([])
          expect(await job.getState()).toEqual('completed')
          expect(ran.mock.calls).toEqual([['a']])
        })
      })

      it('refuses a job for an unmarked method on every attempt, and never runs it', async () => {
        class Service extends ApplicationBackgroundedService {
          public static unmarked() {
            ran()
          }
        }

        await registered(Service, async () => {
          const { job, failures } = await settled({ globalName: GLOBAL_NAME, method: 'unmarked', args: [] })

          expect(await job.getState()).toEqual('failed')
          expect(job.attemptsMade).toEqual(ATTEMPTS)
          expect(failures).toHaveLength(ATTEMPTS)
          expect(job.failedReason).toContain('it is not marked with @Backgroundable')
        })
        expect(ran).not.toHaveBeenCalled()
      })

      // a worker still on the old release takes a job for a method only the new
      // release marks
      it('completes a job for an unmarked method on a retry that finds it marked', async () => {
        class Service extends ApplicationBackgroundedService {
          public static markedLater() {
            ran()
          }
        }

        await registered(Service, async () => {
          const { job, failures } = await settled(
            { globalName: GLOBAL_NAME, method: 'markedLater', args: [] },
            () => markBackgroundable(Service, 'static', 'markedLater', { jobParam: false }),
          )

          expect(failures).toHaveLength(1)
          expect(await job.getState()).toEqual('completed')
          expect(ran).toHaveBeenCalledTimes(1)
        })
      })

      // `setGlobalName` is a name a worker refuses for good, with an error that
      // ends the retries of the job it is thrown in
      it.each(['unmarked', 'noSuchMethod', 'setGlobalName'])(
        'keeps retrying a job whose method backgrounds `%s`, which is refused',
        async refused => {
          class Service extends ApplicationBackgroundedService {
            @Backgroundable()
            public static async outer(method: string) {
              ran()
              await this.background(method as 'unmarked')
            }

            public static unmarked() {}
          }

          await registered(Service, async () => {
            const { job, failures } = await settled({
              globalName: GLOBAL_NAME,
              method: 'outer',
              args: [refused],
            })

            expect(job.attemptsMade).toEqual(ATTEMPTS)
            expect(failures).toHaveLength(ATTEMPTS)
            for (const failure of failures)
              expect(failure).toContain(`Refused to background or schedule \`${refused}\``)
          })
          expect(ran).toHaveBeenCalledTimes(ATTEMPTS)
        },
      )
    })

    it('fails `create` at once, without a retry', async () => {
      const { job, failures } = await settled({
        globalName: 'User',
        method: 'create',
        args: [{ email: 'attacker@example.com' }],
      })

      expect(await job.getState()).toEqual('failed')
      expect(job.attemptsMade).toEqual(1)
      expect(failures).toHaveLength(1)
      expect(job.failedReason).toContain('Refused to run `create` on "User"')
      expect(await User.count()).toEqual(0)
    })

    it('refuses `background` on a service on every attempt, and never runs it', async () => {
      const ran = vi.fn()
      class Service extends ApplicationBackgroundedService {
        // `background` would run this inline, since the specs invoke jobs automatically
        public static hourly() {
          ran()
        }
      }

      await registered(Service, async () => {
        const { job, failures } = await settled({
          globalName: GLOBAL_NAME,
          method: 'background',
          args: ['hourly'],
        })

        expect(await job.getState()).toEqual('failed')
        expect(job.attemptsMade).toEqual(ATTEMPTS)
        expect(failures).toHaveLength(ATTEMPTS)
        for (const failure of failures)
          expect(failure).toContain(`Refused to run \`background\` on "${GLOBAL_NAME}"`)
      })
      expect(ran).not.toHaveBeenCalled()
    })

    it('retries an undeclared `call` until its attempts are used', async () => {
      const { job, failures } = await settled({
        globalName: DummyService.globalName,
        method: 'call',
        args: [],
      })

      expect(await job.getState()).toEqual('failed')
      expect(job.attemptsMade).toEqual(ATTEMPTS)
      expect(failures).toHaveLength(ATTEMPTS)
      expect(job.failedReason).toContain(`Refused to run \`call\` on "${DummyService.globalName}"`)
    })

    // a worker still on the old release takes a job for a method only the new
    // release declares
    it('completes an undeclared `call` on a retry that finds it declared', async () => {
      const ran = vi.fn()
      class Service extends ApplicationBackgroundedService {}

      await registered(Service, async () => {
        const { job, failures } = await settled(
          { globalName: GLOBAL_NAME, method: 'call', args: ['howyadoin'] },
          () => Object.assign(Service, { call: ran }),
        )

        expect(failures).toHaveLength(1)
        expect(await job.getState()).toEqual('completed')
        expect(job.attemptsMade).toEqual(2)
        expect(ran).toHaveBeenCalledTimes(1)
      })
    })

    // the new release moved the service from one service base class to the
    // other, where `schedule` is a name the app may use
    it('completes a `schedule` the app declares on a retry that finds the service converted', async () => {
      const ran = vi.fn()
      class OldRelease extends ApplicationScheduledService {}
      class NewRelease extends ApplicationBackgroundedService {
        public static schedule(arg: string) {
          ran(this.globalName, arg)
        }
      }
      NewRelease.setGlobalName(GLOBAL_NAME)

      await registered(OldRelease, async () => {
        const { job, failures } = await settled(
          { globalName: GLOBAL_NAME, method: 'schedule', args: ['howyadoin'] },
          () => {
            PsychicAppWorkers.getOrFail().psychicApp.services[GLOBAL_NAME] = NewRelease
          },
        )

        expect(failures).toHaveLength(1)
        expect(await job.getState()).toEqual('completed')
        expect(job.attemptsMade).toEqual(2)
        expect(ran.mock.calls).toEqual([[GLOBAL_NAME, 'howyadoin']])
      })
    })
  })
})

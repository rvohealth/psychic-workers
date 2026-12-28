import { Job, UnrecoverableError } from 'bullmq'
import { Redis } from 'ioredis'
import { background, Backgroundable, PsychicAppWorkers } from '../../../src/package-exports/index.js'
import { PsychicJob } from '../../../src/package-exports/types.js'
import { backgroundableMark } from '../../../src/background/helpers/backgroundableMarks.js'
import WorkerTestUtils from '../../../src/test-utils/WorkerTestUtils.js'
import { JobTypes } from '../../../src/types/background.js'
import createUser from '../../../test-app/spec/factories/UserFactory.js'
import User from '../../../test-app/src/app/models/User.js'
import ApplicationBackgroundedService from '../../../test-app/src/app/services/ApplicationBackgroundedService.js'
import ApplicationScheduledService from '../../../test-app/src/app/services/ApplicationScheduledService.js'
import withRegisteredServices from '../../helpers/withRegisteredServices.js'

describe('@Backgroundable', () => {
  const ran = vi.fn()

  class Service extends ApplicationBackgroundedService {
    @Backgroundable()
    public static plain(arg: string) {
      ran('Service.plain', this.globalName, arg)
    }

    @Backgroundable({ jobParam: true })
    public static withJob(arg: string, job: PsychicJob) {
      ran('Service.withJob', arg, job)
    }

    public static undecorated() {}
  }

  class Model extends User {
    @Backgroundable()
    public static onBoth() {}

    @Backgroundable()
    public plain(arg: string) {
      ran('Model#plain', this.email, arg)
    }

    @Backgroundable({ jobParam: true })
    public withJob(arg: string, job: PsychicJob) {
      ran('Model#withJob', arg, job)
    }

    @Backgroundable({ jobParam: true })
    public onBoth(job: PsychicJob) {
      ran('Model#onBoth', job)
    }

    public undecorated() {}
  }

  it('marks a static method, with its options', () => {
    class Scheduled extends ApplicationScheduledService {
      @Backgroundable()
      public static hourly() {}
    }

    expect(backgroundableMark(Service, 'static', 'plain')).toEqual({ jobParam: false })
    expect(backgroundableMark(Service, 'static', 'withJob')).toEqual({ jobParam: true })
    expect(backgroundableMark(Scheduled, 'static', 'hourly')).toEqual({ jobParam: false })
  })

  it('marks a model’s instance method once a record has been constructed', () => {
    Model.new()

    expect(backgroundableMark(Model, 'instance', 'plain')).toEqual({ jobParam: false })
    expect(backgroundableMark(Model, 'instance', 'withJob')).toEqual({ jobParam: true })
  })

  it('keeps a static and an instance method of the same name apart', () => {
    Model.new()

    expect(backgroundableMark(Model, 'static', 'onBoth')).toEqual({ jobParam: false })
    expect(backgroundableMark(Model, 'instance', 'onBoth')).toEqual({ jobParam: true })
    expect(backgroundableMark(Model, 'static', 'plain')).toBeUndefined()
  })

  it('leaves every other name unmarked', () => {
    Model.new()

    for (const name of ['undecorated', 'missing', 'call', 'constructor', '__proto__']) {
      expect(backgroundableMark(Service, 'static', name)).toBeUndefined()
      expect(backgroundableMark(Model, 'instance', name)).toBeUndefined()
    }
  })

  it('leaves the method itself as it was', async () => {
    await withRegisteredServices({ 'services/BackgroundableSpec': Service }, async () => {
      await Service.background('plain', 'howyadoin')
    })
    expect(ran.mock.lastCall).toEqual(['Service.plain', 'services/BackgroundableSpec', 'howyadoin'])

    Model.new({ email: 'how@yadoin' }).plain('howyadoin')
    expect(ran.mock.lastCall).toEqual(['Model#plain', 'how@yadoin', 'howyadoin'])
  })

  context('in a subclass', () => {
    it('carries over to a method the subclass only inherits', () => {
      class ChildService extends Service {}
      class ChildModel extends Model {}
      ChildModel.new()

      expect(backgroundableMark(ChildService, 'static', 'plain')).toEqual({ jobParam: false })
      expect(backgroundableMark(ChildService, 'static', 'withJob')).toEqual({ jobParam: true })
      expect(backgroundableMark(ChildModel, 'instance', 'plain')).toEqual({ jobParam: false })
      expect(backgroundableMark(ChildModel, 'instance', 'withJob')).toEqual({ jobParam: true })
    })

    it('carries over, with the parent’s options, to an override without the decorator', () => {
      class ChildService extends Service {
        public static override plain() {}
        public static override withJob() {}
      }
      class ChildModel extends Model {
        public override plain() {}
        public override withJob() {}
      }
      ChildModel.new()

      expect(backgroundableMark(ChildService, 'static', 'plain')).toEqual({ jobParam: false })
      expect(backgroundableMark(ChildService, 'static', 'withJob')).toEqual({ jobParam: true })
      expect(backgroundableMark(ChildModel, 'instance', 'plain')).toEqual({ jobParam: false })
      expect(backgroundableMark(ChildModel, 'instance', 'withJob')).toEqual({ jobParam: true })
    })

    it('takes the options of the subclass’s own decorator, and leaves the parent’s alone', () => {
      class ChildService extends Service {
        @Backgroundable({ jobParam: true })
        public static override plain(arg: string, job?: PsychicJob) {
          ran('ChildService.plain', arg, job)
        }

        @Backgroundable()
        public static override withJob() {}
      }
      class GrandchildService extends ChildService {}

      class ChildModel extends Model {
        @Backgroundable({ jobParam: true })
        public override plain(arg: string, job?: PsychicJob) {
          ran('ChildModel#plain', arg, job)
        }

        @Backgroundable()
        public override withJob() {}
      }
      class GrandchildModel extends ChildModel {}

      // an instance method is marked again for every record, so construct
      // parents and children in turn
      for (const model of [Model, ChildModel, GrandchildModel, Model, ChildModel]) model.new()

      for (const service of [ChildService, GrandchildService]) {
        expect(backgroundableMark(service, 'static', 'plain')).toEqual({ jobParam: true })
        expect(backgroundableMark(service, 'static', 'withJob')).toEqual({ jobParam: false })
      }
      for (const model of [ChildModel, GrandchildModel]) {
        expect(backgroundableMark(model, 'instance', 'plain')).toEqual({ jobParam: true })
        expect(backgroundableMark(model, 'instance', 'withJob')).toEqual({ jobParam: false })
      }

      expect(backgroundableMark(Service, 'static', 'plain')).toEqual({ jobParam: false })
      expect(backgroundableMark(Service, 'static', 'withJob')).toEqual({ jobParam: true })
      expect(backgroundableMark(Model, 'instance', 'plain')).toEqual({ jobParam: false })
      expect(backgroundableMark(Model, 'instance', 'withJob')).toEqual({ jobParam: true })
    })
  })

  context('when a spec spies on the method', () => {
    it('still applies to a static method, the class’s own or inherited', () => {
      class ChildService extends Service {}
      vi.spyOn(ChildService, 'plain').mockReturnValue(undefined)
      vi.spyOn(Service, 'withJob').mockReturnValue(undefined)

      expect(backgroundableMark(ChildService, 'static', 'plain')).toEqual({ jobParam: false })
      expect(backgroundableMark(Service, 'static', 'withJob')).toEqual({ jobParam: true })
    })

    it('still applies to an instance method, on one record or on every record', () => {
      vi.spyOn(Model.prototype, 'withJob').mockReturnValue(undefined)
      vi.spyOn(Model.new(), 'plain').mockReturnValue(undefined)

      expect(backgroundableMark(Model, 'instance', 'withJob')).toEqual({ jobParam: true })
      expect(backgroundableMark(Model, 'instance', 'plain')).toEqual({ jobParam: false })
    })
  })

  describe('the job a method is given', () => {
    const GLOBAL_NAME = 'services/BackgroundableSpec'

    // each method takes rest parameters, to record exactly what it was passed
    class RunService extends ApplicationBackgroundedService {
      @Backgroundable()
      public static plain(...args: [arg: string]) {
        ran('plain', ...args)
      }

      @Backgroundable({ jobParam: true })
      public static withJob(...args: [arg: string, job: PsychicJob]) {
        ran('withJob', ...args)
      }

      public static undecorated(...args: [arg: string, job: PsychicJob]) {
        ran('undecorated', ...args)
      }
    }

    class RunScheduled extends ApplicationScheduledService {
      @Backgroundable()
      public static plain(...args: [arg: string]) {
        ran('plain', ...args)
      }

      @Backgroundable({ jobParam: true })
      public static withJob(...args: [arg: string, job: PsychicJob]) {
        ran('withJob', ...args)
      }

      public static undecorated(...args: [arg: string, job: PsychicJob]) {
        ran('undecorated', ...args)
      }
    }

    class RunModel extends User {
      @Backgroundable()
      public static plain(...args: [arg: string]) {
        ran('static plain', ...args)
      }

      @Backgroundable({ jobParam: true })
      public static withJob(...args: [arg: string, job: PsychicJob]) {
        ran('static withJob', ...args)
      }

      public static undecorated(...args: [arg: string, job: PsychicJob]) {
        ran('static undecorated', ...args)
      }

      @Backgroundable()
      public plain(...args: [arg: string]) {
        ran('plain', this.id, ...args)
      }

      @Backgroundable({ jobParam: true })
      public withJob(...args: [arg: string, job: PsychicJob]) {
        ran('withJob', this.id, ...args)
      }

      public undecorated(...args: [arg: string, job: PsychicJob]) {
        ran('undecorated', this.id, ...args)
      }
    }

    async function registered(
      klass: { setGlobalName(globalName: string): void } | typeof User,
      block: () => Promise<void>,
    ) {
      // a Dream's `setGlobalName` is private
      const registrable = klass as unknown as { setGlobalName(globalName: string): void }
      await withRegisteredServices({ [GLOBAL_NAME]: registrable }, block)
    }

    // carried by the app's default queue, as an inline job is, so no example
    // opens a Redis connection
    function buildJob(method: string, id?: unknown) {
      const type: JobTypes = id ? 'BackgroundJobQueueModelInstanceJob' : 'BackgroundJobQueueStaticJob'
      return new Job(background.queues[0]!, type, { globalName: GLOBAL_NAME, method, args: ['a'], id }, {})
    }

    const anyJob = expect.any(Job) as Job

    it('reaches a service’s method only with `jobParam: true`, or without the decorator', async () => {
      await registered(RunService, async () => {
        await RunService.background('plain', 'a')
        expect(ran.mock.lastCall).toEqual(['plain', 'a'])

        await RunService.background('withJob', 'a')
        expect(ran.mock.lastCall).toEqual(['withJob', 'a', anyJob])

        await RunService.background('undecorated', 'a')
        expect(ran.mock.lastCall).toEqual(['undecorated', 'a', anyJob])
      })
    })

    it('reaches a scheduled service’s method only with `jobParam: true`, or without the decorator', async () => {
      await registered(RunScheduled, async () => {
        await background.doWork(buildJob('plain'))
        expect(ran.mock.lastCall).toEqual(['plain', 'a'])

        await background.doWork(buildJob('withJob'))
        expect(ran.mock.lastCall).toEqual(['withJob', 'a', anyJob])

        await background.doWork(buildJob('undecorated'))
        expect(ran.mock.lastCall).toEqual(['undecorated', 'a', anyJob])
      })
    })

    it('reaches a model’s static method only with `jobParam: true`, or without the decorator', async () => {
      await registered(RunModel, async () => {
        await RunModel.background('plain', 'a')
        expect(ran.mock.lastCall).toEqual(['static plain', 'a'])

        await RunModel.background('withJob', 'a')
        expect(ran.mock.lastCall).toEqual(['static withJob', 'a', anyJob])

        await RunModel.background('undecorated', 'a')
        expect(ran.mock.lastCall).toEqual(['static undecorated', 'a', anyJob])
      })
    })

    it('reaches a model’s instance method only with `jobParam: true`, or without the decorator', async () => {
      const { id } = await createUser()

      await registered(RunModel, async () => {
        const model = await RunModel.findOrFail(id)

        await model.background('plain', 'a')
        expect(ran.mock.lastCall).toEqual(['plain', id, 'a'])

        await model.background('withJob', 'a')
        expect(ran.mock.lastCall).toEqual(['withJob', id, 'a', anyJob])

        await model.background('undecorated', 'a')
        expect(ran.mock.lastCall).toEqual(['undecorated', id, 'a', anyJob])
      })
    })

    it('is the job that ran, with its signal', async () => {
      const job = buildJob('withJob')

      await registered(RunService, async () => {
        await background.doWork(job)
      })

      const given = ran.mock.lastCall!.at(-1) as PsychicJob
      expect(given).toBe(job)
      expect(given.signal).toBeInstanceOf(AbortSignal)
    })

    context('when an override has no decorator', () => {
      it('is kept from it by a parent marked without `jobParam`, even if it declares `job?`', async () => {
        class ChildService extends RunService {
          public static override plain(...args: [arg: string, job?: PsychicJob]) {
            ran('child plain', ...args)
          }
        }
        class ChildModel extends RunModel {
          public override plain(...args: [arg: string, job?: PsychicJob]) {
            ran('child plain', this.id, ...args)
          }
        }
        const { id } = await createUser()

        await registered(ChildService, async () => {
          await background.doWork(buildJob('plain'))
        })
        expect(ran.mock.lastCall).toEqual(['child plain', 'a'])

        await registered(ChildModel, async () => {
          await background.doWork(buildJob('plain', id))
        })
        expect(ran.mock.lastCall).toEqual(['child plain', id, 'a'])
      })

      it('is given it by a parent marked `jobParam: true`', async () => {
        class ChildService extends RunService {
          public static override withJob(...args: [arg: string, job: PsychicJob]) {
            ran('child withJob', ...args)
          }
        }

        await registered(ChildService, async () => {
          await background.doWork(buildJob('withJob'))
        })
        expect(ran.mock.lastCall).toEqual(['child withJob', 'a', anyJob])
      })
    })

    it('reaches an override with its own `jobParam: true`', async () => {
      class ChildService extends RunService {
        @Backgroundable({ jobParam: true })
        public static override plain(...args: [arg: string, job?: PsychicJob]) {
          ran('child plain', ...args)
        }
      }
      class ChildModel extends RunModel {
        @Backgroundable({ jobParam: true })
        public override plain(...args: [arg: string, job?: PsychicJob]) {
          ran('child plain', this.id, ...args)
        }
      }
      const { id } = await createUser()

      await registered(ChildService, async () => {
        await background.doWork(buildJob('plain'))
      })
      expect(ran.mock.lastCall).toEqual(['child plain', 'a', anyJob])

      await registered(ChildModel, async () => {
        await background.doWork(buildJob('plain', id))
      })
      expect(ran.mock.lastCall).toEqual(['child plain', id, 'a', anyJob])
    })

    it('stays away from a method marked without `jobParam` when a spec spies on it', async () => {
      const spy = vi.spyOn(RunService, 'plain').mockReturnValue(undefined)

      await registered(RunService, async () => {
        await RunService.background('plain', 'a')
      })
      expect(spy.mock.lastCall).toEqual(['a'])
    })
  })

  describe('when the app enqueues with requireBackgroundableDecorator on', () => {
    const GLOBAL_NAME = 'services/RequiredBackgroundableSpec'
    const getterRan = vi.fn()

    class RequiredService extends ApplicationBackgroundedService {
      @Backgroundable()
      public static marked(arg: string) {
        ran('marked', arg)
      }

      public static unmarked(arg: string) {
        ran('unmarked', arg)
      }

      public static unmarkedProperty = (arg: string) => {
        ran('unmarkedProperty', arg)
      }

      public static get getter() {
        getterRan()
        return () => {}
      }

      public onAnInstance() {}
    }

    class RequiredScheduled extends ApplicationScheduledService {
      @Backgroundable()
      public static marked(arg: string) {
        ran('marked', arg)
      }

      public static unmarked(arg: string) {
        ran('unmarked', arg)
      }

      public static get getter() {
        getterRan()
        return () => {}
      }
    }

    class RequiredModel extends User {
      @Backgroundable()
      public static marked(arg: string) {
        ran('static marked', arg)
      }

      public static unmarked(arg: string) {
        ran('static unmarked', arg)
      }

      // the instance method of this name is not marked
      @Backgroundable()
      public static markedOnTheClassOnly() {}

      @Backgroundable()
      public marked(arg: string) {
        ran('marked', arg)
      }

      public unmarked(arg: string) {
        ran('unmarked', arg)
      }

      public markedOnTheClassOnly() {}

      public static get getter() {
        getterRan()
        return () => {}
      }

      public get getter() {
        getterRan()
        return () => {}
      }
    }

    // the entry points, for any method name: the types refuse some of the names
    // used here
    interface Enqueuer {
      background(method: string, ...args: unknown[]): Promise<void>
      backgroundWith(opts: object, method: string, ...args: unknown[]): Promise<void>
      backgroundWithDelay(delay: object, method: string, ...args: unknown[]): Promise<void>
    }
    interface Scheduler {
      schedule(pattern: string, method: string, ...args: unknown[]): Promise<void>
    }
    type Enqueue = (method: string) => Promise<void>

    function enqueuerEntryPoints(name: string, enqueuer: () => unknown): [string, Enqueue][] {
      const target = () => enqueuer() as Enqueuer
      return [
        [`${name}.background`, method => target().background(method, 'a')],
        [`${name}.backgroundWith`, method => target().backgroundWith({ priority: 'last' }, method, 'a')],
        [
          `${name}.backgroundWith a delay`,
          method => target().backgroundWith({ delay: { seconds: 30 } }, method, 'a'),
        ],
        [`${name}.backgroundWithDelay`, method => target().backgroundWithDelay({ seconds: 30 }, method, 'a')],
        [
          `${name}.backgroundWithDelay and a jobId`,
          method => target().backgroundWithDelay({ seconds: 30, jobId: 'debounced' }, method, 'a'),
        ],
      ]
    }

    let record: RequiredModel
    const onService = enqueuerEntryPoints('Service', () => RequiredService)
    const onModel = enqueuerEntryPoints('Model', () => RequiredModel)
    const onRecord = enqueuerEntryPoints('record', () => record)
    const onScheduled: [string, Enqueue][] = [
      [
        'Scheduled.schedule',
        method => (RequiredScheduled as unknown as Scheduler).schedule('0 0 1 1 *', method, 'a'),
      ],
    ]

    async function registered(block: () => Promise<void>) {
      await withRegisteredServices(
        {
          [GLOBAL_NAME]: RequiredService,
          [`${GLOBAL_NAME}/Scheduled`]: RequiredScheduled,
          // a Dream's `setGlobalName` is private
          [`${GLOBAL_NAME}/Model`]: RequiredModel as unknown as { setGlobalName(name: string): void },
        },
        block,
      )
    }

    async function refusal(enqueue: Enqueue, method: string) {
      let error: Error | undefined
      await registered(async () => {
        error = await enqueue(method).then(
          () => undefined,
          (error: Error) => error,
        )
      })
      if (!error) throw new Error(`expected \`${method}\` to be refused`)

      // thrown inside a running job, an UnrecoverableError would end that job's retries
      expect(error).not.toBeInstanceOf(UnrecoverableError)
      expect(error.name).toEqual('Error')
      expect(error.message).toContain(`Refused to background or schedule \`${method}\` on "${GLOBAL_NAME}`)
      return error.message.replace(/\s+/g, ' ')
    }

    /** every Redis key that belongs to one of the app's queues */
    async function redisKeys() {
      const keys = await Promise.all(
        background.queues.map(queue => (queue.opts.connection as Redis).keys(`${queue.qualifiedName}:*`)),
      )
      return keys.flat()
    }

    async function keysAddedBy(block: () => Promise<unknown>) {
      const before = new Set(await redisKeys())
      await block()
      return (await redisKeys()).filter(key => !before.has(key))
    }

    const ADD_THE_DECORATOR = 'add `@Backgroundable()` above'

    beforeEach(async () => {
      PsychicAppWorkers.getOrFail().set('requireBackgroundableDecorator', true)
      const { id } = await createUser()
      record = await RequiredModel.findOrFail(id)
    })

    context('with jobs going to Redis', () => {
      beforeEach(async () => {
        PsychicAppWorkers.getOrFail().set('testInvocation', 'manual')
        await WorkerTestUtils.clean()
        await Promise.all(background.queues.map(queue => queue.waitUntilReady()))
      })

      afterEach(async () => {
        await WorkerTestUtils.clean()
      })

      it.each([...onService, ...onScheduled, ...onModel, ...onRecord])(
        '%s refuses an unmarked method and writes nothing, and takes a marked one',
        async (_, enqueue) => {
          const added = await keysAddedBy(async () => {
            const message = await refusal(enqueue, 'unmarked')
            expect(message).toContain('it is not marked with @Backgroundable')
            expect(message).toContain(`${ADD_THE_DECORATOR} \`unmarked\``)
          })
          expect(added).toEqual([])

          expect(await keysAddedBy(() => registered(() => enqueue('marked')))).not.toEqual([])
          expect(ran).not.toHaveBeenCalled()
        },
      )

      it.each([...onService, ...onScheduled, ...onModel, ...onRecord])(
        '%s refuses a getter without running it, and writes nothing',
        async (_, enqueue) => {
          const added = await keysAddedBy(async () => {
            expect(await refusal(enqueue, 'getter')).toContain('method of that name')
          })
          expect(added).toEqual([])
          expect(getterRan).not.toHaveBeenCalled()
        },
      )

      it('takes any name, as before, when the setting is off', async () => {
        PsychicAppWorkers.getOrFail().set('requireBackgroundableDecorator', false)

        for (const [, enqueue] of [...onService, ...onScheduled, ...onModel, ...onRecord]) {
          for (const method of ['unmarked', 'getter', 'noSuchMethod', 'setGlobalName']) {
            await WorkerTestUtils.clean()
            expect(await keysAddedBy(() => registered(() => enqueue(method)))).not.toEqual([])
          }
        }
        expect(getterRan).not.toHaveBeenCalled()
      })
    })

    it.each([
      ['a service base class', onService[0]![1], 'setGlobalName', 'BaseBackgroundedService'],
      ['a service’s own base class', onService[0]![1], 'background', 'BaseBackgroundedService'],
      ['a scheduled service’s own base class', onScheduled[0]![1], 'unschedule', 'BaseScheduledService'],
      ['Dream, on a model', onModel[0]![1], 'create', 'BaseBackgroundedModel'],
      ['Dream, on a record', onRecord[0]![1], 'destroy', 'BaseBackgroundedModel'],
    ])('says to use another name for one that belongs to %s', async (_, enqueue, method, baseName) => {
      const message = await refusal(enqueue, method)
      expect(message).toContain(`\`${method}\` belongs to ${baseName}`)
      expect(message).toContain('under a name the base class does not use')
      expect(message).not.toContain(ADD_THE_DECORATOR)
    })

    it.each([
      ['a mistyped name', onService[0]![1], 'markde', 'static'],
      ['a name JavaScript declares', onService[0]![1], 'call', 'static'],
      ['a service’s instance method', onService[0]![1], 'onAnInstance', 'static'],
      ['a mistyped name to schedule', onScheduled[0]![1], 'markde', 'static'],
      ['a mistyped name on a model', onModel[0]![1], 'markde', 'static'],
      ['a mistyped name on a record', onRecord[0]![1], 'markde', 'instance'],
    ])('says to correct or declare %s', async (_, enqueue, method, kind) => {
      const message = await refusal(enqueue, method)
      expect(message).toContain(`that class declares no ${kind} method of that name`)
      expect(message).toContain('correct the name')
      expect(message).not.toContain(ADD_THE_DECORATOR)
    })

    it('says to write a method assigned as a property as a method', async () => {
      const message = await refusal(onService[0]![1], 'unmarkedProperty')
      expect(message).toContain(`${ADD_THE_DECORATOR} \`unmarkedProperty\``)
      expect(message).toContain('If `unmarkedProperty` is assigned as a property, write it as a method first')
    })

    it('does not accept the mark of a static method for an instance method of the same name', async () => {
      expect(await refusal(onRecord[0]![1], 'markedOnTheClassOnly')).toContain(ADD_THE_DECORATOR)
      await registered(() => onModel[0]![1]('markedOnTheClassOnly'))
    })

    it('runs a marked method, one a subclass inherits or overrides, and one a spec spies on', async () => {
      class Child extends RequiredService {}
      class ChildWithOverride extends RequiredService {
        public static override marked(arg: string) {
          ran('override', arg)
        }
      }

      await registered(async () => {
        await RequiredService.background('marked', 'a')
        expect(ran.mock.lastCall).toEqual(['marked', 'a'])
        await RequiredModel.background('marked', 'b')
        expect(ran.mock.lastCall).toEqual(['static marked', 'b'])
        await record.background('marked', 'c')
        expect(ran.mock.lastCall).toEqual(['marked', 'c'])
      })

      await withRegisteredServices({ [GLOBAL_NAME]: Child }, async () => {
        await Child.background('marked', 'd')
        expect(ran.mock.lastCall).toEqual(['marked', 'd'])

        const spy = vi.spyOn(Child, 'marked').mockReturnValue(undefined)
        await Child.background('marked', 'e')
        expect(spy.mock.lastCall).toEqual(['e'])
      })
      await withRegisteredServices({ [GLOBAL_NAME]: ChildWithOverride }, async () => {
        await ChildWithOverride.background('marked', 'f')
        expect(ran.mock.lastCall).toEqual(['override', 'f'])
      })
    })
  })
})

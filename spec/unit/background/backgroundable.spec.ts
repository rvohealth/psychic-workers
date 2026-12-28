import { Job } from 'bullmq'
import { background, Backgroundable } from '../../../src/package-exports/index.js'
import { PsychicJob } from '../../../src/package-exports/types.js'
import { backgroundableMark } from '../../../src/background/helpers/backgroundableMarks.js'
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
})

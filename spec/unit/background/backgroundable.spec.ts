import { Backgroundable } from '../../../src/package-exports/index.js'
import { PsychicJob } from '../../../src/package-exports/types.js'
import { backgroundableMark } from '../../../src/background/helpers/backgroundableMarks.js'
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
})

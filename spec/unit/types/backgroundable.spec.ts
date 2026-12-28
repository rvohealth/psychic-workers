/* eslint-disable @typescript-eslint/no-unused-vars */
import { Job } from 'bullmq'
import { Backgroundable } from '../../../src/package-exports/index.js'
import { PsychicJob } from '../../../src/package-exports/types.js'
import ApplicationModel from '../../../test-app/src/app/models/ApplicationModel.js'
import User from '../../../test-app/src/app/models/User.js'
import ApplicationBackgroundedService from '../../../test-app/src/app/services/ApplicationBackgroundedService.js'
import ApplicationScheduledService from '../../../test-app/src/app/services/ApplicationScheduledService.js'

/**
 * Compile-time checks on where `@Backgroundable` may be written.
 * `pnpm build:test-app` (which type checks this directory, unlike
 * `pnpm build`) is what runs them; a rejected case carries
 * `@ts-expect-error`, which fails the build if the line stops being an error.
 * Vitest strips types, so `pnpm uspec` passes this file whatever the types
 * say, and none of the functions below is ever called.
 */

// BullMQ Pro is on a private registry and cannot be installed here. This
// stands in for its `JobPro`, a subclass of BullMQ's `Job`.
class JobProStandIn extends Job {
  public getBatch(): Job[] {
    return []
  }
}

function accepted() {
  class Service extends ApplicationBackgroundedService {
    @Backgroundable()
    public static noArguments() {}

    @Backgroundable({})
    public static async optionalArgument(a: string, b?: number) {
      return Promise.resolve(b)
    }

    @Backgroundable({ jobParam: false })
    public static restArguments(...args: string[]) {}

    @Backgroundable({ jobParam: true })
    public static psychicJob(a: string, job: PsychicJob) {}

    @Backgroundable({ jobParam: true })
    public static bullMQJob(job: Job) {}

    @Backgroundable({ jobParam: true })
    public static proJob(job: PsychicJob<JobProStandIn>) {}

    @Backgroundable({ jobParam: true })
    public static optionalPsychicJob(a: string, job?: PsychicJob) {}

    @Backgroundable({ jobParam: true })
    public static optionalBullMQJob(a: string, job?: Job) {}

    @Backgroundable({ jobParam: true })
    public static jobOrUndefined(a: string, job: PsychicJob | undefined) {}

    // `any` could be the job or not, so both forms take it
    @Backgroundable()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    public static finalAny(a: any) {}

    @Backgroundable({ jobParam: true })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    public static finalAnyWithJob(a: any) {}

    @Backgroundable()
    public static generic<T extends string>(a: T) {
      return a
    }

    // the return type is inferred, and leads back to this class
    @Backgroundable()
    public static async enqueuesItself(id: string) {
      return await this.background('enqueuesItself', id)
    }

    @Backgroundable()
    public static typedThis(this: typeof Service, a: string) {}

    @Backgroundable()
    public static genericThis<T extends typeof Service>(this: T, a: string) {}

    @Backgroundable({ jobParam: true })
    public static typedThisWithJob(this: typeof Service, a: string, job: PsychicJob) {}
  }

  class Child extends Service {
    // an override can add the job to its parent's parameters only as optional
    @Backgroundable({ jobParam: true })
    public static override noArguments(job?: PsychicJob) {}

    // the compiler cannot see that this override inherits a mark that keeps the
    // job from it
    public static override generic<T extends string>(a: T, job?: PsychicJob) {
      return a
    }
  }

  abstract class AbstractService extends ApplicationBackgroundedService {
    @Backgroundable()
    public static onAbstractClass(a: string) {}
  }

  class GenericService<T> extends ApplicationBackgroundedService {
    declare public value: T

    @Backgroundable()
    public static onGenericClass(a: string) {}
  }

  // only the other service base class uses the name `schedule`
  class ServiceWithSchedule extends ApplicationBackgroundedService {
    @Backgroundable()
    public static async schedule() {
      return Promise.resolve()
    }
  }

  class ServiceWithLooseSchedule extends ApplicationBackgroundedService {
    @Backgroundable()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    public static async schedule(...args: any[]): Promise<any> {
      return Promise.resolve()
    }
  }

  class ScheduledService extends ApplicationScheduledService {
    @Backgroundable()
    public static hourly(a: string) {}

    @Backgroundable({ jobParam: true })
    public static hourlyWithJob(job: PsychicJob) {}

    // only the other service base class uses this name
    @Backgroundable()
    public static background() {}
  }

  class Model extends User {
    @Backgroundable()
    public static onTheClass(a: string) {}

    @Backgroundable()
    public onARecord(a: string) {
      return this.id
    }

    @Backgroundable({ jobParam: true })
    public async onARecordWithJob(a: string, job: PsychicJob) {
      return Promise.resolve(this.onARecord(a))
    }

    @Backgroundable()
    public typedThis(this: Model, a: string) {}

    @Backgroundable({ jobParam: true })
    public genericThisWithJob<T extends Model>(this: T, a: string, job: PsychicJob) {}
  }

  abstract class AbstractModel extends User {
    @Backgroundable()
    public onAbstractModel() {}
  }
}

function rejected(jobParam: boolean, optionalJobParam: { jobParam?: true }) {
  // @ts-expect-error the decorator goes above a method
  @Backgroundable()
  class DecoratedClass extends ApplicationBackgroundedService {}

  class Service extends ApplicationBackgroundedService {
    // @ts-expect-error only a model can run an instance method
    @Backgroundable()
    public instanceMethod() {}

    // @ts-expect-error not public
    @Backgroundable()
    private static privateMethod() {}

    // @ts-expect-error not public
    @Backgroundable()
    protected static protectedMethod() {}

    // @ts-expect-error not public
    @Backgroundable()
    static #hashPrivateMethod() {}

    // @ts-expect-error a name the base class uses
    @Backgroundable()
    public static override setGlobalName(globalName: string) {}

    // @ts-expect-error a method assigned as a property
    @Backgroundable()
    public static property = async (a: string) => Promise.resolve(a)

    // @ts-expect-error not a method
    @Backgroundable()
    public static get getter() {
      return () => {}
    }

    // @ts-expect-error not a method
    @Backgroundable()
    public static accessor accessor = () => {}

    // @ts-expect-error the parentheses are missing
    @Backgroundable
    public static noParentheses() {}

    // @ts-expect-error a misspelled option
    @Backgroundable({ jobParams: true })
    public static misspelledOption(job: PsychicJob) {}

    public static callsHidden() {
      this.privateMethod()
      this.#hashPrivateMethod()
    }
  }

  class ScheduledService extends ApplicationScheduledService {
    // @ts-expect-error only a model can run an instance method
    @Backgroundable()
    public instanceMethod() {}

    // @ts-expect-error a name the base class uses
    @Backgroundable()
    public static override async unschedule(id: string) {
      return Promise.resolve(!!id)
    }
  }

  class Model extends User {
    // @ts-expect-error not public
    @Backgroundable()
    private privateMethod() {}

    // @ts-expect-error not public
    @Backgroundable()
    protected protectedMethod() {}

    // @ts-expect-error a name Dream uses on the class
    @Backgroundable()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    public static override create(): any {}

    // @ts-expect-error a name Dream uses on a record
    @Backgroundable()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    public override reload(): any {}

    // @ts-expect-error a method assigned as a property
    @Backgroundable()
    public property = (a: string) => a

    public callsHidden() {
      this.privateMethod()
    }
  }

  class NoBaseClass {
    // @ts-expect-error the class extends no workers base class
    @Backgroundable()
    public static onTheClass() {}

    // @ts-expect-error the class extends no workers base class
    @Backgroundable()
    public onAnInstance() {}
  }

  class ModelThatIsNotBackgrounded extends ApplicationModel {
    // @ts-expect-error the model does not extend BaseBackgroundedModel
    @Backgroundable()
    public static onTheClass() {}

    // @ts-expect-error the model does not extend BaseBackgroundedModel
    @Backgroundable()
    public onARecord() {}
  }

  class JobParam extends ApplicationBackgroundedService {
    // @ts-expect-error takes the job without `jobParam: true`
    @Backgroundable()
    public static psychicJob(a: string, job: PsychicJob) {}

    // @ts-expect-error takes the job without `jobParam: true`
    @Backgroundable({ jobParam: false })
    public static bullMQJob(job: Job) {}

    // @ts-expect-error takes the job without `jobParam: true`
    @Backgroundable()
    public static proJob(job: PsychicJob<JobProStandIn>) {}

    // @ts-expect-error takes the job without `jobParam: true`
    @Backgroundable()
    public static optionalPsychicJob(a: string, job?: PsychicJob) {}

    // @ts-expect-error takes the job without `jobParam: true`
    @Backgroundable()
    public static optionalBullMQJob(a: string, job?: Job) {}

    // @ts-expect-error takes the job without `jobParam: true`
    @Backgroundable()
    public static jobOrUndefined(a: string, job: PsychicJob | undefined) {}

    // @ts-expect-error `jobParam: true` without a job parameter
    @Backgroundable({ jobParam: true })
    public static noArguments() {}

    // @ts-expect-error `jobParam: true` without a job parameter
    @Backgroundable({ jobParam: true })
    public static otherArgument(a: string) {}

    // @ts-expect-error `jobParam: true` with the job before the last parameter
    @Backgroundable({ jobParam: true })
    public static jobNotLast(job: PsychicJob, a: string) {}

    // @ts-expect-error a value the compiler cannot check
    @Backgroundable({ jobParam })
    public static notALiteral(job: PsychicJob) {}

    // @ts-expect-error options that may leave `jobParam` out
    @Backgroundable(optionalJobParam)
    public static optionalOption(job: PsychicJob) {}

    // @ts-expect-error a type argument in place of the option
    @Backgroundable<true>()
    public static typeArgument(job: PsychicJob) {}

    // @ts-expect-error takes the job without `jobParam: true`
    @Backgroundable()
    public static typedThis(this: typeof JobParam, job: PsychicJob) {}
  }

  class ModelJobParam extends User {
    // @ts-expect-error takes the job without `jobParam: true`
    @Backgroundable()
    public withJob(job: PsychicJob) {}

    // @ts-expect-error `jobParam: true` without a job parameter
    @Backgroundable({ jobParam: true })
    public withoutJob(a: string) {}
  }
}

class BackgroundedService extends ApplicationBackgroundedService {
  @Backgroundable({ jobParam: true })
  public static jobOrUndefined(a: string, job: PsychicJob | undefined) {}

  @Backgroundable({ jobParam: true })
  public static onlyJobOrUndefined(job: Job | undefined) {}

  public static notMarked(a: string, job: PsychicJob | undefined) {}

  @Backgroundable({ jobParam: true })
  public static optionalJob(a: string, job?: PsychicJob) {}

  @Backgroundable({ jobParam: true })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public static finalAny(a: string, b: any) {}

  @Backgroundable()
  public static stringOrUndefined(a: string, b: string | undefined) {}
}

class ScheduledServiceWithJob extends ApplicationScheduledService {
  @Backgroundable({ jobParam: true })
  public static jobOrUndefined(a: string, job: PsychicJob | undefined) {}
}

class BackgroundedModel extends User {
  @Backgroundable({ jobParam: true })
  public static onTheClass(a: string, job: PsychicJob | undefined) {}

  @Backgroundable({ jobParam: true })
  public onARecord(a: string, job: PsychicJob | undefined) {}
}

/**
 * The background calls leave out the same final parameter that
 * `jobParam: true` asks for. So the caller never passes the job.
 */
async function enqueued(model: BackgroundedModel) {
  await BackgroundedService.background('jobOrUndefined', 'a')
  await BackgroundedService.backgroundWith({ priority: 'urgent' }, 'jobOrUndefined', 'a')
  await BackgroundedService.background('onlyJobOrUndefined')
  await BackgroundedService.background('notMarked', 'a')
  await ScheduledServiceWithJob.schedule('* * * * *', 'jobOrUndefined', 'a')
  await BackgroundedModel.background('onTheClass', 'a')
  await model.background('onARecord', 'a')

  // @ts-expect-error a placeholder would take the job's place
  await BackgroundedService.background('jobOrUndefined', 'a', undefined)
  // @ts-expect-error a placeholder would take the job's place
  await BackgroundedService.background('notMarked', 'a', undefined)
  // @ts-expect-error a placeholder would take the job's place
  await ScheduledServiceWithJob.schedule('* * * * *', 'jobOrUndefined', 'a', undefined)
  // @ts-expect-error a placeholder would take the job's place
  await model.background('onARecord', 'a', undefined)
  // @ts-expect-error every argument before the job is still required
  await BackgroundedService.background('jobOrUndefined')

  await BackgroundedService.background('optionalJob', 'a')

  // `any` could be the job or not, so it stays an argument
  await BackgroundedService.background('finalAny', 'a', 1)
  // @ts-expect-error the `any` argument is required
  await BackgroundedService.background('finalAny', 'a')

  // `undefined` alone does not make a parameter the job
  await BackgroundedService.background('stringOrUndefined', 'a', undefined)
  // @ts-expect-error the last argument is required
  await BackgroundedService.background('stringOrUndefined', 'a')
}

describe('@Backgroundable types', () => {
  it('are checked at compile time', () => {
    expect(accepted).toBeTypeOf('function')
    expect(rejected).toBeTypeOf('function')
    expect(enqueued).toBeTypeOf('function')
  })
})

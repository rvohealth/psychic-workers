import { Job } from 'bullmq'
import { PsychicJob } from '../../../src/package-exports/types.js'
import User from '../../../test-app/src/app/models/User.js'
import ApplicationBackgroundedService from '../../../test-app/src/app/services/ApplicationBackgroundedService.js'
import DummyScheduledService from '../../../test-app/src/app/services/DummyScheduledService.js'
import DummyService from '../../../test-app/src/app/services/DummyService.js'

/**
 * Compile-time checks on `PsychicJob` and on the entry points that drop a
 * trailing job parameter from the arguments they require. `pnpm build:test-app`
 * (which type checks this directory, unlike `pnpm build`) is what runs them; a
 * rejected case carries `@ts-expect-error`, which fails the build if the line
 * stops being an error. Vitest strips types, so `pnpm uspec` passes this file
 * whatever the types say, and `compileOnly` is never called.
 */

// BullMQ Pro is on a private registry and cannot be installed here. Pro's
// `JobPro` is understood to extend open-source BullMQ's `Job`, which this
// stands in for: a subclass adding a Pro-only member.
class JobProStandIn extends Job {
  public getBatch(): Job[] {
    return []
  }
}

class ProStyleService extends ApplicationBackgroundedService {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public static async run(arg: string, job: PsychicJob<JobProStandIn>) {}
}

async function compileOnly(job: PsychicJob, user: User) {
  // @ts-expect-error the signal is read-only
  job.signal = new AbortController().signal

  // the job is never an argument: each entry point drops a trailing PsychicJob
  await DummyService.background('classRunInBGWithJobArg', 'bottlearum')
  // @ts-expect-error the job is not passed by the caller
  await DummyService.background('classRunInBGWithJobArg', 'bottlearum', job)

  await User.background('classRunInBGWithJobArg', 'bottlearum')
  await user.background('instanceRunInBG', 'bottlearum')
  // @ts-expect-error the job is not passed by the caller
  await user.background('instanceRunInBG', 'bottlearum', job)

  await DummyScheduledService.schedule('* * * * *', 'classRunInBgWithJobArg', 'bottlearum')
  // @ts-expect-error the job is not passed by the caller of schedule() either
  await DummyScheduledService.schedule('* * * * *', 'classRunInBgWithJobArg', 'bottlearum', job)
  // @ts-expect-error schedule() still requires every argument before the job
  await DummyScheduledService.schedule('* * * * *', 'classRunInBgWithJobArg')

  await ProStyleService.background('run', 'abc')
  // @ts-expect-error the job is not passed by the caller
  await ProStyleService.background('run', 'abc', {} as PsychicJob<JobProStandIn>)
}

describe('PsychicJob', () => {
  it('is checked at compile time', () => {
    expectTypeOf<PsychicJob>().toExtend<Job>()
    expectTypeOf<PsychicJob['signal']>().toEqualTypeOf<AbortSignal>()

    // a Pro app's job keeps Pro's own members and gains the signal
    expectTypeOf<PsychicJob<JobProStandIn>>().toExtend<Job>()
    expectTypeOf<PsychicJob<JobProStandIn>['getBatch']>().toEqualTypeOf<() => Job[]>()
    expectTypeOf<PsychicJob<JobProStandIn>['signal']>().toEqualTypeOf<AbortSignal>()

    expect(compileOnly).toBeTypeOf('function')
  })
})

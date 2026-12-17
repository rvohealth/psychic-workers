import { PsychicJob } from '../../../../src/package-exports/types.js'
import ApplicationScheduledService from './ApplicationScheduledService.js'

export default class DummyScheduledService extends ApplicationScheduledService {
  // a scheduled method may declare the job it is handed: `schedule()` does not
  // require it as an argument
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public static async classRunInBgWithJobArg(arg: 'bottlearum', job: PsychicJob) {}
}

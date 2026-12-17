import { Job } from 'bullmq'
import ApplicationBackgroundedService from './ApplicationBackgroundedService.js'

export default class DummyService extends ApplicationBackgroundedService {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-explicit-any
  public static async classRunInBG(arg: any) {}

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public static async classRunInBGWithJobArg(arg: 'bottlearum', job: Job) {}
}

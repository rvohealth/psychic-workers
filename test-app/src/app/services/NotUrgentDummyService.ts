import { BackgroundJobConfig } from '../../../../src/types/background.js'
import ApplicationBackgroundedService from './ApplicationBackgroundedService.js'

export default class NotUrgentDummyService extends ApplicationBackgroundedService {
  public static override get backgroundJobConfig(): BackgroundJobConfig<ApplicationBackgroundedService> {
    return { priority: 'not_urgent' }
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-explicit-any
  public static async classRunInBG(arg: any) {}
}

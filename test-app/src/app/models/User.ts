import { DreamColumn, DreamSerializers } from '@rvoh/dream/types'
import { Job } from 'bullmq'
import { PsychicJob } from '../../../../src/package-exports/types.js'
import { BackgroundJobConfig } from '../../../../src/types/background.js'
import ApplicationBackgroundedModel from './ApplicationBackgroundedModel.js'

export default class User extends ApplicationBackgroundedModel {
  public override get table() {
    return 'users' as const
  }

  public static override get backgroundJobConfig(): BackgroundJobConfig<ApplicationBackgroundedModel> {
    return { priority: 'urgent', workstream: 'snazzy' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public async instanceRunInBG(arg: any, job: PsychicJob) {
    await this.instanceMethodToTest(arg, job)
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-explicit-any
  public async instanceMethodToTest(b: any, job: Job) {}

  // eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-explicit-any
  public static async classRunInBG(arg: any) {}

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public static async classRunInBGWithJobArg(arg: 'bottlearum', job: PsychicJob) {}

  public get serializers(): DreamSerializers<User> {
    return {
      default: 'UserSerializer',
      summary: 'UserSummarySerializer',
    }
  }

  public id: DreamColumn<User, 'id'>
  public email: DreamColumn<User, 'email'>
  public createdAt: DreamColumn<User, 'createdAt'>
  public updatedAt: DreamColumn<User, 'updatedAt'>

  public async testBackground(arg: string, job: Job) {
    return await this._testBackground(this.id, arg, job)
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-explicit-any
  public async _testBackground(userId: any, arg: string, job: Job) {}
}

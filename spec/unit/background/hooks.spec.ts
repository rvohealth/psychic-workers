import { Background } from '../../../src/package-exports/index.js'
import { PsychicWorkersHookEventType } from '../../../src/psychic-app-workers/index.js'
import initializePsychicApp from '../../../test-app/src/cli/helpers/initializePsychicApp.js'

describe('PsychicWorkers hooks', () => {
  beforeEach(() => {
    process.env.__PSYCHIC_HOOKS_TEST_CACHE = ''
  })

  function expectHookCalled(hookEventType: PsychicWorkersHookEventType) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    expect((process.env as any).__PSYCHIC_HOOKS_TEST_CACHE.split(',')).toEqual(
      expect.arrayContaining([hookEventType]),
    )
  }

  it('processes hooks for workers:shutdown', async () => {
    // spec files share one process, so shut down an instance of our own rather
    // than the `background` singleton, whose queues later files reuse. Initialize
    // the app again first: the root beforeEach built the singleton's queues on the
    // Redis connections the current app config holds, and shutdown() quits the
    // connections its instance was built on
    await initializePsychicApp()
    const instance = new Background()
    instance.connect()
    await instance.shutdown()
    expectHookCalled('workers:shutdown')
  })
})

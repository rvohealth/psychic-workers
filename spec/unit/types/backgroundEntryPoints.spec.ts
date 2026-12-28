import { background } from '../../../src/package-exports/index.js'
import User from '../../../test-app/src/app/models/User.js'
import DummyService from '../../../test-app/src/app/services/DummyService.js'

/**
 * An app enqueues through the base classes (`background`, `backgroundWith` and
 * `schedule`). The methods of the `background` singleton behind them take any
 * class and any method name, so an app cannot call those.
 *
 * Compile-time only: `pnpm build:test-app` fails here if one of the calls
 * stops being an error. Vitest strips types, so `pnpm uspec` always passes,
 * and no call is made.
 */
describe('the enqueueing methods behind the base classes', () => {
  it('cannot be called by an app', () => {
    const calls = [
      // @ts-expect-error staticMethod is private
      () => background.staticMethod(DummyService, 'classRunInBG', { globalName: 'DummyService' }),
      // @ts-expect-error scheduledMethod is private
      () => background.scheduledMethod(DummyService, '* * * * *', 'classRunInBG', { globalName: '' }),
      // @ts-expect-error modelInstanceMethod is private
      () => background.modelInstanceMethod(User.new(), 'testBackground', {}),
    ]

    expect(calls).toHaveLength(3)
  })
})

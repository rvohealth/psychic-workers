import '../../test-app/src/conf/loadEnv.js'

import { configDefaults, defineConfig } from 'vitest/config'

// Spec files named *.isolated.spec.ts run in a process of their own (the unit-isolated project below). A
// file belongs there when it needs a fresh process: it calls vi.mock, vi.doMock or vi.resetModules (in a
// shared process a module mock reaches every later file that imports the mocked module through another,
// and a module reset re-evaluates modules for every later file; eslint.config.js forbids those calls in
// every other spec file), or it connects the `background` singleton itself, in beforeAll, with its own
// background options (the singleton builds its queues once per process).
const ISOLATED_SPECS = '**/*.isolated.spec.?(c|m)[jt]s?(x)'

export default defineConfig({
  test: {
    dir: './spec/unit',
    globals: true,
    setupFiles: ['luxon-jest-matchers', './spec/unit/setup/hooks.ts'],
    fileParallelism: true,
    maxConcurrency: parseInt(process.env.DREAM_PARALLEL_TESTS || '1'),
    maxWorkers: parseInt(process.env.DREAM_PARALLEL_TESTS || '1'),
    mockReset: true,
    watch: false,
    // Files run in a new order every time, to surface a file that depends on what an earlier one did.
    // Repeat an order with --sequence.seed=<the seed printed at the start of the run>. Vitest reads this
    // option from the root config only.
    sequence: { shuffle: { files: true } },

    globalSetup: './spec/unit/setup/globalSetup.ts',

    // Both projects inherit everything above. Vitest 5 merges arrays into inline projects, so include and
    // exclude live only here (one at the root would put every file in both projects) and setupFiles is not
    // repeated. A root globalSetup runs once per run and is not inherited.
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          // Every spec file a worker runs shares one process, so a file must not leave module, global or env
          // state, fake timers or listeners behind for the next.
          isolate: false,
          exclude: [...configDefaults.exclude, ISOLATED_SPECS],
        },
      },
      { extends: true, test: { name: 'unit-isolated', isolate: true, include: [ISOLATED_SPECS] } },
    ],
  },
})

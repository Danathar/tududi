// StrykerJS configuration for the mutation check on changed lines.
// scripts/mutation-check.mjs runs it once per Jest suite, setting
// MUTATION_PROJECT to `backend`, `backend-unit`, `backend-changed`,
// `frontend` or `service-worker` and passing the changed line ranges with `--mutate`; the
// `mutate` list below is only a fallback for a hand run (`npx stryker run`),
// which mutates every source file of the suite and takes hours. See
// docs/quality.md.
// `service-worker` (public/sw.js) runs under the frontend Jest config.
const project = ['frontend', 'service-worker'].includes(process.env.MUTATION_PROJECT) ? 'frontend' : 'backend';
// The fork's tooling (scripts/ and the Bash guard hook) is tested with plain
// `node --test` files, not Jest. For those suites mutation-check.mjs passes
// the test files to run in MUTATION_TEST_COMMAND, and Stryker's built-in
// `command` runner runs that command once per mutant.
const testCommand = process.env.MUTATION_TEST_COMMAND;
// For the `backend-unit` suite mutation-check.mjs lists the unit tests of the
// mutated files in MUTATION_JEST_TESTS (JSON, repository-relative), and for
// `backend-changed` the backend test files the branch changes. Jest then
// runs those files only, instead of every test related to the mutated files.
const jestTests = process.env.MUTATION_JEST_TESTS ? JSON.parse(process.env.MUTATION_JEST_TESTS) : null;

const suites = {
    backend: {
        // Same Jest config `npm run backend:test` uses; mutation-check.mjs
        // sets NODE_ENV=test for it.
        configFile: 'backend/jest.config.js',
        mutate: [
            'backend/{modules,services,middleware,models,utils,shared}/**/*.js',
            '!backend/**/locales/**',
            '!backend/models/index.js',
        ],
    },
    frontend: {
        // Same Jest config `npm run frontend:test` uses.
        configFile: 'jest.config.js',
        mutate: [
            'frontend/**/*.{js,jsx,ts,tsx}',
            '!frontend/**/__tests__/**',
            '!frontend/**/*.{test,spec}.{js,jsx,ts,tsx}',
            '!frontend/**/*.d.ts',
            '!frontend/index.tsx',
        ],
    },
};

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
    packageManager: 'npm',
    ...(testCommand
        ? {
              testRunner: 'command',
              commandRunner: { command: testCommand },
              // The command runner cannot tell which test covers which mutant.
              coverageAnalysis: 'off',
              mutate: ['scripts/*.{js,mjs}', '.claude/hooks/*.mjs'],
          }
        : {
              testRunner: 'jest',
              plugins: ['@stryker-mutator/jest-runner'],
              jest: {
                  projectType: 'custom',
                  configFile: suites[project].configFile,
                  // Run only the tests related to the mutated files, or
                  // only the listed ones. The backend config's rootDir is
                  // backend/; the frontend config's is the repository root.
                  enableFindRelatedTests: !jestTests,
                  ...(jestTests
                      ? {
                            config: {
                                testMatch: jestTests.map((t) =>
                                    project === 'frontend' ? `<rootDir>/${t}` : t.replace(/^backend\//, '<rootDir>/')
                                ),
                            },
                        }
                      : {}),
              },
              coverageAnalysis: 'perTest',
              mutate: suites[project].mutate,
          }),
    // Top-level paths the sandbox copy does not need (anchored, so
    // backend/docs, which the API docs load, is still copied). The tooling
    // tests read docs/ (the policy and fork-delta checks), so it stays for
    // them.
    ignorePatterns: [
        '/dist',
        '/coverage',
        '/coverage-frontend',
        '/backend/coverage',
        '/screenshots',
        '/e2e',
        ...(testCommand ? [] : ['/docs']),
        '/reports',
    ],
    // event-recorder writes one file per tested mutant as it finishes, so a
    // run the time budget stops still leaves the mutants it tested;
    // mutation-check.mjs reads them from MUTATION_EVENTS.
    reporters: ['clear-text', 'progress', 'json', 'event-recorder'],
    // One report per suite; mutation-check.mjs reads it by the suite's name.
    jsonReporter: { fileName: `reports/mutation/${process.env.MUTATION_PROJECT ?? project}.json` },
    eventReporter: { baseDir: process.env.MUTATION_EVENTS ?? 'reports/mutation/events' },
    // mutation-check.mjs decides the result from the report and the survivors
    // ledger, so Stryker's own score threshold never fails the run.
    thresholds: { high: 80, low: 60, break: null },
    timeoutMS: 60000,
    // The initial test run (the dry run) runs every test related to the
    // mutated files. A file most of the backend loads, such as one
    // backend/models/user.js imports, pulls in most of the integration suite,
    // about 10 minutes on CI; Stryker's default of 5 minutes stopped it before
    // any mutant ran (#435). This is longer than the CI job's
    // --budget-minutes (ci.yml), so in CI the budget, which ends the check
    // with an "incomplete" notice instead of a failure, always comes first.
    dryRunTimeoutMinutes: 55,
    tempDirName: '.stryker-tmp',
    cleanTempDir: true,
};

# The Gherkin scenarios run in Vitest through QuickPickle

The scenarios in `features/` run as Vitest tests through the QuickPickle plugin (`quickpickle`): each `.feature` file is a test file, and its step definitions are shared across features, as in Cucumber. Because the scenarios run inside Vitest, their step definitions reuse what the other tests already use: `@effect/vitest`, the test fixtures and the Docker sshd. The step definitions import QuickPickle's API, so moving to another runner means rewriting all of them.

## Considered Options

- `@amiceli/vitest-cucumber`, also in Vitest. Rejected: each feature needs its own `.spec.ts` file that binds every scenario by name, which is more code, and the binding breaks when a scenario is renamed.
- `@cucumber/cucumber`, Cucumber's own runner. Rejected: it runs outside Vitest, so it cannot reuse `@effect/vitest`, the test fixtures or the Docker sshd setup.

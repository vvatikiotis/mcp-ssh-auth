# Coding standards

The rules to hold while writing and reviewing code in `src/`, `scripts/`, `harness/` and `test/`. The scenarios in `features/` say what the MCP server does; this file says how its code is written. Where they disagree, `features/` wins. The worked examples behind the testing rules are in [`docs/TESTING_STANDARDS.md`](./docs/TESTING_STANDARDS.md).

## Checks

- `pnpm typecheck`: the Effect build of `tsc` (`effect-tsgo tsc`) with the strict options in `tsconfig.json` and the Effect correctness rules of its `@effect/language-service` plugin. Every rule of the pinned `@effect/tsgo` is listed there as `error` or `off`, except the deprecated `preferSchemaOverJson`, which Effect replaced with `globalJson` and `globalJsonInEffect` (both listed); a rule that an upgrade adds runs at its own default until it is listed, so an upgrade lists its new rules. These rules have no baseline: the code passes all of them. Plain `tsc` does not run them.
- The editor shows the same `tsc` errors as you type. `pnpm install` patches `node_modules/typescript` with the Effect build (`effect-tsgo patch` in the `prepare` script), and `.vscode/settings.json` points VS Code's TypeScript 7 extension (`TypeScriptTeam.native-preview`, installed by hand) at it. If the patch is missing, only the editor loses the Effect errors: `pnpm typecheck` calls `effect-tsgo tsc` itself.
- `pnpm lint`: type-aware oxlint (`.oxlintrc.json`): the TypeScript rules (types, promises, switches, complexity) and, through `@effect/tsgo`, the global API rules and `node-builtin-import`; and the checks of `scripts/lint.ts` itself, named `lint(…)`.
- Each rule below names the check that enforces it: `tsc` rules in camelCase as `tsconfig.json` lists them, oxlint rules in kebab-case, the checks of `scripts/lint.ts` as `lint(…)`.
- The pre-commit hook (`scripts/git-hooks/pre-commit`, installed by `pnpm install`) runs both when a commit touches a `.ts` file, `.oxlintrc.json`, `lint-baseline.json`, `tsconfig.json` or `package.json`. They check the working tree, not only what is staged.
- Older oxlint findings are counted per file and rule in `lint-baseline.json`, which only shrinks. A new finding fails `pnpm lint`; fix it, never add it to the baseline. A file you touch should leave review with fewer. When a fix lowers a count, `pnpm lint` fails until you run `pnpm lint --update` in the same commit.
- Lint serves the code, not the other way round. Choose the code that is clearest for an agent to read and change. When a lint rule fights that code, change the rule in `.oxlintrc.json` or, for a rule with no options there, in `scripts/lint.ts`, and in this file, in the same PR, with the **Operator**'s approval. Never choose a worse design to lower a count.
- Never silence a rule with a disable comment.

## Credentials stay out of every result

The threat model (ADR 0007) is the reason this code exists. Its rules come before every other rule here.

- Hold a Credential or Access token as `Redacted.Redacted<string>` from the moment it is read. Call `Redacted.value` only to send it (an HTTP header, a program's stdin), to build another form of it that is again `Redacted` (`basicForm` in `src/api.ts`), or to search output for it (`src/withheld.ts`). Never to log it or put it in text the agent sees.
- Every result of the MCP server's tools (output, response body, error text) passes the check in `src/withheld.ts` against every Credential and Access token used in that call. A new tool, or a new path out of an existing one, gets that check and a test that leaks a Credential through it.
- A refusal never falls back. When a check fails, the call fails with an error that says why; it does not retry another way, drop to a weaker mode or quietly use a default. `test/no-fallback.test.ts` is the model: a test proves the refused path reaches nothing.
- An error's `message` never quotes a Credential, Access token or a response that may carry one. Only `message` reaches the agent; an error's `cause` never does.

## Effect and configuration

Use Effect's services, such as `FileSystem` and `Clock`, instead of Node's APIs where they give typed errors or let a test supply a fake (`node-builtin-import`). Path math uses `node:path`: on Node, Effect's `Path` is the same code and adds neither. The Node APIs kept on purpose are listed, with their reasons, in `scripts/lint.ts`. Effect does not leak into the MCP server's tools: an agent sees text, never an Effect type.

Read every setting a run needs at its start, in its entry point (see "Global APIs have one owner"), not at the moment of use, and pass it in. A missing or bad setting then stops the MCP server before it serves a call, and the error names the setting.

### Effect's own correctness rules

Besides the rules in the sections below, `pnpm typecheck` runs every rule the Effect plugin itself enables by default, as an error. Most guard code this repo does not have yet; they apply when it is added.

- Effect 4 only: no API removed or renamed in Effect 4 (`outdatedApi`), no `@effect/schema` or `@effect/match` import (`obsoleteSchemaImport`, `obsoleteMatchImport`), no deprecated `Effect.gen` adapter (`effectGenUsesAdapter`), one copy of each Effect package (`duplicatePackage`), no API marked experimental (`experimentalApiUsage`). APIs marked unstable, such as `FileSystem` and `ChildProcess`, are allowed: `unstableApiUsage` is the one default rule turned off.
- Errors and tests: no Effect inside an error (`effectInFailure`); no Effect returned from a plain Vitest callback, where nothing runs it (`floatingEffectInVitest`).
- `Effect.fn`: never called at once, use `Effect.gen` (`effectFnIife`); its parameters are typed (`effectFnImplicitAny`).
- Layers and services: every service a Layer needs is provided (`missingLayerContext`); no Layer in `Layer.mergeAll` provides what another needs (`layerMergeAllWithDependencies`); a Layer that needs a `Scope` is `Layer.scoped` (`scopeInLayerEffect`); one `Effect.provide` per Effect (`multipleEffectProvide`); a service has no type parameters (`genericEffectServices`), is an object (`nonObjectEffectServiceType`) and names its own class (`classSelfMismatch`).
- Schema classes: no overridden constructor (`overriddenSchemaConstructor`), no object literal in place of an instance (`schemaClassObjectLiteral`), no instance member on `Schema.Opaque` (`schemaOpaqueInstanceMember`), no `NaN` or `Infinity` literal (`schemaLiteralNonFinite`).

### Effects are run, never dropped

An Effect is a description of work; one that is neither yielded nor returned does nothing.

- Yield or return every Effect: `yield* eff`, never a bare `eff;` or `yield eff` (`floatingEffect`, `missingStarInYieldEffectGen`).
- Inside `Effect.gen`, `return yield* eff`, never `return eff` (`returnEffectInGen`). An Effect that never succeeds, such as a failure, is `return yield*` too, so no code after it looks reachable (`missingReturnYieldStar`).
- Never `await` an Effect, and never call `Effect.run*` inside one (`runEffectInsideEffect`).
- Nothing hides an Effect or a Promise where nobody runs or awaits it: not an Effect that succeeds with a Promise (`promiseInEffectSuccess`), not `Effect.sync` returning a Promise, which is `Effect.tryPromise` (`lazyPromiseInEffectSync`), not an Effect nested in a `void` success (`effectInVoidSuccess`).
- Every service an Effect needs is provided where it runs (`missingEffectContext`).

### Failures are handled in Effect, not around it

Inside `Effect.gen`, a failure is a value in the error channel, not a thrown exception.

- Fail with `return yield* new SomeError(...)`, never `throw`.
- No `try`/`catch` inside a generator: use `Effect.try` or `Effect.tryPromise`, with a `catch` (`tryCatchInEffectGen`, `effectTryWithoutCatch`).
- No synchronous Schema decode inside an Effect: use `Schema.decodeUnknownEffect` (`schemaSyncInEffect`).
- Never catch an Effect that cannot fail (`catchUnfailableEffect`), and never leave an error unhandled where the type says it must be (`missingEffectError`).
- Every error in the error channel is a `Data.TaggedError` (`ConfigError`, `ToolError`, …), never the global `Error`, and keeps the underlying error as `cause`, in tests too (`globalErrorInEffectFailure`, `globalErrorInEffectCatch`, `unknownInEffectCatch`). `cause` is required: an error with no underlying error (one built from a check, or from a finished process's exit code, timeout or stderr) passes `cause: undefined`, and so does one whose underlying error carries a Credential or Access token.

### Effects stay inside their boundary

- Run an Effect only at a boundary: an entry point (the MCP server's, through `startMcpServer` in `src/server.ts`, where Effect meets the MCP SDK; or a script run on its own that uses Effect), and in tests. Anywhere else, return an Effect.
- Never swallow a failure silently. Catch the tag you expect, or log what you drop.
- Use `Effect.tryPromise`, not `Effect.promise`, for a promise that can reject. `Effect.promise` turns a rejection into a defect: the fiber dies with an untyped error instead of the call failing with a message. A file operation such as `rm` or `readdir` can reject.

## Control flow

### A switch over a union names every member

A `switch` on a union lists every member as its own `case`, even the ones that share a branch, and has no `default`. A `default` that absorbs the leftover members also absorbs the member someone adds next, which then takes the fallback branch without anyone deciding it should. Without a `default`, adding a member fails the lint until each switch says what to do with it (`switch-exhaustiveness-check`).

### Functions stay simple

No function has a cyclomatic complexity over 15 (`complexity`, `modified` variant, so a whole `switch` counts once). Over the limit, split it: extract named helpers. Never a disable comment.

## Errors outside Effect

### Throw Errors, not values

Outside Effect, throw an `Error` or a subclass of one. A thrown string or plain object has no stack and fails every `instanceof Error` check, so the handler that reports it loses track of where it came from (`only-throw-error`).

### Every promise is awaited, handled or marked void

A promise nobody awaits loses its rejection, and the work it started may still be running after the caller has moved on. Await it, or `.catch` it where it is made. When fire-and-forget is the intent, write `void promise`. Do not hand an async function to a slot that expects a `void` callback, such as an event listener: nothing there awaits or catches what it returns (`no-floating-promises`, `no-misused-promises`).

## Function signatures

Optional parameters passed to functions are scrutinised extremely carefully. They are a huge source of bugs, by omission. Prioritise correctness over backwards compatibility.

## Types

### Every `any` is a leak

An `any` switches the type checker off for every value that flows through it. Write the type you mean: a known shape gets a named `interface`; an unknown one gets `unknown` and is narrowed; one that varies by caller gets a generic constrained to the real thing (`<R extends Something>`, not `<R>`).

An assertion (`as`, `<T>x`, `x!`) is a hidden `any`: narrow instead. `as const` and `satisfies` pass. Narrow a third-party `any`, such as the result of `JSON.parse`, once, at the edge. A helper that must cast is a generic whose type parameter is constrained, never a bare `<T>(v: unknown): T`.

Enforced in tests too: `no-explicit-any`, `no-unsafe-*`, `consistent-type-assertions`, `no-non-null-assertion`, `ban-ts-comment`.

## Interface design

### Deep modules

Prefer deep modules: small interface, deep implementation. Avoid shallow modules, whose many methods only pass through to a thin implementation. When designing, ask: can I reduce the number of methods? Can I simplify the parameters? Can I hide more complexity inside? The `codebase-design` skill has the vocabulary.

### Global APIs have one owner

`process.env`, `fetch`, `Date`, timers, `Math.random` and `console` fail lint outside their owner (`process-env`, `global-fetch`, `global-date`, `global-timers`, `global-random`, `global-console`, each also `-in-effect`; in `src/`, `lint(process-env-outside-main)` also catches a `process.env` that is spread or destructured). `process.env` belongs to the entry points: `src/main.ts` (the MCP server), `scripts/install-claude-code.ts` and `scripts/install-pi.ts` (the installers), and `vitest.config.ts` (the test runs). The others belong to Effect's `Clock`, `Random` and `Effect.log`, or a module passed in.

### Design for testability

1. Accept dependencies, don't create them: pass external dependencies in rather than constructing them inside.
2. Return results, don't produce side effects: a function that returns a value is easier to test than one that mutates state.
3. Small surface area: fewer methods mean fewer tests, fewer parameters a simpler test setup.

## Comments

Only entry-point interface JSDoc: a comment on an exported function, type or constant, saying what a caller needs to know. ADRs in `docs/adr/` hold decisions, and `features/` holds the rules and the attacks they stop. No lint rule enforces this yet: hold new code to it. When you touch a file whose comments hold reasoning that `features/` and `docs/adr/` lack, propose that reasoning as a change to them (a decision to confirm, see `AGENTS.md`), and delete the comment once the Operator approves it.

## Testing

Tests verify behaviour through public interfaces, not implementation details. Code can change entirely; tests should not break unless behaviour changed.

Mock at system boundaries only: external APIs, time and randomness, and the file system when a real one is not practical. Everything inside the boundary goes in real: never mock your own modules or internal collaborators. When something is hard to test without mocking an internal, redesign the interface.

Every test must be able to fail for a plausible real bug that an agent or the Operator would see; if you cannot name the bug, do not write the test. For what earns a place, worked examples, red flags and TDD, read [`docs/TESTING_STANDARDS.md`](./docs/TESTING_STANDARDS.md).

# Testing standards

The worked examples behind the testing rules in [`CODING_STANDARDS.md`](../CODING_STANDARDS.md). Read those two rules first: behaviour through public interfaces, and mocking at system boundaries only. Everything here is how they look in practice.

## What earns a test its place

The rule: a test must be able to fail for a plausible real bug in behaviour an agent, the Operator or a caller observes.

Worth a test: the rules of `features/`; parsers (the config file, `ssh -G` output, API paths); every refusal and every withheld result; regressions for a real past bug (a test from a `fix:` commit stays); guard and convention tests such as `test/docs-check.test.ts` and `test/lint-baseline.test.ts`.

Not worth a test:

- _Tautologies_: a mock returning what it was told, a restated constant, config or lookup table, a type being a type.
- _Implementation details_: call counts, call order, private helpers or internal state shape. Anything that breaks on a harmless refactor.
- _Near-duplicates_: the same rule at the same seam with another literal.
- _Glue_: a pass-through, a one-line mapping, a function that parses and delegates. Test what it delegates to.
- _Someone else's code_: that `yaml` parses, the MCP SDK answers or ssh connects.

Prefer one test at the right seam over the same rule re-checked through several layers.

## Good tests

Integration-style tests that exercise real code paths through public APIs. They describe _what_ the system does, not _how_.

```typescript
// GOOD: tests observable behaviour through the public interface
test("ssh_put refuses a local symlink", async () => {
  const f = await connected();
  await symlink(join(f.workDir, "real"), join(f.workDir, "link"));
  const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "link", remote_path: "/tmp/a" });
  expect(textOf(result)).toContain("is a symlink; file transfers do not follow it");
});
```

- Test behaviour agents and callers care about.
- Use the public API only.
- Survive internal refactors.
- One logical assertion per test.

## Bad tests

```typescript
// BAD: mocks an internal collaborator, tests HOW not WHAT
test("connect calls readCredential", async () => {
  const read = vi.spyOn(credentials, "readCredential");
  await connect(host);
  expect(read).toHaveBeenCalledWith(host.entry);
});

// BAD: bypasses the interface to verify by other means
test("ssh_connect starts a master", async () => {
  await f.callTool("ssh_connect", { host: "example-host-4" });
  expect(existsSync(controlPath)).toBe(true);
});
```

```typescript
// BAD: the test restates the implementation; the function IS the spec
test("megabytes formats bytes as MB", () => {
  expect(megabytes(1024 * 1024)).toBe("1 MB");
});
```

Red flags:

- Mocking internal collaborators (your own modules).
- Testing private functions.
- Asserting on call counts or the order of internal calls.
- A test that breaks when refactoring without a change of behaviour.
- A test name that describes HOW, not WHAT.
- Verifying by external means (reading a file the code wrote) instead of through the interface.
- Testing a trivial function (a one-liner, a simple mapping, string concatenation) where the test only mirrors the code.
- Thin delegation tests: when a function only parses input and calls another, testing that it "delegates correctly" by mocking the callee duplicates the code in the test. Test the callee.

## Mocking at a boundary

Prefer SDK-style interfaces over generic fetchers at boundaries: each function is mockable on its own, with a single return shape and no conditional logic in the test setup.

## TDD workflow: vertical slices

Write one test, make it pass, then write the next. Writing every test first produces tests that verify _imagined_ behaviour and are insensitive to real changes.

```
RED→GREEN: test1→impl1
RED→GREEN: test2→impl2
RED→GREEN: test3→impl3
```

Each test responds to what you learned from the previous cycle. Get to GREEN before you refactor.

/**
 * The 11 s limit of `ssh_connect` when it runs out before the login starts (`id-connect-cap-before-login`). The clock
 * is a fake one, so no test waits for it. The limits that run out during the login are in connection.test.ts.
 */
import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Layer } from "effect";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { elapse, type Fixture, isWaiting, startFixture, testClock, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

let sshd: TestSshd;
beforeAll(async () => {
  sshd = await startSshd();
});
afterAll(async () => {
  await sshd?.stop();
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

/** Run `use` with the local machine's file system. */
const onLocal = <A, E>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* FileSystem.FileSystem);
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

/** Node's `FileSystem`, except that listing a `pass` store never ends, as on a network drive that does not answer. */
const hangingPassStore = (onList: () => void) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return FileSystem.FileSystem.of({
        ...fs,
        readDirectory: (path, options) =>
          path.endsWith("/password-store") ? Effect.sync(onList).pipe(Effect.andThen(Effect.never)) : fs.readDirectory(path, options),
      });
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer));

test("ssh -G and the pass entry lookup share the 11 s: when they run out, ssh_connect fails without connecting", async () => {
  const clock = testClock();
  let lookingUp = false;
  // An `ssh -G` that answers only once the file `go` is next to it.
  const folder = await onLocal((fs) => fs.makeTempDirectory({ prefix: "sst-slow-ssh-g-" }));
  const sshG = join(folder, "ssh-g");
  await onLocal((fs) =>
    fs.writeFileString(sshG, `#!/bin/sh\nwhile [ ! -f '${folder}/go' ]; do sleep 0.05; done\nexec /usr/bin/ssh "$@"\n`, { mode: 0o755 }),
  );
  try {
    fixture = await startFixture({
      config: "hosts:\n  example-host-4: { sudo: false }\n",
      // Not key-only, so ssh_connect looks up the pass entry.
      sshConfig: sshd.hostBlock("example-host-4", { identityFile: false }),
      sshGBin: sshG,
      fileSystem: hangingPassStore(() => {
        lookingUp = true;
      }),
      clock,
    });
    const before = await sshd.authCount();

    const call = fixture.callTool("ssh_connect", { host: "example-host-4", address: sshd.address });
    // Each step stays within its own limit; ssh -G takes 9 s of the 11 s, so the lookup has 2 s left.
    await expect.poll(() => isWaiting(clock, 11_000), { timeout: 10_000 }).toBe(true);
    await Effect.runPromise(clock.adjust(9_000));
    await onLocal((fs) => fs.writeFileString(join(folder, "go"), ""));
    await expect.poll(() => lookingUp, { timeout: 10_000 }).toBe(true);
    await elapse(clock, 2_000);
    const result = await call;

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "Connecting to 'example-host-4' timed out after 11 s, before the login started (in ssh -G, or looking up its pass entry). The Operator checks that 'ssh -G example-host-4' answers at once.",
    );
    expect(await sshd.authCount()).toEqual(before);
    expect(await fixture.sockets()).toEqual([]);
  } finally {
    await onLocal((fs) => fs.remove(folder, { recursive: true }));
  }
});

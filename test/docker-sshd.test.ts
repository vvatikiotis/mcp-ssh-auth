/**
 * What the Docker tests rely on when they look at the Host with `exec` of `docker-sshd.ts`: a command that fails without an
 * error, or whose output is cut, would let a test pass that must fail.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type DockerSshd, dockerImageAvailable, startDockerSshd } from "./docker-sshd.ts";

describe.skipIf(!dockerImageAvailable())("exec of the Docker sshd", () => {
  let sshd: DockerSshd;
  beforeAll(async () => {
    sshd = await startDockerSshd();
  }, 60_000);
  afterAll(async () => {
    await sshd?.stop();
  });

  test("returns stdout exactly, whatever the command prints", () => {
    expect(sshd.exec("printf ' é\\0\\n\\nno end of line'; echo noise >&2")).toBe(" é\0\n\nno end of line");
    expect(sshd.exec("true")).toBe("");
    expect(sshd.exec("head -c 900000 /dev/zero | tr '\\0' y")).toBe("y".repeat(900_000));
    expect(sshd.exec("echo 'it''s' \"$(printf 'two\nlines')\"")).toBe("its two\nlines\n");
  });

  test("throws when the command fails, with its stderr, and runs the next one", () => {
    expect(() => sshd.exec("echo out; echo 'the reason' >&2; exit 3")).toThrow(/the reason/);
    expect(() => sshd.exec("if")).toThrow(/Syntax error/);
    expect(sshd.exec("echo next")).toBe("next\n");
  });

  test("runs each command in a session and shell of its own", () => {
    sshd.exec("cd /tmp; umask 077; export LEFT=1");
    expect(sshd.exec('echo "$(pwd) $(umask) $LEFT"')).toBe("/ 0022 \n");
    expect(() => sshd.exec("kill -KILL 0")).toThrow();
    expect(sshd.exec("echo next")).toBe("next\n");
  });

  test("gives the command no stdin", () => {
    expect(sshd.exec("cat")).toBe("");
  });

  test("waits for the output of a process that the command leaves behind", () => {
    expect(sshd.exec("setsid sh -c 'sleep 0.3; echo late'")).toBe("late\n");
    expect(sshd.exec("(sleep 0.3; echo late) 2>/dev/null & echo first")).toBe("first\nlate\n");
    expect(() => sshd.exec("(sleep 0.3; echo 'late reason' >&2) >/dev/null & exit 4")).toThrow(/exit code 4: .*\nlate reason$/s);
  });

  test("throws once the container is stopped", async () => {
    const stopped = await startDockerSshd();
    await stopped.stop();
    expect(() => stopped.exec("true")).toThrow(/stopped/);
  });
});

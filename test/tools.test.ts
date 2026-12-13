import { afterEach, describe, expect, test } from "vitest";
import { type Fixture, startFixture } from "./fixture.ts";

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

describe("tool list", () => {
  test("ssh_hosts is listed with readOnlyHint", async () => {
    fixture = await startFixture({ config: "hosts: {}\n" });
    const { tools } = await fixture.client.listTools();
    const sshHosts = tools.find((t) => t.name === "ssh_hosts");
    expect(sshHosts?.annotations?.readOnlyHint).toBe(true);
  });
});

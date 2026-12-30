/**
 * Step definitions of the scenarios of `features/api.feature` on `ca_file`. The three forms are tried on a process of
 * the MCP server, whose config file is in the `~/.config/ssh-secrets-mcp/` of an account of its own. That folder holds
 * two CAs, one in `ca.pem` and another in `certs/ca.pem`, and each signed the certificate of an API.
 */
import { dirname, join } from "node:path";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { onLocal, textOf } from "../fixture.ts";
import { type CertificateAuthority, FOR_LOCALHOST } from "../https-api.ts";
import { ADVICE, anotherCa, failedOn4, startHttps, startHttpsProcess, writeFiles } from "./api-https.ts";
import type { ApiWorld } from "./api-calls.ts";
import {
  badCaFile,
  badField,
  type BadProfile,
  type BadProfilesWorld,
  EMPTY_CA_FILE,
  EXAMPLE_PROFILE,
  expectBadProfiles,
  expectExampleProfileError,
  outside,
  THREE_FORMS,
} from "./config.ts";
import type { DocString } from "./example-hosts.ts";
import { testCa } from "./servers.ts";
import type { DataTable } from "./tools.ts";

interface CaFile {
  readonly name: "ca.pem" | "certs/ca.pem";
  readonly pem: string;
  readonly url: string;
}

interface CaFileWorld extends ApiWorld {
  files: { readonly inFolder: CaFile; readonly inCerts: CaFile };
}

const FORMS: ReadonlyMap<string, (name: string) => string> = new Map([
  ["An absolute path", (name) => `<home>/.config/ssh-secrets-mcp/${name}`],
  ["A path starting with `~/`", (name) => `~/.config/ssh-secrets-mcp/${name}`],
  ["A relative path", (name) => name],
]);

Given("a `ca_file`", async (world: CaFileWorld) => {
  const caFile = async (name: CaFile["name"], { pem, serverCertificate }: CertificateAuthority): Promise<CaFile> => {
    const { port } = await startHttps(world, await serverCertificate(FOR_LOCALHOST));
    return { name, pem, url: `https://localhost:${port}` };
  };
  world.files = { inFolder: await caFile("ca.pem", await testCa()), inCerts: await caFile("certs/ca.pem", await anotherCa(world)) };
});

Then("it is written in one of three forms:", async (world: CaFileWorld, table: DataTable) => {
  const { inFolder, inCerts } = world.files;
  expect(table.rows().map(([form]) => form)).toEqual([...FORMS.keys()]);
  const profiles = [...FORMS.values()].flatMap((write, form) =>
    [inFolder, inCerts].map(({ name, url }) => ({ name: `form-${form}-${dirname(name)}`, url, caFile: write(name) })),
  );
  const others = [
    { name: "ca-of-certs", url: inCerts.url, caFile: inFolder.name },
    { name: "ca-of-folder", url: inFolder.url, caFile: inCerts.name },
  ];
  const expectEach = await startHttpsProcess(world, [...profiles, ...others], async (folder) => {
    await onLocal((fs) => fs.makeDirectory(join(folder, "certs")));
    await writeFiles(folder, { [inFolder.name]: inFolder.pem, [inCerts.name]: inCerts.pem });
  }, { args: [], env: {} });
  expect(profiles).toHaveLength(6);
  for (const { name } of profiles) await expectEach(name, "HTTP 200 OK\nsecure ok");
  for (const { name, url } of others) await expectEach(name, failedOn4(name, url, `unable to verify the first certificate${ADVICE}`));
});

Given("a `ca_file` that names a file outside `~\\/.config\\/ssh-secrets-mcp\\/`, links resolved", (world: BadProfilesWorld) => {
  world.badProfiles = [
    badCaFile("/nonexistent/ca.pem", outside("/nonexistent/ca.pem")),
    badCaFile("/etc/hosts", outside("/etc/hosts")),
    badCaFile("../outside.pem", outside("<parent>/outside.pem")),
    badCaFile("certs/../../outside.pem", outside("<parent>/outside.pem")),
    badCaFile("../config-of-another/ca.pem", outside("<parent>/config-of-another/ca.pem")),
    badCaFile("~/ca.pem", outside("<home>/ca.pem")),
    badCaFile("link.pem", outside("<folder>/link.pem")),
    badCaFile("linked-folder/outside.pem", outside("<folder>/linked-folder/outside.pem")),
  ];
});

const forExample = (profile: BadProfile): BadProfile => ({ ...profile, name: EXAMPLE_PROFILE });

Given(/^`ca_file` starts with `~` in any other form \(`(~other\/ca\.pem)`, a quoted `("~")`\)$/, (world: BadProfilesWorld, other: string, quoted: string) => {
  const otherForm = (value: string) => `'${value}' starts with ~ but not ~/; ${THREE_FORMS}`;
  world.badProfiles = [forExample(badCaFile(other, otherForm(other))), badCaFile(quoted, otherForm("~")), badCaFile("~other", otherForm("~other"))];
});

Then("the profile is bad, and the error names the three forms", expectBadProfiles);

Then("for `~other\\/ca.pem` in the API profile `example-host-2-app` the error is:", expectExampleProfileError);

Given(/^`ca_file` has no value \(`ca_file:`, or an unquoted `ca_file: ~`, which YAML reads as no value\)$/, (world: BadProfilesWorld) => {
  world.badProfiles = ["", "~"].flatMap((value) => [badCaFile(value, EMPTY_CA_FILE), badField("ca_file", value, EMPTY_CA_FILE)]);
});

Then("the profile is bad, also on an `http` base URL", expectBadProfiles);

Then("the error says it is empty and names the three forms", (world: BadProfilesWorld) => {
  expect(world.refused).toHaveLength(8);
  for (const { name, result } of world.refused) {
    expect(textOf(result), name).toContain(": is empty ");
    expect(textOf(result), name).toMatch(/ an absolute path, a path starting with ~\/, or a path relative to \/\S+\. Fix the file and restart the MCP server\.$/);
  }
});

Then("for the API profile `example-host-2-app` the error is:", async (world: BadProfilesWorld, error: DocString) => {
  world.badProfiles = [forExample(badCaFile("", EMPTY_CA_FILE))];
  await expectBadProfiles(world);
  expectExampleProfileError(world, error);
});

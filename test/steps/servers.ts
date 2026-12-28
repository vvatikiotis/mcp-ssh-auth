/**
 * The servers that the scenarios of one feature file share. Each starts at its first use, because every feature file
 * loads every step file, and stops after the last scenario of the file.
 */
import { afterAll, type TestContext } from "vitest";
import { startTestApi } from "../api-server.ts";
import { type DockerSshd, dockerImageAvailable, PWUSER_PASSWORD, startDockerSshd } from "../docker-sshd.ts";
import { startHttpsApi, startTestCa } from "../https-api.ts";
import { startPassStore } from "../pass-store.ts";
import { startSshd } from "../sshd.ts";

/** What every step gets first. QuickPickle's own type for it does not resolve under this repo's `nodenext`. */
export interface ScenarioWorld {
  readonly context: TestContext;
  /** What QuickPickle knows of the scenario; its tags start with `@`. */
  readonly info: { readonly tags: ReadonlyArray<string> };
}

interface Server {
  readonly stop: () => Promise<void>;
}

const started: Promise<Server>[] = [];

afterAll(async () => {
  const servers = (await Promise.allSettled(started)).filter((start) => start.status === "fulfilled").map((start) => start.value);
  const stops = await Promise.allSettled(servers.map((server) => server.stop()));
  const errors = stops.filter((stop) => stop.status === "rejected").map((stop): unknown => stop.reason);
  if (errors.length > 0) throw new AggregateError(errors, "a server of the steps did not stop");
});

const shared = <S extends Server>(start: () => Promise<S>): (() => Promise<S>) => {
  let server: Promise<S> | undefined;
  return () => {
    if (server === undefined) {
      server = start();
      started.push(server);
    }
    return server;
  };
};

/** The local test sshd: a key-only Host, whose loopback is this machine's. */
export const localSshd = shared(() => startSshd());

/** The HTTP server that plays the API and the token endpoint. A step sets `respond` before it makes a call. */
export const testApi = shared(() => startTestApi());

/** An HTTPS API whose certificate a throwaway CA signed; `ca` is the CA's certificate, in PEM. */
export const httpsApi = shared(async () => {
  const ca = await startTestCa();
  try {
    const api = await startHttpsApi(await ca.serverCertificate("localhost", ["-days", "2"]));
    return { ...api, ca: ca.pem, stop: () => Promise.all([api.stop(), ca.remove()]).then(() => undefined) };
  } catch (error) {
    await ca.remove();
    throw error;
  }
});

/** The real `pass` with a throwaway store and gpg key. */
export const realPassStore = shared(startPassStore);

const ADD_EXAMPLE_USER = `useradd -m -s /bin/bash -G sudo example-user && echo 'example-user:${PWUSER_PASSWORD}' | chpasswd`;

const sharedDockerSshd = shared(async () => {
  const sshd = await startDockerSshd();
  try {
    sshd.exec(ADD_EXAMPLE_USER);
  } catch (error) {
    await sshd.stop();
    throw error;
  }
  return sshd;
});

/** The Docker sshd, a Linux Host with sudo, where `example-user` logs in as `pwuser` does, with the same password. Without its image, the scenario is skipped. */
export const dockerSshd = async (world: ScenarioWorld): Promise<DockerSshd> => {
  world.context.skip(!dockerImageAvailable(), "the Docker image is not built: pnpm test:image");
  return sharedDockerSshd();
};

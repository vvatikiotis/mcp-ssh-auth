/**
 * The servers that the scenarios of one feature file share. Each starts at its first use, because every feature file
 * loads every step file, and stops after the last scenario of the file.
 */
import { afterAll, type TestContext } from "vitest";
import { startTestApi } from "../api-server.ts";
import { type DockerSshd, dockerImageAvailable, startDockerSshd } from "../docker-sshd.ts";
import { startSshd } from "../sshd.ts";

/** What every step gets first. QuickPickle's own type for it does not resolve under this repo's `nodenext`. */
export interface ScenarioWorld {
  readonly context: TestContext;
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

const sharedDockerSshd = shared(startDockerSshd);

/** The Docker sshd, a Linux Host with sudo. Without its image, the scenario is skipped. */
export const dockerSshd = async (world: ScenarioWorld): Promise<DockerSshd> => {
  world.context.skip(!dockerImageAvailable(), "the Docker image is not built: pnpm test:image");
  return sharedDockerSshd();
};

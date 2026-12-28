/** A throwaway CA that openssl makes in a temporary folder, and HTTPS APIs on the loopback with certificates from it. */
import { execFileSync } from "node:child_process";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { Server } from "node:net";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { onLocal } from "./fixture.ts";

interface ServerCertificate {
  readonly key: string;
  readonly cert: string;
}

export interface TestCa {
  /** The CA's certificate, in PEM. */
  readonly pem: string;
  /** Make a key and a certificate for `localhost` signed by the CA, valid for `dates` (openssl x509 options). */
  readonly serverCertificate: (name: string, dates: ReadonlyArray<string>) => Promise<ServerCertificate>;
  readonly remove: () => Promise<void>;
}

export const startTestCa = async (): Promise<TestCa> => {
  const dir = await onLocal((fs) => fs.makeTempDirectory({ prefix: "sst-ca-" }));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
  const read = (name: string) => onLocal((fs) => fs.readFileString(join(dir, name)));
  const newKey = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  const signingOnly = ["-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"];
  const remove = () => onLocal((fs) => fs.remove(dir, { recursive: true, force: true }));
  try {
    openssl("req", "-x509", ...newKey, "-keyout", "ca.key", "-subj", "/CN=Test CA", "-days", "2", ...signingOnly, "-out", "ca.pem");
  } catch (error) {
    await remove();
    throw error;
  }
  return {
    pem: await read("ca.pem"),
    serverCertificate: async (name, dates) => {
      openssl("req", ...newKey, "-keyout", `${name}.key`, "-subj", "/CN=localhost", "-out", `${name}.csr`);
      await onLocal((fs) => fs.writeFileString(join(dir, "server.ext"), "subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n"));
      const signedByCa = ["-CA", "ca.pem", "-CAkey", "ca.key", "-set_serial", "2", "-extfile", "server.ext"];
      openssl("x509", "-req", "-in", `${name}.csr`, ...signedByCa, ...dates, "-out", `${name}.pem`);
      return { key: await read(`${name}.key`), cert: await read(`${name}.pem`) };
    },
    remove,
  };
};

interface SeenHttpsRequest {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  /** The TLS SNI value the client sent; false or null for none. */
  readonly servername: string | false | null;
}

/** An HTTPS API that records each request and answers `secure ok`. It drops the connection of one to `/drop`. */
export interface HttpsApi {
  readonly port: number;
  readonly seen: SeenHttpsRequest[];
  readonly stop: () => Promise<void>;
}

/** Listen on a free port of the loopback, and return the port. */
export const listenOnLoopback = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server has no port");
  return address.port;
};

export const startHttpsApi = async (certificate: ServerCertificate): Promise<HttpsApi> => {
  const seen: SeenHttpsRequest[] = [];
  const server = createServer({ ...certificate }, (req, res) => {
    const servername = req.socket instanceof TLSSocket ? req.socket.servername : null;
    seen.push({ url: req.url ?? "", headers: req.headers, servername });
    if (req.url === "/drop") req.socket.destroy();
    else res.end("secure ok");
  });
  return {
    port: await listenOnLoopback(server),
    seen,
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

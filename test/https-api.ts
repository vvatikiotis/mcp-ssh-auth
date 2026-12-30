/** A throwaway CA that openssl makes in a temporary folder, and HTTPS APIs on the loopback with certificates from it. */
import { execFileSync } from "node:child_process";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { Server } from "node:net";
import { basename, join } from "node:path";
import { TLSSocket } from "node:tls";
import { onLocal } from "./fixture.ts";

/** What an HTTPS API shows. */
export interface ServerCertificate {
  readonly key: string;
  /** In PEM: the API's own certificate, then any other that it sends. */
  readonly cert: string;
}

/** What the certificate of an HTTPS API says. */
export interface CertificateRequest {
  /** Its `subjectAltName`, such as `DNS:localhost`. */
  readonly names: string;
  /** How long it is valid: openssl x509 options. */
  readonly dates: ReadonlyArray<string>;
  /** Its `extendedKeyUsage`. */
  readonly usage: "serverAuth" | "clientAuth";
}

/** A good certificate for `localhost`. */
export const FOR_LOCALHOST: CertificateRequest = { names: "DNS:localhost", dates: ["-days", "2"], usage: "serverAuth" };

/** The dates of a certificate that expired in 2020. */
export const EXPIRED: ReadonlyArray<string> = ["-not_before", "20200101000000Z", "-not_after", "20200102000000Z"];

export interface CertificateAuthority {
  /** The CA's certificate, in PEM. */
  readonly pem: string;
  /** Make a key and a certificate that the CA signed. */
  readonly serverCertificate: (request: CertificateRequest) => Promise<ServerCertificate>;
}

export interface TestCa extends CertificateAuthority {
  /** Make a CA whose certificate this one signed. */
  readonly intermediate: () => Promise<CertificateAuthority>;
  /** Make a key and a certificate for `localhost` that signed itself. */
  readonly selfSigned: () => Promise<ServerCertificate>;
  readonly remove: () => Promise<void>;
}

export const startTestCa = async (): Promise<TestCa> => {
  const dir = await onLocal((fs) => fs.makeTempDirectory({ prefix: "sst-ca-" }));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
  const read = (name: string) => onLocal((fs) => fs.readFileString(join(dir, name)));
  const newKey = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  const signingOnly = ["basicConstraints=critical,CA:TRUE", "keyUsage=critical,keyCertSign,cRLSign"];
  const selfSign = (name: string, subject: string, extensions: ReadonlyArray<string>) =>
    openssl("req", "-x509", ...newKey, "-keyout", `${name}.key`, "-subj", subject, "-days", "2", ...extensions.flatMap((one) => ["-addext", one]), "-out", `${name}.pem`);
  let made = 0;
  const signedBy = async (issuer: string, subject: string, dates: ReadonlyArray<string>, extensions: ReadonlyArray<string>) => {
    const name = `certificate-${++made}`;
    openssl("req", ...newKey, "-keyout", `${name}.key`, "-subj", subject, "-out", `${name}.csr`);
    await onLocal((fs) => fs.writeFileString(join(dir, `${name}.ext`), `${extensions.join("\n")}\n`));
    const signing = ["-CA", `${issuer}.pem`, "-CAkey", `${issuer}.key`, "-set_serial", String(made + 1), "-extfile", `${name}.ext`];
    openssl("x509", "-req", "-in", `${name}.csr`, ...signing, ...dates, "-out", `${name}.pem`);
    return name;
  };
  const certificateOf = async (name: string): Promise<ServerCertificate> => ({ key: await read(`${name}.key`), cert: await read(`${name}.pem`) });
  const authority = async (name: string): Promise<CertificateAuthority> => ({
    pem: await read(`${name}.pem`),
    serverCertificate: async ({ names, dates, usage }) =>
      certificateOf(await signedBy(name, "/CN=Test API", dates, [`subjectAltName=${names}`, `extendedKeyUsage=${usage}`])),
  });
  const remove = () => onLocal((fs) => fs.remove(dir, { recursive: true, force: true }));
  try {
    selfSign("ca", `/CN=Test CA ${basename(dir)}`, signingOnly);
  } catch (error) {
    await remove();
    throw error;
  }
  return {
    ...(await authority("ca")),
    intermediate: async () => authority(await signedBy("ca", `/CN=Test Intermediate CA ${basename(dir)}`, ["-days", "2"], signingOnly)),
    selfSigned: () => {
      selfSign("self", "/CN=Test API", ["subjectAltName=DNS:localhost"]);
      return certificateOf("self");
    },
    remove,
  };
};

interface SeenHttpsRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  /** The TLS SNI value the client sent; false or null for none. */
  readonly servername: string | false | null;
}

/** An HTTPS API that records each request and answers `secure ok`. It drops the connection of one to `/drop`. */
export interface HttpsApi {
  readonly port: number;
  readonly seen: SeenHttpsRequest[];
  /** From now on, show this certificate. */
  readonly show: (certificate: ServerCertificate) => void;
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
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, servername });
    if (req.url === "/drop") req.socket.destroy();
    else res.end("secure ok");
  });
  return {
    port: await listenOnLoopback(server),
    seen,
    show: (other) => server.setSecureContext({ ...other }),
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

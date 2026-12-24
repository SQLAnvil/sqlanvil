import { execFileSync } from "child_process";
import { X509Certificate } from "crypto";
import * as fs from "fs";
import { sleep } from "./helpers";
import * as net from "net";
import * as path from "path";
import * as tls from "tls";

export const STARTUP_MESSAGE_CODE = 196608;
export const SSL_REQUEST_CODE = 80877103;

/** Bytes 5 to 8 of a first message, big-endian. */
export function messageCode(message: Buffer): number {
  return message.readInt32BE(4);
}

/** A TCP server on 127.0.0.1, on a port the system chooses, that counts its connections. */
export class TcpStub {
  public static async start(
    onConnection: (socket: net.Socket, stub: TcpStub) => void,
  ): Promise<TcpStub> {
    const stub = new TcpStub(onConnection);
    await new Promise<void>((resolve, reject) => {
      stub.server.once("error", reject);
      stub.server.listen(0, "127.0.0.1", () => resolve());
    });
    stub.port = (stub.server.address() as net.AddressInfo).port;
    return stub;
  }

  public connections = 0;
  public port: number;
  /** The first message of each connection, in the order they arrived. */
  public firstMessages: Buffer[] = [];
  /** Everything that arrived after the first message, outside TLS. */
  public laterPlain: Buffer[] = [];
  /** Everything that arrived over TLS. */
  public overTls: Buffer[] = [];

  private readonly server: net.Server;
  private readonly open = new Set<net.Socket>();

  private constructor(onConnection: (socket: net.Socket, stub: TcpStub) => void) {
    this.server = net.createServer((socket) => {
      this.connections++;
      this.track(socket);
      onConnection(socket, this);
    });
  }

  public track(socket: net.Socket) {
    this.open.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => this.open.delete(socket));
  }

  public untrack(socket: net.Socket) {
    this.open.delete(socket);
  }

  /** Waits until every connection has closed, or the time is up. */
  public async settled(millis = 3000): Promise<void> {
    const end = Date.now() + millis;
    while (this.open.size > 0 && Date.now() < end) {
      await sleep(20);
    }
  }

  public async stop(): Promise<void> {
    for (const socket of [...this.open]) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** Collects one whole length-prefixed first message, then hands it over once. */
export function onFirstMessage(
  socket: net.Socket,
  stub: TcpStub,
  callback: (message: Buffer) => void,
) {
  let received = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    received = Buffer.concat([received, chunk]);
    if (received.length >= 8 && received.length >= received.readInt32BE(0)) {
      socket.removeListener("data", onData);
      stub.firstMessages.push(received);
      callback(received);
    }
  };
  socket.on("data", onData);
}

function int32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value, 0);
  return buffer;
}

export function errorResponse(severity: string, code: string, message: string): Buffer {
  const body = Buffer.from(`S${severity}\0C${code}\0M${message}\0\0`, "utf8");
  return Buffer.concat([Buffer.from("E"), int32(body.length + 4), body]);
}

export function authenticationCleartextPassword(): Buffer {
  return Buffer.concat([Buffer.from("R"), int32(8), int32(3)]);
}

/** Counts connections and closes each one. */
export function closingStub(): Promise<TcpStub> {
  return TcpStub.start((socket) => socket.end());
}

/** Reads the StartupMessage, refuses the login and closes. */
export function refusingStub(): Promise<TcpStub> {
  return TcpStub.start((socket, stub) =>
    onFirstMessage(socket, stub, () =>
      socket.end(
        errorResponse("FATAL", "28P01", 'password authentication failed for user "u"'),
      ),
    ),
  );
}

/** Records the first message and closes. */
export function recordingStub(): Promise<TcpStub> {
  return TcpStub.start((socket, stub) => onFirstMessage(socket, stub, () => socket.end()));
}

/** Answers the first message with the byte "N" and records everything that follows. */
export function noTlsStub(): Promise<TcpStub> {
  return TcpStub.start((socket, stub) =>
    onFirstMessage(socket, stub, () => {
      socket.on("data", (chunk: Buffer) => stub.laterPlain.push(chunk));
      socket.write("N");
    }),
  );
}

/** Answers the first message with "S", does a TLS handshake, records what arrives and closes. */
export function tlsStub(pair: ICertificate): Promise<TcpStub> {
  return TcpStub.start((socket, stub) =>
    onFirstMessage(socket, stub, (message) => {
      if (messageCode(message) !== SSL_REQUEST_CODE) {
        socket.end();
        return;
      }
      socket.pause();
      socket.write("S");
      const secure = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: tls.createSecureContext({ key: pair.key, cert: pair.cert }),
      });
      stub.track(secure);
      secure.on("close", () => {
        stub.untrack(socket);
        socket.destroy();
      });
      secure.on("data", (chunk: Buffer) => {
        stub.overTls.push(chunk);
        secure.end();
      });
    }),
  );
}

export interface ICertificate {
  key: string;
  cert: string;
}

/**
 * Writes the request config of one certificate. The subject is in the config, since some openssl
 * builds ignore -subj with "prompt = no", and a certificate with its authority's subject counts as
 * self-signed.
 */
function requestConfig(dir: string, name: string): string {
  const config = path.join(dir, `${name}.cnf`);
  fs.writeFileSync(
    config,
    `[req]
distinguished_name = dn
prompt = no
[dn]
CN = sqlanvil prd ${name}
[authority]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
`,
  );
  return config;
}

const VALID_DAYS = "4000";

function openssl(args: string[]) {
  execFileSync("openssl", args, { stdio: "pipe" });
}

/** Makes a self-signed certificate, or an authority when `extensions` is "authority". */
function selfSigned(dir: string, name: string, extensions?: string): ICertificate {
  const key = path.join(dir, `${name}.key`);
  const cert = path.join(dir, `${name}.crt`);
  openssl([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-sha256",
    "-nodes",
    "-days",
    VALID_DAYS,
    "-config",
    requestConfig(dir, name),
    ...(extensions ? ["-extensions", extensions] : []),
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  return { key: fs.readFileSync(key, "utf8"), cert: fs.readFileSync(cert, "utf8") };
}

export function selfSignedCertificate(dir: string): ICertificate {
  return selfSigned(dir, "self");
}

/** Makes a private authority in `dir` and returns the path of its certificate, the file F. */
export function makeAuthority(dir: string): string {
  selfSigned(dir, "authority", "authority");
  return path.join(dir, "authority.crt");
}

/** Signs a certificate with the authority of `dir`, for one subjectAltName only. */
export function signedCertificate(dir: string, name: string, altName: string): ICertificate {
  const key = path.join(dir, `${name}.key`);
  const request = path.join(dir, `${name}.csr`);
  const cert = path.join(dir, `${name}.crt`);
  const extensions = path.join(dir, `${name}.ext`);
  fs.writeFileSync(extensions, `basicConstraints = CA:FALSE\nsubjectAltName = ${altName}\n`);
  openssl([
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-sha256",
    "-nodes",
    "-config",
    requestConfig(dir, name),
    "-keyout",
    key,
    "-out",
    request,
  ]);
  openssl([
    "x509",
    "-req",
    "-sha256",
    "-in",
    request,
    "-CA",
    path.join(dir, "authority.crt"),
    "-CAkey",
    path.join(dir, "authority.key"),
    "-set_serial",
    `${Date.now()}`,
    "-days",
    VALID_DAYS,
    "-extfile",
    extensions,
    "-out",
    cert,
  ]);
  const made = { key: fs.readFileSync(key, "utf8"), cert: fs.readFileSync(cert, "utf8") };
  checkIssued(made.cert, fs.readFileSync(path.join(dir, "authority.crt"), "utf8"));
  return made;
}

/** Fails the set-up when openssl made something else than a certificate the authority signed. */
function checkIssued(certText: string, authorityText: string) {
  const leaf = new X509Certificate(certText);
  const authority = new X509Certificate(authorityText);
  const facts =
    `subject ${leaf.subject}, issuer ${leaf.issuer}, names ${leaf.subjectAltName}, ` +
    `authority ${authority.subject}, authority is a CA: ${authority.ca}`;
  process.stdout.write(`test certificate: ${facts}\n`);
  if (
    leaf.subject === leaf.issuer ||
    !authority.ca ||
    !leaf.checkIssued(authority) ||
    !leaf.verify(authority.publicKey)
  ) {
    throw new Error(`the authority did not sign the test certificate: ${facts}`);
  }
}

import { expect } from "chai";
import { execFile } from "child_process";
import {
  captureStderr,
  makeTempDir,
  rejection,
  removeDir,
  sleep,
  withEnv,
} from "./helpers";
import { knownFailing, SymptomSeen } from "./known_failing";
import * as net from "net";
import * as path from "path";
import {
  authenticationCleartextPassword,
  closingStub,
  ICertificate,
  makeAuthority,
  messageCode,
  noTlsStub,
  onFirstMessage,
  recordingStub,
  refusingStub,
  selfSignedCertificate,
  signedCertificate,
  SSL_REQUEST_CODE,
  STARTUP_MESSAGE_CODE,
  TcpStub,
  tlsStub,
} from "./stubs";

import { PostgresDbAdapter } from "sa/cli/api/dbadapters/postgres";
import { SupabaseDbAdapter } from "sa/cli/api/dbadapters/supabase";
import { convertFieldType } from "sa/cli/api/utils/postgres";
import { sqlanvil } from "sa/protos/ts";
import { getProcessResult, nodePath, suite, test } from "sa/testing";

const ADAPTERS: { [name: string]: any } = { PostgresDbAdapter, SupabaseDbAdapter };
const ADAPTER_NAMES = ["PostgresDbAdapter", "SupabaseDbAdapter"];
const MESSAGE_START: { [name: string]: string } = {
  PostgresDbAdapter: "Could not connect to Postgres at ",
  SupabaseDbAdapter: "Could not connect to Supabase Postgres at ",
};

/** Calls create and closes the adapter if it resolves after all, so nothing stays open. */
async function create(adapterName: string, credentials: any): Promise<void> {
  const adapter = await ADAPTERS[adapterName].create(credentials);
  await adapter.close();
}

function stubCredentials(port: number, more: any = {}): any {
  return { host: "127.0.0.1", port, database: "d", user: "u", password: "pw", ...more };
}

function withSslMode(credentials: any, sslMode: string): any {
  return sslMode === "absent" ? credentials : { ...credentials, sslMode };
}

async function withStub(
  start: () => Promise<TcpStub>,
  fn: (stub: TcpStub) => Promise<void>,
): Promise<void> {
  const stub = await start();
  try {
    await fn(stub);
  } finally {
    await stub.stop();
  }
}

/** Runs create in a child Node process and returns how it ended. */
async function createInChild(
  adapter: string,
  credentials: any,
  extraCaCerts: string | undefined,
): Promise<{ ended: string; message?: string }> {
  const env = { ...process.env };
  delete env.NODE_EXTRA_CA_CERTS;
  if (extraCaCerts !== undefined) {
    env.NODE_EXTRA_CA_CERTS = extraCaCerts;
  }
  const result = await getProcessResult(
    execFile(
      nodePath,
      [
        "--require",
        path.resolve("testing/resolver-patch.js"),
        path.resolve(__dirname, "connect_child.js"),
        JSON.stringify({ adapter, credentials }),
      ],
      { env },
    ),
  );
  const lines = `${result.stdout}`.split("\n").filter((line) => line.startsWith("{"));
  if (lines.length !== 1) {
    throw new Error(`the child reported nothing: ${result.stdout}\n${result.stderr}`);
  }
  return JSON.parse(lines[0]);
}

suite("postgres connection", ({ before, after }) => {
  let certificates: string;
  let selfSigned: ICertificate;
  let authorityFile: string;
  let otherHost: ICertificate;
  let loopback: ICertificate;

  before("make the certificates", { timeout: 60000 }, () => {
    certificates = makeTempDir("sa-prd-postgres-certs-");
    selfSigned = selfSignedCertificate(certificates);
    authorityFile = makeAuthority(certificates);
    otherHost = signedCertificate(certificates, "other", "DNS:other.example");
    loopback = signedCertificate(certificates, "loopback", "IP:127.0.0.1");
  });

  after("remove the certificates", () => {
    if (certificates) {
      removeDir(certificates);
    }
  });

  /**
   * Runs create, which has to reject, and checks that the password is neither in the error's message
   * nor in what the call wrote to stderr (testing.md, Leaks). A leak names the field, not its value.
   */
  const rejectionWithoutLeak = async (
    adapterName: string,
    credentials: any,
    password: string,
  ): Promise<Error> => {
    let error: Error;
    const stderr = await captureStderr(async () => {
      error = await rejection(create(adapterName, credentials), adapterName);
    });
    const sinks: { [name: string]: string } = { "the error message": error.message, stderr };
    for (const name of Object.keys(sinks)) {
      if (sinks[name].includes(password)) {
        throw new Error(`leak: ${adapterName}: the field password appears in ${name}`);
      }
    }
    return error;
  };

  const refusedLogin = async (adapterName: string, message: (port: number) => string) =>
    withStub(refusingStub, async (stub) => {
      const error = await rejectionWithoutLeak(
        adapterName,
        stubCredentials(stub.port, { password: "wrong-pw-101", sslMode: "disable" }),
        "wrong-pw-101",
      );
      expect(error.message).equals(message(stub.port));
      // A second attempt, if there were one, would follow the first at once.
      await sleep(500);
      expect(stub.connections).equals(1);
    });

  test("@prd T-101.2 a refused login rejects create after 1 attempt", async () => {
    await refusedLogin(
      "PostgresDbAdapter",
      (port) =>
        `Could not connect to Postgres at 127.0.0.1:${port} as "u": ` +
        'password authentication failed for user "u"',
    );
  });

  test("@prd T-101.3 a refused login rejects create on Supabase after 1 attempt", async () => {
    await refusedLogin(
      "SupabaseDbAdapter",
      (port) =>
        `Could not connect to Supabase Postgres at 127.0.0.1:${port} as "u": ` +
        'password authentication failed for user "u"',
    );
  });

  test("@prd T-101.4 known-failing E-054 the message names port 5432 when the credentials hold none", () =>
    knownFailing("E-054", async () => {
      const messages: { [adapterName: string]: string } = {};
      for (const adapterName of ADAPTER_NAMES) {
        // A leak is no part of the symptom, so it is checked first and fails the case.
        const error = await rejectionWithoutLeak(
          adapterName,
          {
            host: "no-such-host.invalid",
            database: "d",
            user: "u",
            password: "wrong-pw-101",
            sslMode: "disable",
          },
          "wrong-pw-101",
        );
        messages[adapterName] = error.message;
      }
      const withSymptom = ADAPTER_NAMES.filter((adapterName) =>
        messages[adapterName].includes("no-such-host.invalid:undefined"),
      );
      for (const adapterName of ADAPTER_NAMES) {
        if (!withSymptom.includes(adapterName)) {
          const start = `${MESSAGE_START[adapterName]}no-such-host.invalid:5432 as "u": `;
          expect(messages[adapterName].slice(0, start.length)).equals(start);
        }
      }
      if (withSymptom.length > 0) {
        throw new SymptomSeen(withSymptom.map((name) => messages[name]).join("; "));
      }
    }),
  );

  test("@prd T-101.6 known-failing E-060 a missing user or database is named before any connection", () =>
    knownFailing("E-060", () =>
      withStub(closingStub, async (stub) => {
        const env = {
          PGUSER: "envuser",
          PGDATABASE: "envdb",
          PGHOST: "127.0.0.1",
          PGPORT: `${stub.port}`,
        };
        const common = { host: "127.0.0.1", port: stub.port, password: "pw", sslMode: "disable" };
        const noUser: { [adapterName: string]: string } = {};
        const noDatabase: { [adapterName: string]: string } = {};
        for (const adapterName of ADAPTER_NAMES) {
          const userError = await withEnv(env, () =>
            rejection(create(adapterName, { ...common, database: "d" }), `${adapterName}, no user`),
          );
          noUser[adapterName] = userError.message;
          const databaseError = await withEnv(env, () =>
            rejection(create(adapterName, { ...common, user: "u" }), `${adapterName}, no database`),
          );
          noDatabase[adapterName] = databaseError.message;
        }
        const first = noUser.PostgresDbAdapter;
        if (
          first.startsWith("Could not connect to Postgres at 127.0.0.1") &&
          !first.includes("user")
        ) {
          throw new SymptomSeen(first);
        }
        for (const adapterName of ADAPTER_NAMES) {
          expect(noUser[adapterName], adapterName).contains("user");
          expect(noDatabase[adapterName], adapterName).contains("database");
        }
        expect(stub.connections).equals(0);
      }),
    ),
  );

  test("@prd T-101.7 PGPASSWORD is the password when the credentials hold none", async () => {
    for (const adapterName of ADAPTER_NAMES) {
      const passwords: string[] = [];
      const start = () =>
        TcpStub.start((socket: net.Socket, stub: TcpStub) =>
          onFirstMessage(socket, stub, () => {
            let received = Buffer.alloc(0);
            socket.on("data", (chunk: Buffer) => {
              received = Buffer.concat([received, chunk]);
              // 'p', a length that counts itself, and the password ended by a zero byte.
              if (received.length >= 5 && received.length >= 1 + received.readInt32BE(1)) {
                passwords.push(received.toString("utf8", 5, received.readInt32BE(1)));
                socket.end();
              }
            });
            socket.write(authenticationCleartextPassword());
          }),
        );
      await withStub(start, async (stub) => {
        const credentials = stubCredentials(stub.port, { sslMode: "disable" });
        delete credentials.password;
        await withEnv({ PGPASSWORD: "env-pw-101" }, () =>
          rejectionWithoutLeak(adapterName, credentials, "env-pw-101"),
        );
        await stub.settled();
        expect(passwords, adapterName).deep.equals(["env-pw-101"]);
      });
    }
  });

  test(
    "@prd T-101.8 known-failing E-061 a server that never answers rejects create after 30 seconds",
    { timeout: 60000 },
    () =>
      knownFailing("E-061", () =>
        withStub(
          () => TcpStub.start((socket) => socket.resume()),
          async (stub) => {
            const started = Date.now();
            const settled = create(
              "PostgresDbAdapter",
              stubCredentials(stub.port, { sslMode: "disable" }),
            ).then(
              () => ({ rejected: false, message: "" }),
              (e: Error) => ({ rejected: true, message: e.message }),
            );
            let timer: NodeJS.Timeout;
            const outcome = await Promise.race([
              settled,
              new Promise<undefined>((resolve) => {
                timer = setTimeout(() => resolve(undefined), 45000);
              }),
            ]);
            clearTimeout(timer);
            const seconds = (Date.now() - started) / 1000;
            if (!outcome) {
              throw new SymptomSeen("create has not settled after 45 s");
            }
            expect(outcome.rejected, "create rejects").equals(true);
            const start = `Could not connect to Postgres at 127.0.0.1:${stub.port}`;
            expect(outcome.message.slice(0, start.length)).equals(start);
            expect(seconds).gte(25);
            expect(seconds).lte(40);
          },
        ),
      ),
  );

  test("@prd T-101.10 known-failing E-062 port 6543 on Supabase prints a warning on stderr", () =>
    knownFailing("E-062", async () => {
      const stderr = await captureStderr(() =>
        rejection(
          create("SupabaseDbAdapter", {
            host: "no-such-host.invalid",
            port: 6543,
            database: "d",
            user: "u",
            password: "pw",
            sslMode: "disable",
          }),
          "create",
        ),
      );
      if (!stderr.includes("6543")) {
        throw new SymptomSeen("stderr does not hold 6543");
      }
      for (const text of ["6543", "Session pooler", "5432"]) {
        expect(stderr).contains(text);
      }
    }),
  );

  test("@prd T-102.1 disable, in any letter case, connects without TLS", async () => {
    for (const adapterName of ADAPTER_NAMES) {
      for (const sslMode of ["disable", "DISABLE"]) {
        await withStub(recordingStub, async (stub) => {
          const what = `${adapterName}, ${sslMode}`;
          await rejection(create(adapterName, stubCredentials(stub.port, { sslMode })), what);
          expect(stub.firstMessages.length, what).gte(1);
          expect(messageCode(stub.firstMessages[0]), what).equals(STARTUP_MESSAGE_CODE);
        });
      }
    }
  });

  test("@prd T-102.2 absent, allow, prefer and require accept any certificate", async () => {
    for (const adapterName of ADAPTER_NAMES) {
      for (const sslMode of ["absent", "allow", "prefer", "require", "REQUIRE"]) {
        await withStub(
          () => tlsStub(selfSigned),
          async (stub) => {
            const what = `${adapterName}, ${sslMode}`;
            await rejection(
              create(adapterName, withSslMode(stubCredentials(stub.port), sslMode)),
              what,
            );
            await stub.settled();
            expect(stub.firstMessages.length, what).gte(1);
            expect(messageCode(stub.firstMessages[0]), what).equals(SSL_REQUEST_CODE);
            expect(stub.overTls.length, `${what}: messages over TLS`).gte(1);
            expect(messageCode(stub.overTls[0]), what).equals(STARTUP_MESSAGE_CODE);
          },
        );
      }
    }
  });

  test("@prd T-102.3 verify-ca and verify-full refuse an untrusted certificate", async () => {
    for (const adapterName of ADAPTER_NAMES) {
      for (const sslMode of ["verify-ca", "verify-full", "Verify-Full"]) {
        await withStub(
          () => tlsStub(selfSigned),
          async (stub) => {
            const what = `${adapterName}, ${sslMode}`;
            const error = await rejection(
              create(adapterName, stubCredentials(stub.port, { sslMode })),
              what,
            );
            const start = MESSAGE_START[adapterName];
            expect(error.message.slice(0, start.length), what).equals(start);
            await stub.settled();
            expect(stub.firstMessages.length, what).gte(1);
            expect(messageCode(stub.firstMessages[0]), what).equals(SSL_REQUEST_CODE);
            expect(stub.overTls.length, `${what}: messages over TLS`).equals(0);
          },
        );
      }
    }
  });

  test("@prd T-102.4 a server that refuses TLS gets no login data", async () => {
    for (const adapterName of ADAPTER_NAMES) {
      for (const sslMode of ["allow", "prefer", "require"]) {
        await withStub(noTlsStub, async (stub) => {
          const what = `${adapterName}, ${sslMode}`;
          const error = await rejection(
            create(adapterName, stubCredentials(stub.port, { sslMode })),
            what,
          );
          const start = MESSAGE_START[adapterName];
          expect(error.message.slice(0, start.length), what).equals(start);
          await stub.settled(1000);
          expect(stub.laterPlain.length, `${what}: messages after the SSLRequest`).equals(0);
        });
      }
    }
  });

  /** Runs create in a child against a TLS stub and gives how it ended and what came over TLS. */
  const childOverTls = async (
    pair: ICertificate,
    adapterName: string,
    sslMode: string,
    extraCaCerts: string | undefined,
  ) => {
    let ended: string;
    let message: string;
    let overTls: Buffer[];
    await withStub(
      () => tlsStub(pair),
      async (stub) => {
        const report = await createInChild(
          adapterName,
          stubCredentials(stub.port, { sslMode }),
          extraCaCerts,
        );
        await stub.settled();
        ended = report.ended;
        message = `${report.message}`;
        overTls = stub.overTls;
      },
    );
    return { what: `${adapterName}, ${sslMode}`, sslMode, ended, message, overTls };
  };

  test("@prd T-102.5 known-failing E-052 verify-ca accepts another host name, verify-full does not", () =>
    knownFailing("E-052", async () => {
      const reports = [];
      for (const adapterName of ADAPTER_NAMES) {
        for (const sslMode of ["verify-ca", "verify-full"]) {
          reports.push(await childOverTls(otherHost, adapterName, sslMode, authorityFile));
        }
      }
      for (const { sslMode, message, what } of reports) {
        if (
          sslMode === "verify-ca" &&
          message.includes("Hostname/IP does not match certificate's altnames")
        ) {
          throw new SymptomSeen(`${what}: ${message}`);
        }
      }
      for (const { sslMode, ended, message, overTls, what } of reports) {
        expect(ended, what).equals("rejected");
        if (sslMode === "verify-ca") {
          expect(overTls.length, `${what} (${message}): messages over TLS`).gte(1);
          expect(messageCode(overTls[0]), what).equals(STARTUP_MESSAGE_CODE);
        } else {
          expect(overTls.length, `${what}: messages over TLS`).equals(0);
        }
      }
    }),
  );

  test("@prd T-102.6 NODE_EXTRA_CA_CERTS adds a trusted authority", async () => {
    for (const adapterName of ADAPTER_NAMES) {
      for (const sslMode of ["verify-ca", "verify-full"]) {
        const withVariable = await childOverTls(loopback, adapterName, sslMode, authorityFile);
        const what = `${withVariable.what}, with the variable (${withVariable.message})`;
        expect(withVariable.ended, what).equals("rejected");
        expect(withVariable.overTls.length, `${what}: messages over TLS`).gte(1);
        expect(messageCode(withVariable.overTls[0]), what).equals(STARTUP_MESSAGE_CODE);

        const without = await childOverTls(loopback, adapterName, sslMode, undefined);
        expect(without.ended, `${without.what}, without the variable`).equals("rejected");
        expect(
          without.overTls.length,
          `${without.what}, without the variable: messages over TLS`,
        ).equals(0);
      }
    }
  });

  const SSL_MODES = ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"];

  test("@prd T-102.7 known-failing E-059 an unknown sslMode is refused before any connection", () =>
    knownFailing("E-059", () =>
      withStub(closingStub, async (stub) => {
        const messages: { [what: string]: string } = {};
        for (const adapterName of ADAPTER_NAMES) {
          for (const sslMode of ["verify_full", "on"]) {
            const what = `${adapterName}, ${sslMode}`;
            const error = await rejection(
              create(adapterName, stubCredentials(stub.port, { sslMode })),
              what,
            );
            messages[what] = error.message;
          }
        }
        for (const what of Object.keys(messages)) {
          if (
            messages[what].startsWith("Could not connect to Postgres at 127.0.0.1") &&
            !SSL_MODES.every((mode) => messages[what].includes(mode))
          ) {
            throw new SymptomSeen(`${what}: ${messages[what]}`);
          }
        }
        for (const what of Object.keys(messages)) {
          for (const mode of SSL_MODES) {
            expect(messages[what], what).contains(mode);
          }
        }
        expect(stub.connections).equals(0);
      }),
    ),
  );

  test("@prd T-113.6 known-failing E-045 timestamptz maps to TIMESTAMP", () =>
    knownFailing("E-045", () => {
      const { TIMESTAMP } = sqlanvil.Field.Primitive;
      const returned = [
        convertFieldType("timestamptz"),
        convertFieldType("TIMESTAMPTZ"),
        convertFieldType("timestamp with time zone"),
      ];
      if (returned[0] !== TIMESTAMP) {
        throw new SymptomSeen(`convertFieldType("timestamptz") returns ${returned[0]}`);
      }
      expect(returned).deep.equals([TIMESTAMP, TIMESTAMP, TIMESTAMP]);
    }),
  );

  test("@prd T-133.1 known-failing E-046 the Supabase adapter has no verifyServiceRolePermissions", () =>
    knownFailing("E-046", () => {
      const value: string = typeof (SupabaseDbAdapter.prototype as any)
        .verifyServiceRolePermissions;
      if (value === "function") {
        throw new SymptomSeen("the value is function");
      }
      expect(value).equals("undefined");
    }),
  );
});

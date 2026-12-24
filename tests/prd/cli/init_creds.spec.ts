import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";

import { suite, test } from "sa/testing";
import {
  exists,
  expectContains,
  expectInOrder,
  expectNoLeak,
  inCase,
  read,
  runCliInTerminal,
  settingsOnlyProject,
} from "sa/tests/prd/cli/helpers";

const NO_COLOR = { NO_COLOR: "1" };

// T-092.1's prompts. A menu prompt takes one key; a text prompt takes text and Enter.
const LOCATION = "Enter the location of your datasets [1...4]: ";
const REGION = "Enter the location's region name (e.g. 'asia-south1'):";
const ADC_OR_KEY = "Do you wish to use Application Default Credentials or JSON Key [1/2]: ";
const BILLING_PROJECT = "Enter your billing project ID:";
const KEY_FILE = "Enter the path to your Google Cloud private key file:";
const IMPERSONATE = "Enter a service account to impersonate (optional, press Enter to skip):";

suite("cli: init-creds without a connection test", () => {
  test(
    "@prd T-092.1 the questions come in order",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const { exitCode, output } = await runCliInTerminal(
        c,
        ["init-creds", P, "--no-test-connection"],
        [
          { after: LOCATION, type: "1" },
          { after: ADC_OR_KEY, type: "1" },
          { after: BILLING_PROJECT, type: "p1\r" },
          { after: IMPERSONATE, type: "\r" },
        ],
        { env: NO_COLOR },
      );
      expect(exitCode).to.equal(0);
      expectInOrder(output, [LOCATION, ADC_OR_KEY, BILLING_PROJECT, IMPERSONATE]);
    }),
  );

  test(
    "@prd T-092.2 the credentials file holds the answers",
    inCase(async (c) => {
      const written = (P: string) => [
        "Credentials test query was not run.",
        "Credentials file successfully written:",
        `  ${P}/.df-credentials.json`,
        "To change connection settings, edit this file directly.",
      ];

      const P = settingsOnlyProject(c);
      const adc = await runCliInTerminal(
        c,
        ["init-creds", P, "--no-test-connection"],
        [
          { after: LOCATION, type: "1" },
          { after: ADC_OR_KEY, type: "1" },
          { after: BILLING_PROJECT, type: "p1\r" },
          { after: IMPERSONATE, type: "sa@example.com\r" },
        ],
        { env: NO_COLOR, timeoutMillis: 13000 },
      );
      expect(adc.exitCode).to.equal(0);
      expectContains(adc.output, ...written(P));
      expect(read(P, ".df-credentials.json")).to.equal(
        '{\n    "projectId": "p1",\n    "location": "US",\n    "impersonateServiceAccount": "sa@example.com"\n}\n',
      );

      const P2 = settingsOnlyProject(c);
      const K = path.join(c.tempDir(), "key.json");
      const keyText =
        '{"type":"service_account","project_id":"kp1","client_email":"key@example.com","private_key":"pk-092-2-synthetic"}';
      fs.writeFileSync(K, keyText);
      const key = await runCliInTerminal(
        c,
        ["init-creds", P2, "--no-test-connection"],
        [
          { after: LOCATION, type: "4" },
          { after: ADC_OR_KEY, type: "2" },
          { after: KEY_FILE, type: `${K}\r` },
          { after: IMPERSONATE, type: "\r" },
        ],
        { env: NO_COLOR, timeoutMillis: 13000 },
      );
      expectNoLeak(key.output, { private_key: "pk-092-2-synthetic" });
      expect(key.exitCode).to.equal(0);
      expectContains(key.output, ...written(P2));
      const parsed = JSON.parse(read(P2, ".df-credentials.json"));
      expect(Object.keys(parsed)).not.to.include("location");
      expect(parsed).to.deep.equal({ credentials: keyText, projectId: "kp1" });
    }),
  );

  test(
    "@prd T-092.3 an empty region leaves the location unset",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const { exitCode, output } = await runCliInTerminal(
        c,
        ["init-creds", P, "--no-test-connection"],
        [
          { after: LOCATION, type: "3" },
          { after: REGION, type: "\r" },
          { after: ADC_OR_KEY, type: "1" },
          { after: BILLING_PROJECT, type: "p1\r" },
          { after: IMPERSONATE, type: "\r" },
        ],
        { env: NO_COLOR },
      );
      expect(exitCode).to.equal(0);
      expectContains(output, "Note: no region name given; leaving the location unset (auto).");
      expect(JSON.parse(read(P, ".df-credentials.json"))).to.deep.equal({ projectId: "p1" });
    }),
  );

  test(
    "@prd T-092.4 a missing key file fails and writes nothing",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const { exitCode, output } = await runCliInTerminal(
        c,
        ["init-creds", P, "--no-test-connection"],
        [
          { after: LOCATION, type: "1" },
          { after: ADC_OR_KEY, type: "2" },
          { after: KEY_FILE, type: `${P}/missing-key.json\r` },
        ],
      );
      expect(exitCode).to.equal(1);
      expectContains(
        output,
        `Google Cloud private key file "${P}/missing-key.json" does not exist!`,
      );
      expect(exists(P, ".df-credentials.json")).to.equal(false);
    }),
  );
});

/** What a known-failing case throws when it sees its own symptom, the only expected failure. */
export class SymptomSeen extends Error {}

/**
 * A strict expected failure (testing.md, Layout): passes only when the body throws SymptomSeen, and
 * fails when the body passes or fails in any other way.
 */
export async function knownFailing(entry: string, body: () => void | Promise<void>): Promise<void> {
  try {
    await body();
  } catch (e) {
    if (e instanceof SymptomSeen) {
      process.stdout.write(`known-failing ${entry}: ${e.message}\n`);
      return;
    }
    throw new Error(`not the known failure ${entry}: ${(e as Error).message}`);
  }
  throw new Error(`unexpected pass: ${entry} was expected to make this case fail`);
}

/**
 * Awaits a call whose symptom is a rejection that holds the given text. Any other rejection goes on
 * as it is.
 */
export async function unlessRejectedWith<T>(text: string, call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (e) {
    if ((e as Error).message.includes(text)) {
      throw new SymptomSeen((e as Error).message);
    }
    throw e;
  }
}

// Strict expected failure for a known-failing case (docs/prd/sqlanvil/testing.md, Harness, Layout).
// The case's body calls `failIfSeen` with its `symptom:` before its other assertions. The test
// passes only when that symptom is seen: a body that passes, or fails in any other way, fails it.

/** The only failure `knownFailing` accepts. */
export class SymptomSeen extends Error {}

/** Raises the expected failure when the case's symptom was observed. */
export function failIfSeen(seen: boolean, symptom: string): void {
  if (seen) {
    throw new SymptomSeen(symptom);
  }
}

export function knownFailing(entry: string, body: () => Promise<void>): () => Promise<void> {
  return async () => {
    try {
      await body();
    } catch (e) {
      if (e instanceof SymptomSeen) {
        return;
      }
      const message = e instanceof Error ? e.message : String(e);
      throw new Error(`not the known failure ${entry}: ${message}`);
    }
    throw new Error(`unexpected pass: the case marked known-failing ${entry} passed`);
  };
}

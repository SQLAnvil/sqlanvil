// The child process of T-102.5 and T-102.6: calls create once and reports how it ended, as one JSON
// line on stdout. Its argument is {"adapter": <class name>, "credentials": {...}}.
import { PostgresDbAdapter } from "sa/cli/api/dbadapters/postgres";
import { SupabaseDbAdapter } from "sa/cli/api/dbadapters/supabase";

async function main() {
  const request = JSON.parse(process.argv[2]);
  const adapterClass: any =
    request.adapter === "SupabaseDbAdapter" ? SupabaseDbAdapter : PostgresDbAdapter;
  let report: { ended: string; message?: string };
  try {
    const adapter = await adapterClass.create(request.credentials);
    await adapter.close();
    report = { ended: "resolved" };
  } catch (e) {
    report = { ended: "rejected", message: (e as Error).message };
  }
  process.stdout.write(`${JSON.stringify(report)}\n`, () => process.exit(0));
}

void main();

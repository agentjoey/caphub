import { loadConfig } from "../lib/config";
import { createPool } from "../lib/db/pool";
import { findEntities, mergeEntities } from "../lib/entities/merge";

const USAGE = "usage: merge-entities --find <keyword> | --keep <entity> --drop <entity> [--apply]";

export function parseArgs(args: string[]): { find?: string; keep?: string; drop?: string; apply: boolean } {
  const value = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    if (i === -1) return undefined;
    const v = args[i + 1];
    if (!v || v.startsWith("--")) throw new Error(`${flag} needs a value. ${USAGE}`);
    return v;
  };
  return { find: value("--find"), keep: value("--keep"), drop: value("--drop"), apply: args.includes("--apply") };
}

async function main() {
  const { find, keep, drop, apply } = parseArgs(process.argv.slice(2));
  if (!find && !(keep && drop)) throw new Error(USAGE);
  const config = loadConfig(process.env, "script");
  const pool = createPool(config.databaseUrl);
  const log = (o: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...o })}\n`);
  try {
    if (find) {
      for (const entity of await findEntities(pool, find)) log({ ...entity });
      return;
    }
    const result = await mergeEntities(pool, { keep: keep!, drop: drop!, apply });
    log({ mode: apply ? "apply" : "preview (rolled back; pass --apply to commit)", ...result });
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`merge-entities failed: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  });
}

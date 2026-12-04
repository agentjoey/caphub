import { runPublicCardBackfill } from "../lib/entities/backfill-public-card";
import { loadConfig } from "../lib/config";
import { createPool } from "../lib/db/pool";
import { createDeepSeekCall } from "../lib/providers/deepseek";

const USAGE = "usage: backfill-public-cards [--apply] [--limit=<positive integer>]";

export function parseArgs(args: string[]): { apply: boolean; limit: number | undefined } {
  let apply = false;
  let limit: number | undefined;
  for (const arg of args) {
    if (arg === "--apply") {
      apply = true;
    } else if (/^--limit=[1-9][0-9]*$/.test(arg)) {
      limit = Number.parseInt(arg.slice("--limit=".length), 10);
    } else {
      throw new Error(`unrecognised argument: ${arg}\n${USAGE}`);
    }
  }
  return { apply, limit };
}

async function main() {
  const { apply, limit } = parseArgs(process.argv.slice(2));
  const config = loadConfig(process.env, "script");
  if (!config.providers.deepseekApiKey) throw new Error("DEEPSEEK_API_KEY required to backfill public cards");
  const pool = createPool(config.databaseUrl);
  const call = createDeepSeekCall({ apiKey: config.providers.deepseekApiKey });
  const log = (o: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...o })}\n`);
  try {
    const { candidates, done, failed } = await runPublicCardBackfill(pool, call, { apply, limit }, log);
    // Every attempted row failing is a systemic problem (bad key, provider down), not per-row noise.
    if (candidates > 0 && done === 0 && failed > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`backfill-public-cards failed: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  });
}

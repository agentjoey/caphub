import { handleObjectRequest } from "../../../../../lib/objects/serve";
import { getRuntime } from "../../../../../lib/runtime";

/**
 * The Mini App's copy of `/api/objects/*`. Same handler, different gate: lib/auth/guard.ts lets
 * this through on a valid mini session cookie, while `/api/objects/*` stays behind Cloudflare
 * Access only — so the Access bypass for the Mini App (AJ-1723) never covers the desktop proxy.
 */
export async function GET(_request: Request, context: { params: Promise<{ key: string[] }> }) {
  const { key } = await context.params;
  const { pool, objects } = getRuntime();
  return handleObjectRequest(key.join("/"), { pool, objects });
}

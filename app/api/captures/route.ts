import { handleCreateCapture } from "../../../lib/api/captures";
import { listRecentCaptures, requeueStoppedCapture, submitCapture } from "../../../lib/captures/captures";
import { OWNER_MEMBER_ID } from "../../../lib/members/members";
import { createCaptionQuestion } from "../../../lib/members/questions";
import { getRuntime } from "../../../lib/runtime";
import { wakeWorker } from "../../../lib/worker/wake";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export async function POST(request: Request): Promise<Response> {
  const { pool, objects, config } = getRuntime();
  return handleCreateCapture(request, {
    // A new capture queues an analysis run; wake the worker for it (it doesn't poll while idle).
    submit: async (input, note) => {
      let result = await submitCapture({ pool, objects, pipeline: config.pipeline }, { ...input, note });
      // AJ-1853: the same screenshot again after a stop (or while it waits for a choice) is a new try.
      if (result.duplicate) {
        const runId = await requeueStoppedCapture(pool, result.captureId, config.pipeline);
        if (runId) result = { captureId: result.captureId, runId, duplicate: false };
      }
      // AJ-1853: the note may be a question; answered on the card's page once the card exists.
      if (note) {
        try {
          await createCaptionQuestion(pool, { memberId: OWNER_MEMBER_ID, captureId: result.captureId, question: note, chatId: null });
        } catch (error) {
          console.error("captures note question failed", error);
        }
      }
      wakeWorker("capture");
      return result;
    },
    maxUploadBytes: MAX_UPLOAD_BYTES,
    findCapabilityIdByCapture: async (captureId) => {
      const r = await pool.query<{ id: string }>(
        "SELECT id FROM caphub_v2.capabilities WHERE capture_id = $1 AND deleted_at IS NULL", [captureId]);
      return r.rows[0]?.id ?? null;
    }
  });
}

export async function GET(): Promise<Response> {
  const { pool } = getRuntime();
  return Response.json({ items: await listRecentCaptures(pool) });
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

function post(body: string): Promise<Response> {
  return POST(new Request("https://caphub.example/api/mini/report", { method: "POST", body }));
}

afterEach(() => vi.restoreAllMocks());

describe("POST /api/mini/report", () => {
  it.each(["no_bridge", "no_init_data", "request_failed", "network"])("logs the known reason %s and answers 204", async (reason) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await post(JSON.stringify({ reason }));
    expect(res.status).toBe(204);
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "mini_session_client_failure", reason }));
  });

  it("rejects an unknown reason without logging it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await post(JSON.stringify({ reason: "query_id=AAE&user=secret" }));
    expect(res.status).toBe(400);
    expect(log).not.toHaveBeenCalled();
  });

  it("rejects a body that is not JSON", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await post("not json");
    expect(res.status).toBe(400);
    expect(log).not.toHaveBeenCalled();
  });

  it("logs only the reason even when the body carries other fields", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await post(JSON.stringify({ reason: "network", initData: "hash=abc" }));
    expect(log.mock.calls.map((c) => c[0]).join("")).not.toContain("hash=abc");
  });
});

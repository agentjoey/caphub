import { describe, expect, it, vi } from "vitest";
import { createTelegramApi } from "./api";
import { handleCommand, OWNER_COMMANDS, PILOT_COMMANDS, PENDING_SHOW_LIMIT, syncCommands, type CommandDeps } from "./commands";
import { TELEGRAM_MESSAGE_MAX_LEN } from "./format";

const SCENARIO_ROWS = [{ slug: "coding", label_zh: "写代码", label_en: "Coding", keywords: ["code"] }];

function pendingCard(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "cab_1",
    captureId: "cap_1",
    title: "grep 用法",
    type: "skill",
    summary: "how to grep",
    signals: [],
    suggestedVerdict: "keep",
    suggestedReason: "useful",
    confidence: 0.9,
    verdict: "pending",
    verdictBy: null,
    usage: "reference",
    playbook: { steps: [] },
    tags: ["cli"],
    sourceUrl: null,
    serial: null,
    scenarios: ["coding"],
    score: null,
    scoreReason: null,
    sourceFacts: {},
    reviewNote: null,
    reviewRequestedAt: null,
    reviewError: null,
    syncedAt: null,
    deletedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    capture: { kind: "text", objectKey: null, thumbKey: null, text: "grep -r", url: null },
    ...overrides
  };
}

function fakePool(opts: {
  members?: Array<{ id: string; telegram_user_id: string | null; display_name: string | null; role: "owner" | "pilot"; status: string; captures_last_7d?: string }>;
  pending?: unknown[];
  pendingTotal?: number;
  typeCounts?: Record<string, number>;
  throwOn?: string;
} = {}) {
  const queries: string[] = [];
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const pool = {
    async query(text: string, values: unknown[] = []) {
      queries.push(text);
      calls.push({ text, values });
      if (opts.throwOn && text.includes(opts.throwOn)) throw new Error("boom");
      if (text.includes("FROM caphub_v2.members m")) {
        return { rows: (opts.members ?? []).map((m) => ({ registered_at: new Date(), consent_at: null, captures_last_7d: "0", ...m })) };
      }
      if (text.includes("FROM caphub_v2.members WHERE")) {
        const key = text.includes("WHERE id = $1") ? "id" : "telegram_user_id";
        return { rows: (opts.members ?? []).filter((m) => m[key] === values[0]).map((m) => ({ registered_at: new Date(), consent_at: null, ...m })) };
      }
      if (text.startsWith("UPDATE caphub_v2.members SET status")) return { rows: [{ id: values[1] }] };
      if (text.includes("FROM caphub_v2.scenarios")) return { rows: SCENARIO_ROWS };
      if (text.includes("cb.verdict = 'pending'") && text.includes("count(*)")) return { rows: [{ total: String(opts.pendingTotal ?? (opts.pending?.length ?? 0)) }] };
      if (text.includes("cb.verdict = 'pending'")) return { rows: opts.pending ?? [] };
      if (text.startsWith("SELECT type, count(*)::text AS n")) {
        const counts = opts.typeCounts ?? { skill: 3 };
        return { rows: Object.entries(counts).map(([type, n]) => ({ type, n: String(n) })) };
      }
      if (text.includes("count(DISTINCT t)")) return { rows: [{ n: "4" }] };
      if (text.startsWith("SELECT count(*)::text AS n FROM caphub_v2.capabilities WHERE verdict = 'pending'")) {
        return { rows: [{ n: String(opts.pendingTotal ?? (opts.pending?.length ?? 0)) }] };
      }
      if (text.startsWith("UPDATE caphub_v2.captures SET telegram_chat_id")) return { rows: [], rowCount: 1 };
      return { rows: [] };
    }
  };
  return { pool: pool as never, queries, calls };
}

function fakeApi() {
  const sent: Array<{ chatId: number | string; text: string; replyMarkup?: unknown; replyToMessageId?: number }> = [];
  return {
    api: {
      sendMessage: async (p: never) => { sent.push(p); return { message_id: sent.length }; },
      setMyCommands: async () => true as const
    },
    sent
  };
}

const config: CommandDeps["config"] = { providers: {} };
const base = { chatId: 1000, messageId: 5 };

describe("handleCommand", () => {
  it("/help replies with a single-screen usage summary covering every input mode", async () => {
    const { pool } = fakePool();
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "help", arg: "" });
    expect(outcome).toEqual({ kind: "help" });
    expect(sent[0]!.text).toContain("发图");
    expect(sent[0]!.text).toContain("发链接");
    expect(sent[0]!.text).toContain("/add");
    expect(sent[0]!.text).toContain("直接打字");
    expect(sent[0]!.text).toContain("按钮");
  });

  it("/help covers the member commands, one line each, without raw angle brackets (HTML parse mode)", async () => {
    const { pool } = fakePool();
    const { api, sent } = fakeApi();
    await handleCommand({ pool, api, config }, { ...base, name: "help", arg: "" });
    const lines = sent[0]!.text.split("\n");
    for (const cmd of ["/members", "/block", "/unblock"]) {
      expect(lines.filter((l) => l.startsWith(`· ${cmd} `))).toHaveLength(1);
    }
    expect(sent[0]!.text).not.toMatch(/[<>]/);
  });

  it("usage replies escape their placeholders for parse_mode HTML, showing the intended text", async () => {
    const unescape = (t: string) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const cases: Array<[string, string]> = [
      ["add", "用法：/add <文字>，或回复一条消息发送 /add 投递"],
      ["find", "用法：/find <关键词>，直接打字也可以搜索"],
      ["block", "用法：/block <成员 id 或 Telegram id>，成员列表见 /members"],
      ["unblock", "用法：/unblock <成员 id 或 Telegram id>，成员列表见 /members"]
    ];
    for (const [name, intended] of cases) {
      const { pool } = fakePool();
      const { api, sent } = fakeApi();
      await handleCommand({ pool, api, config }, { ...base, name, arg: "" });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.text).not.toMatch(/[<>]/);
      expect(unescape(sent[0]!.text)).toBe(intended);
    }
  });

  it("/find with no argument replies with usage instead of searching", async () => {
    const { pool } = fakePool();
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "find", arg: "" });
    expect(outcome).toEqual({ kind: "find-usage" });
    expect(sent[0]!.text).toContain("/find");
  });

  it("/find with an argument delegates to handleSearch", async () => {
    const { pool } = fakePool();
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "find", arg: "grep" });
    expect(outcome.kind).toBe("search");
    expect(sent[0]!.text).toContain("没找到");
  });

  it("/add with no argument tells the user the /add usage (capture path handles the real submit)", async () => {
    const { pool } = fakePool();
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "add", arg: "" });
    expect(outcome).toEqual({ kind: "add-usage" });
    expect(sent[0]!.text).toContain("/add");
  });

  it("/pending renders each pending card as its own message reusing formatResult's pending buttons", async () => {
    const { pool } = fakePool({ pending: [pendingCard()] });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "pending", arg: "" });
    expect(outcome).toEqual({ kind: "pending", shown: 1, total: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("grep 用法");
    expect(sent[0]!.replyMarkup).toMatchObject({
      inline_keyboard: [
        [{ text: "✅ 保留" }, { text: "🗑 丢弃" }],
        [{ text: "♻️ 重跑分析" }, { text: "🔗 去 web" }]
      ]
    });
  });

  it("/pending with none pending replies with a plain message", async () => {
    const { pool } = fakePool({ pending: [] });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "pending", arg: "" });
    expect(outcome).toEqual({ kind: "pending", shown: 0, total: 0 });
    expect(sent[0]!.text).toContain("没有待处理");
  });

  it("/pending with more than the show limit adds a final web-link message", async () => {
    const items = Array.from({ length: PENDING_SHOW_LIMIT }, (_, i) => pendingCard({ id: `cab_${i}` }));
    const { pool } = fakePool({ pending: items, pendingTotal: PENDING_SHOW_LIMIT + 2 });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "pending", arg: "" });
    expect(outcome).toEqual({ kind: "pending", shown: PENDING_SHOW_LIMIT, total: PENDING_SHOW_LIMIT + 2 });
    expect(sent).toHaveLength(PENDING_SHOW_LIMIT + 1);
    expect(sent.at(-1)!.text).toContain("还有更多待处理卡片");
    expect(sent.at(-1)!.text).toContain("https://caphub.agentjoey.ai/review");
  });

  it("/pending records a Telegram receipt (chat/message id) against each card's capture, regardless of the capture's source", async () => {
    const items = [pendingCard({ id: "cab_a", captureId: "cap_a" }), pendingCard({ id: "cab_b", captureId: "cap_b" })];
    const { pool, calls } = fakePool({ pending: items });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "pending", arg: "" });
    expect(outcome).toEqual({ kind: "pending", shown: 2, total: 2 });
    expect(sent).toHaveLength(2);
    const receipts = calls.filter((c) => c.text.startsWith("UPDATE caphub_v2.captures SET telegram_chat_id"));
    expect(receipts).toHaveLength(2);
    expect(receipts[0]!.values).toEqual(["cap_a", "1000", "1"]);
    expect(receipts[1]!.values).toEqual(["cap_b", "1000", "2"]);
  });

  it("/pending still sends every card's message even if recording one card's receipt fails", async () => {
    const items = [pendingCard({ id: "cab_a", captureId: "cap_a" }), pendingCard({ id: "cab_b", captureId: "cap_b" })];
    const { pool } = fakePool({ pending: items, throwOn: "UPDATE caphub_v2.captures SET telegram_chat_id" });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "pending", arg: "" });
    expect(outcome).toEqual({ kind: "pending", shown: 2, total: 2 });
    expect(sent).toHaveLength(2);
  });

  it("/stats reports per-type counts, tag count and pending count", async () => {
    const { pool } = fakePool({ typeCounts: { skill: 3, plugin: 1 }, pendingTotal: 2 });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "stats", arg: "" });
    expect(outcome).toEqual({ kind: "stats" });
    expect(sent[0]!.text).toContain("技能：3");
    expect(sent[0]!.text).toContain("插件：1");
    expect(sent[0]!.text).toContain("标签数：4");
    expect(sent[0]!.text).toContain("待 Review：2");
  });

  it("an unknown command replies with a hint pointing at /help", async () => {
    const { pool } = fakePool();
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "wat", arg: "" });
    expect(outcome).toEqual({ kind: "unknown", name: "wat" });
    expect(sent[0]!.text).toContain("/help");
  });

  it("never throws: a DB failure in /stats is caught and replied to", async () => {
    const { pool } = fakePool({ throwOn: "SELECT type, count" });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "stats", arg: "" });
    expect(outcome.kind).toBe("failed");
    expect(sent[0]!.text).toBe("出了点问题，请稍后重试");
  });

  it("never throws: a DB failure in /pending is caught and replied to", async () => {
    const { pool } = fakePool({ pending: [pendingCard()], throwOn: "FROM caphub_v2.scenarios" });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "pending", arg: "" });
    expect(outcome.kind).toBe("failed");
    expect(sent[0]!.text).toBe("出了点问题，请稍后重试");
  });
});

describe("syncCommands", () => {
  const WEB_APP_BUTTON = { type: "web_app", text: "能力库", web_app: { url: "https://caphub.agentjoey.ai/mini" } };

  function recordingApi(failOn?: string) {
    const calls: Array<[string, unknown]> = [];
    const make = (name: string) => async (params: unknown) => {
      calls.push([name, params]);
      if (name === failOn) throw new Error("down");
      return true as const;
    };
    return { api: { setMyCommands: make("setMyCommands"), setChatMenuButton: make("setChatMenuButton") } as never, calls };
  }

  it("defines the owner and pilot command sets", () => {
    expect(OWNER_COMMANDS.map((c) => c.command)).toEqual(["help", "find", "add", "pending", "stats", "members", "block", "unblock"]);
    expect(OWNER_COMMANDS.slice(0, 5)).toEqual([
      { command: "help", description: "查看使用说明" },
      { command: "find", description: "搜索能力库" },
      { command: "add", description: "投递一段文字" },
      { command: "pending", description: "查看待处理卡片" },
      { command: "stats", description: "查看统计信息" }
    ]);
    expect(OWNER_COMMANDS.slice(5)).toEqual([
      { command: "members", description: "查看试点成员" },
      { command: "block", description: "停用成员" },
      { command: "unblock", description: "恢复成员" }
    ]);
    expect(PILOT_COMMANDS).toEqual([
      { command: "list", description: "我最近的收藏" },
      { command: "search", description: "搜索我的收藏" },
      { command: "help", description: "使用说明" }
    ]);
  });

  it("sets pilot commands by default, owner commands and the Mini App button for the owner chat only", async () => {
    const { api, calls } = recordingApi();
    await syncCommands(api, 42);
    expect(calls).toEqual([
      ["setMyCommands", { commands: PILOT_COMMANDS }],
      ["setMyCommands", { commands: OWNER_COMMANDS, scope: { type: "chat", chat_id: 42 } }],
      ["setChatMenuButton", { menuButton: { type: "commands" } }],
      ["setChatMenuButton", { menuButton: WEB_APP_BUTTON, chatId: 42 }]
    ]);
  });

  it("logs and keeps going when any one call fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const failing of ["setMyCommands", "setChatMenuButton"]) {
      error.mockClear();
      const { api, calls } = recordingApi(failing);
      await expect(syncCommands(api, 42)).resolves.toBeUndefined();
      expect(calls).toHaveLength(4);
      expect(error).toHaveBeenCalledTimes(2);
    }
    error.mockRestore();
  });

  // Assert against the HTTP body that actually reaches the Telegram API, not a fake's captured params.
  it("sends the right HTTP bodies for each chat scope", async () => {
    const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchFn = (async (u: string, i: RequestInit) => {
      sent.push({ method: u.toString().split("/").pop()!, body: JSON.parse(i.body as string) });
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const api = createTelegramApi({ token: "123:tok", fetch: fetchFn });

    await syncCommands(api, 42);

    expect(sent.find((s) => s.method === "setChatMenuButton" && s.body.chat_id === 42)!.body).toEqual({
      chat_id: 42, menu_button: WEB_APP_BUTTON
    });
    expect(sent.find((s) => s.method === "setChatMenuButton" && !("chat_id" in s.body))!.body).toEqual({ menu_button: { type: "commands" } });
    expect(sent.find((s) => s.method === "setMyCommands" && !("scope" in s.body))!.body).toEqual({ commands: PILOT_COMMANDS });
  });
});

describe("member commands", () => {
  const owner = { id: "mem_owner", telegram_user_id: "1000", display_name: "Joey", role: "owner" as const, status: "active" };
  const alice = { id: "mem_x", telegram_user_id: "12345", display_name: "A<b>", role: "pilot" as const, status: "active", captures_last_7d: "7" };
  const statusUpdates = (calls: Array<{ text: string; values: unknown[] }>) =>
    calls.filter((c) => c.text.startsWith("UPDATE caphub_v2.members SET status")).map((c) => c.values);

  it("/members lists id, Telegram id and the 7-day count, escaping names", async () => {
    const { pool } = fakePool({ members: [owner, alice] });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "members", arg: "" });
    expect(outcome).toEqual({ kind: "members", total: 2 });
    const text = sent[0]!.text;
    expect(text).toContain("mem_x");
    expect(text).toContain("12345");
    expect(text).toContain("近 7 天 7 条");
    expect(text).toContain("A&lt;b&gt;");
    expect(text).toContain("mem_owner");
  });

  it("/members splits a long list into several messages under the limit, breaking only between members", async () => {
    const pilots = Array.from({ length: 60 }, (_, i) => ({
      id: `mem_${String(i).padStart(3, "0")}`, telegram_user_id: String(900000 + i),
      display_name: `成员${i} ${"长名字".repeat(15)}`, role: "pilot" as const, status: "active", captures_last_7d: "3"
    }));
    const { pool } = fakePool({ members: [owner, ...pilots] });
    const { api, sent } = fakeApi();
    expect(await handleCommand({ pool, api, config }, { ...base, name: "members", arg: "" })).toEqual({ kind: "members", total: 61 });
    expect(sent.length).toBeGreaterThan(1);
    for (const m of sent) expect(m.text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX_LEN);
    expect(sent[0]!.text.startsWith("试点成员（60）")).toBe(true);
    expect(sent[0]!.replyToMessageId).toBe(5);
    const all = sent.map((m) => m.text).join("\n\n");
    for (const p of [owner, ...pilots]) {
      // each member's two lines stay together in one message
      expect(sent.filter((m) => m.text.includes(`成员 id：${p.id} ·`))).toHaveLength(1);
      expect(all).toContain(`Telegram id：${p.telegram_user_id}`);
    }
  });

  it("/members says so when there are no pilot members", async () => {
    const { pool } = fakePool({ members: [owner] });
    const { api, sent } = fakeApi();
    await handleCommand({ pool, api, config }, { ...base, name: "members", arg: "" });
    expect(sent[0]!.text).toContain("还没有试点成员");
  });

  it("/block <member id> blocks that member", async () => {
    const { pool, calls } = fakePool({ members: [owner, alice] });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "block", arg: "mem_x" });
    expect(outcome).toEqual({ kind: "member-status", status: "blocked", memberId: "mem_x" });
    expect(statusUpdates(calls)).toEqual([["blocked", "mem_x"]]);
    expect(sent[0]!.text).toBe("已停用 A&lt;b&gt;");
  });

  it("/block <telegram id> looks the member up by Telegram id first", async () => {
    const { pool, calls } = fakePool({ members: [owner, alice] });
    const { api } = fakeApi();
    await handleCommand({ pool, api, config }, { ...base, name: "block", arg: "12345" });
    expect(statusUpdates(calls)).toEqual([["blocked", "mem_x"]]);
  });

  it("/block mem_owner refuses and changes nothing", async () => {
    const { pool, calls } = fakePool({ members: [owner, alice] });
    const { api, sent } = fakeApi();
    const outcome = await handleCommand({ pool, api, config }, { ...base, name: "block", arg: "mem_owner" });
    expect(outcome).toEqual({ kind: "member-refused", reason: "owner" });
    expect(sent[0]!.text).toBe("不能停用 owner");
    expect(statusUpdates(calls)).toEqual([]);
  });

  it("/block with an unknown member says so and changes nothing", async () => {
    const { pool, calls } = fakePool({ members: [owner] });
    const { api, sent } = fakeApi();
    await handleCommand({ pool, api, config }, { ...base, name: "block", arg: "999" });
    expect(sent[0]!.text).toBe("没找到这个成员");
    expect(statusUpdates(calls)).toEqual([]);
  });

  it("/unblock restores the member", async () => {
    const { pool, calls } = fakePool({ members: [owner, { ...alice, status: "blocked" }] });
    const { api, sent } = fakeApi();
    await handleCommand({ pool, api, config }, { ...base, name: "unblock", arg: "mem_x" });
    expect(statusUpdates(calls)).toEqual([["active", "mem_x"]]);
    expect(sent[0]!.text).toBe("已恢复 A&lt;b&gt;");
  });

  it("/block and /unblock without an argument reply with usage", async () => {
    const { pool, calls } = fakePool({ members: [owner, alice] });
    const { api, sent } = fakeApi();
    expect(await handleCommand({ pool, api, config }, { ...base, name: "block", arg: " " })).toEqual({ kind: "block-usage" });
    expect(await handleCommand({ pool, api, config }, { ...base, name: "unblock", arg: "" })).toEqual({ kind: "unblock-usage" });
    expect(sent[0]!.text).toContain("/block");
    expect(sent[1]!.text).toContain("/unblock");
    expect(statusUpdates(calls)).toEqual([]);
  });
});

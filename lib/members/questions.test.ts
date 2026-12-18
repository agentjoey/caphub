import { describe, expect, it } from "vitest";
import {
  answerQuestion, claimQuestion, countQuestionsToday, createCaptionQuestion, createReplyQuestion, createWebQuestion, deleteOwnerQuestion,
  findReplyTarget, listCardQuestions,
  questionPrompt, runQuestionTick, type QuestionDeps, type QuestionRow
} from "./questions";

type Call = { text: string; values: unknown[] };

function fakePool(answer: (text: string, values: unknown[]) => unknown[] | undefined = () => undefined) {
  const calls: Call[] = [];
  const pool = {
    query: async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      return { rows: answer(text, values) ?? [], rowCount: 1 };
    }
  };
  return { pool: pool as never, calls };
}

const PROFILE = {
  title: "Widget", type: "tool", summary: "做 X", summary_points: [], source_url: "https://github.com/acme/widget",
  source_facts: { license: "MIT" }, public_card: { hook: "一句话" }
};

function call(values: unknown[]) {
  const prompts: string[] = [];
  let i = 0;
  return {
    prompts,
    call: {
      provider: "deepseek", model: "d",
      invoke: async (input: { prompt: string }) => {
        prompts.push(input.prompt);
        const v = values[Math.min(i++, values.length - 1)];
        if (v instanceof Error) throw v;
        return { value: v, usage: { inputTokens: 10, outputTokens: 5 } };
      }
    }
  };
}

const signal = () => new AbortController().signal;
const REPLY: QuestionRow = { id: "qst_1", memberId: "mem_a", captureId: null, itemId: "itm_1", capabilityId: null, source: "reply", question: "免费吗" };
const CAPTION: QuestionRow = { id: "qst_2", memberId: "mem_a", captureId: "cap_1", itemId: null, capabilityId: null, source: "caption", question: "第三个" };
const WEB: QuestionRow = { id: "qst_3", memberId: "mem_owner", captureId: null, itemId: null, capabilityId: "cab_1", source: "web", question: "怎么装" };
const finishCall = (calls: Call[]) => calls.find((c) => c.text.includes("SET state = $3"));

describe("question rows", () => {
  it("counts today's non-skipped questions on the Shanghai day", async () => {
    const { pool, calls } = fakePool(() => [{ n: "4" }]);
    expect(await countQuestionsToday(pool, "mem_a")).toBe(4);
    expect(calls[0].text).toContain("state <> 'skipped'");
    expect(calls[0].text).toContain("Asia/Shanghai");
    expect(calls[0].values[0]).toBe("mem_a");
  });

  it("a reply question is pending at once, its text capped and NUL-free", async () => {
    const { pool, calls } = fakePool();
    const id = await createReplyQuestion(pool, { memberId: "mem_a", itemId: "itm_1", question: ` ${"问".repeat(1200)}\u0000 `, chatId: 20, askMessageId: 7 });
    expect(id).toMatch(/^qst_/);
    const values = calls[0].values;
    expect(calls[0].text).toContain("'reply', $4, 'pending'");
    expect(Array.from(values[3] as string)).toHaveLength(1000);
    expect(values.slice(4)).toEqual(["20", "7"]);
  });

  it("a caption question waits, replacing an unanswered older caption on the same capture", async () => {
    const { pool, calls } = fakePool();
    await createCaptionQuestion(pool, { memberId: "mem_a", captureId: "cap_1", question: "能用吗", chatId: 20 });
    expect(calls[0].text).toContain("SET state = 'skipped'");
    expect(calls[0].text).toContain("state IN ('waiting','pending')");
    expect(calls[0].values).toEqual(["mem_a", "cap_1"]);
    expect(calls[1].text).toContain("'caption', $4, 'waiting'");
  });
});

describe("findReplyTarget", () => {
  it("a card's own item id, checked live for this member", async () => {
    const live = fakePool((t) => (t.includes("FROM caphub_v2.member_items WHERE id = $2") ? [{ "?column?": 1 }] : []));
    expect(await findReplyTarget(live.pool, "mem_a", 20, { messageId: 5, itemId: "itm_1" })).toEqual({ kind: "item", itemId: "itm_1" });
    expect(live.calls[0].values).toEqual(["mem_a", "itm_1"]);
    const gone = fakePool();
    expect(await findReplyTarget(gone.pool, "mem_a", 20, { messageId: 5, itemId: "itm_1" })).toEqual({ kind: "gone" });
  });

  it("one of our answers points at its question's item", async () => {
    const { pool, calls } = fakePool((t) => {
      if (t.includes("answer_message_id = $3")) return [{ item_id: "itm_7" }];
      if (t.includes("FROM caphub_v2.member_items WHERE id = $2")) return [{}];
      return [];
    });
    expect(await findReplyTarget(pool, "mem_a", 20, { messageId: 5, itemId: null })).toEqual({ kind: "item", itemId: "itm_7" });
    expect(calls[0].values).toEqual(["mem_a", "20", "5"]);
  });

  it("a capture receipt resolves to the member's live item for its entity; an unknown message is none", async () => {
    const receipt = fakePool((t) => {
      if (t.includes("telegram_message_id = $3")) return [{ id: "cap_1" }];
      if (t.includes("FROM caphub_v2.verification_events")) return [{ entity_id: "ent_1" }];
      if (t.includes("entity_id = $2 AND deleted_at IS NULL")) return [{ id: "itm_9" }];
      return [];
    });
    expect(await findReplyTarget(receipt.pool, "mem_a", 20, { messageId: 5, itemId: null })).toEqual({ kind: "item", itemId: "itm_9" });
    const unknown = fakePool();
    expect(await findReplyTarget(unknown.pool, "mem_a", 20, { messageId: 5, itemId: null })).toEqual({ kind: "none" });
    // A receipt that never became a card (choice, stopped, failed) is an ordinary message, not a deleted card.
    const noCard = fakePool((t) => (t.includes("telegram_message_id = $3") ? [{ id: "cap_1" }] : []));
    expect(await findReplyTarget(noCard.pool, "mem_a", 20, { messageId: 5, itemId: null })).toEqual({ kind: "none" });
  });
});

describe("claimQuestion", () => {
  it("first drops stale waiting captions, then claims pending, reclaimable running, or waiting with a done run", async () => {
    const { pool, calls } = fakePool((t) => (t.includes("RETURNING id") ? [REPLY] : []));
    expect(await claimQuestion(pool)).toEqual(REPLY);
    expect(calls[0].text).toContain("make_interval(hours => 24)");
    expect(calls[0].text).toContain("IS DISTINCT FROM 'NEEDS_CHOICE'");
    const claim = calls[1].text;
    expect(claim).toContain("q.state = 'pending'");
    expect(claim).toContain("q.state = 'running' AND q.started_at < now() - make_interval(mins => 5)");
    expect(claim).toContain("q.state = 'waiting' AND");
    expect(claim).toContain("= 'done'");
    expect(claim).toContain("FOR UPDATE SKIP LOCKED");
  });

  it("null when nothing is answerable", async () => {
    expect(await claimQuestion(fakePool().pool)).toBeNull();
  });
});

describe("answerQuestion", () => {
  const withProfile = (extra: (t: string) => unknown[] | undefined = () => undefined) => fakePool((t) => {
    if (t.includes("e.card -> 'public_card'")) return [PROFILE];
    return extra(t);
  });

  it("answers a reply from the profile only and records the answer and tokens", async () => {
    const { pool, calls } = withProfile();
    const model = call([{ is_question: true, answer: "  MIT 开源，免费。 " }]);
    expect(await answerQuestion({ pool, call: model.call } as QuestionDeps, REPLY, signal())).toBe("answered");
    expect(model.prompts[0]).toContain("\"license\":\"MIT\"");
    expect(model.prompts[0]).toContain("用户回复这张卡片问：\n免费吗");
    expect(finishCall(calls)!.values).toEqual(["mem_a", "qst_1", "answered", "itm_1", "MIT 开源，免费。", 10, 5, null]);
    expect(finishCall(calls)!.text).toContain("state = 'running'");
  });

  it("a caption that is not a question is skipped; one that is gets answered via the capture's item", async () => {
    const resolve = (t: string) => {
      if (t.includes("FROM caphub_v2.verification_events")) return [{ entity_id: "ent_1" }];
      if (t.includes("entity_id = $2 AND deleted_at IS NULL")) return [{ id: "itm_c" }];
      return undefined;
    };
    const skip = withProfile(resolve);
    expect(await answerQuestion({ pool: skip.pool, call: call([{ is_question: false, answer: "" }]).call }, CAPTION, signal())).toBe("skipped");
    expect(finishCall(skip.calls)!.values.slice(2, 4)).toEqual(["skipped", "itm_c"]);

    const ask = withProfile(resolve);
    const model = call([{ is_question: true, answer: "可以" }]);
    expect(await answerQuestion({ pool: ask.pool, call: model.call }, { ...CAPTION, question: "能在手机上用吗" }, signal())).toBe("answered");
    expect(model.prompts[0]).toContain("先判断它是不是在提问");
  });

  it("no card: a caption is skipped quietly, a reply fails visibly; no model call", async () => {
    const model = call([{ is_question: true, answer: "x" }]);
    const caption = fakePool();
    expect(await answerQuestion({ pool: caption.pool, call: model.call }, CAPTION, signal())).toBe("skipped");
    const reply = fakePool();
    expect(await answerQuestion({ pool: reply.pool, call: model.call }, REPLY, signal())).toBe("failed");
    expect(model.prompts).toEqual([]);
  });

  it("retries once on invalid output, then fails with the tokens spent; a model error fails too", async () => {
    const { pool, calls } = withProfile();
    const model = call([{ nope: 1 }, { is_question: "yes" }]);
    const logs: unknown[] = [];
    expect(await answerQuestion({ pool, call: model.call, log: (o) => logs.push(o) }, REPLY, signal())).toBe("failed");
    expect(model.prompts).toHaveLength(2);
    expect(finishCall(calls)!.values.slice(2)).toEqual(["failed", "itm_1", null, 20, 10, null]);
    expect(logs).toHaveLength(1);

    const second = withProfile();
    expect(await answerQuestion({ pool: second.pool, call: call([new Error("down")]).call }, REPLY, signal())).toBe("failed");
  });

  it("an empty answer to a reply is a failure", async () => {
    const { pool } = withProfile();
    expect(await answerQuestion({ pool, call: call([{ is_question: true, answer: "  " }]).call }, REPLY, signal())).toBe("failed");
  });

  it("the prompt tells the model to stay inside the profile", () => {
    const prompt = questionPrompt(PROFILE, "怎么装", "reply");
    expect(prompt).toContain("只依据档案回答");
    expect(prompt).toContain("档案里没有答案时直接说档案里没有");
  });
});

describe("runQuestionTick", () => {
  it("idle with nothing to claim; processed after answering one", async () => {
    const model = call([{ is_question: true, answer: "好" }]);
    expect(await runQuestionTick({ pool: fakePool().pool, call: model.call }, signal())).toBe("idle");
    const busy = fakePool((t) => (t.includes("RETURNING id") ? [REPLY] : t.includes("e.card -> 'public_card'") ? [PROFILE] : []));
    expect(await runQuestionTick({ pool: busy.pool, call: model.call }, signal())).toBe("processed");
  });
});

describe("owner questions (AJ-1853)", () => {
  const OWNER_PROFILE = { ...PROFILE, playbook: { kind: "integrate", install: ["npm i widget"] }, deep_analysis: { verdict: "值得用" } };

  it("a web question is pending at once, on the owner's card, with no chat", async () => {
    const { pool, calls } = fakePool();
    const id = await createWebQuestion(pool, { capabilityId: "cab_1", question: " 怎么装 " });
    expect(id).toMatch(/^qst_/);
    expect(calls[0].text).toContain("'web', $4, 'pending'");
    expect(calls[0].values).toEqual([id, "mem_owner", "cab_1", "怎么装"]);
  });

  it("an owner caption has no chat", async () => {
    const { pool, calls } = fakePool();
    await createCaptionQuestion(pool, { memberId: "mem_owner", captureId: "cap_w", question: "第三个能免费用吗", chatId: null });
    expect(calls[1].values.at(-1)).toBeNull();
  });

  it("answers from the owner's own card (playbook and deep analysis included) and records the card", async () => {
    const { pool, calls } = fakePool((t) => (t.includes("FROM caphub_v2.capabilities cb") ? [OWNER_PROFILE] : []));
    const model = call([{ is_question: true, answer: "npm i widget" }]);
    expect(await answerQuestion({ pool, call: model.call }, WEB, signal())).toBe("answered");
    expect(model.prompts[0]).toContain("npm i widget");
    expect(model.prompts[0]).toContain("值得用");
    expect(model.prompts[0]).toContain("在这张卡片的页面上问");
    const profileQuery = calls.find((c) => c.text.includes("FROM caphub_v2.capabilities cb"))!;
    expect(profileQuery.values).toEqual(["cab_1", "mem_owner"]);
    expect(profileQuery.text).toContain("cb.deleted_at IS NULL");
    expect(finishCall(calls)!.values.slice(2)).toEqual(["answered", null, "npm i widget", 10, 5, "cab_1"]);
    // Never the pilot path's entity lookup.
    expect(calls.some((c) => c.text.includes("FROM caphub_v2.member_items"))).toBe(false);
  });

  it("an owner caption finds the card its capture produced; no card means skipped", async () => {
    const found = fakePool((t) => {
      if (t.startsWith("SELECT id FROM caphub_v2.capabilities WHERE capture_id")) return [{ id: "cab_9" }];
      if (t.includes("FROM caphub_v2.capabilities cb")) return [OWNER_PROFILE];
      return [];
    });
    const caption = { ...CAPTION, memberId: "mem_owner", captureId: "cap_w" };
    expect(await answerQuestion({ pool: found.pool, call: call([{ is_question: true, answer: "可以" }]).call }, caption, signal())).toBe("answered");
    expect(finishCall(found.calls)!.values.at(-1)).toBe("cab_9");
    const none = fakePool();
    expect(await answerQuestion({ pool: none.pool, call: call([]).call }, caption, signal())).toBe("skipped");
  });

  it("a web question on a deleted card fails", async () => {
    expect(await answerQuestion({ pool: fakePool().pool, call: call([]).call }, WEB, signal())).toBe("failed");
  });

  it("lists the card's questions (asked on the page or in the screenshot's note) and deletes only the owner's", async () => {
    const { pool, calls } = fakePool(() => []);
    await listCardQuestions(pool, "cab_1");
    expect(calls[0].text).toContain("q.capability_id = $1");
    expect(calls[0].text).toContain("q.source = 'caption' AND q.capture_id = (SELECT capture_id FROM caphub_v2.capabilities WHERE id = $1)");
    expect(calls[0].text).toContain("q.state <> 'skipped'");
    expect(calls[0].values).toEqual(["cab_1", "mem_owner"]);
    await deleteOwnerQuestion(pool, "qst_3");
    expect(calls[1].values).toEqual(["qst_3", "mem_owner"]);
  });
});

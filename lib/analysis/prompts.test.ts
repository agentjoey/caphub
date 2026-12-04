import { describe, expect, it } from "vitest";
import { INTERFACE_TAGS, RESERVED_TAGS } from "./card";
import { CAPABILITY_TYPE_DEFINITIONS, PROMPTS_STORED_SEPARATELY, PUBLIC_CARD_INSTRUCTIONS, PUBLIC_CARD_OWNER_GUARD, SCORE_RUBRIC, backfillScorePrompt, deepFactsPrompt, deepPlanPrompt, deepSynthesizePrompt, enrichPrompt, pilotReasonPrompt, reasonPrompt, searchQuery, VIDEO_CONTENT_ONLY, videoPrompt, visionPrompt, type EnrichSubject } from "./prompts";

const material = { kind: "text" as const, text: "hello" };
const scenarios = [
  { slug: "coding", labelZh: "编程", labelEn: "Coding", keywords: ["开发", "代码"] },
  { slug: "writing", labelZh: "写作", labelEn: "Writing", keywords: ["文案"] }
];

describe("CAPABILITY_TYPE_DEFINITIONS", () => {
  it("gives all seven capability types a crisp definition, not a bare label", () => {
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/skill（[^）]+）/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/experience（[^）]+）/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/plugin（[^）]+）/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/prompt（[^）]+）/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/tool（[^）]+）/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/model（[^）]+）/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/other（[^）]+）/);
  });

  it("tells the model other is only for what none of the six fit, not a default fallback", () => {
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/other（以上六类都不合适时才用/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/不是默认兜底/);
  });

  it("draws the tool/skill, tool/plugin and tool/model boundaries explicitly", () => {
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/skill 是被你或 agent 调用的可复用技能\/工作流\/脚本/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/tool 是自己就能跑起来的成品应用或框架/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/plugin 必须插进某个宿主平台/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/tool 是能直接跑起来的成品应用\/框架；model 是模型资产/);
  });

  it("gives the collection tie-breaker rule: a 合集/库 is typed by what it contains", () => {
    expect(CAPABILITY_TYPE_DEFINITIONS).toMatch(/合集\/库按它收录的内容定型/);
    expect(CAPABILITY_TYPE_DEFINITIONS).toContain("提示词合集/库记为 prompt");
    expect(CAPABILITY_TYPE_DEFINITIONS).toContain("skill 合集/库记为 skill");
  });
});

describe("reasonPrompt", () => {
  it("tells the owner call that public_card is shown to other users and must not mention Joey, the library, overlap or the score; the pilot prompt carries no such sentence", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(PUBLIC_CARD_OWNER_GUARD).toMatch(/Joey.*评分.*库里已有的卡.*编号.*重叠/);
    expect(prompt).toContain(PUBLIC_CARD_OWNER_GUARD);
    expect(pilotReasonPrompt({ material, extraction: null, sources: [], scenarios })).not.toContain(PUBLIC_CARD_OWNER_GUARD);
  });

  it("includes the shared capability-type definitions", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toContain(CAPABILITY_TYPE_DEFINITIONS);
  });

  it("asks integrate to give usage_prompt as a model-written invocation example, distinct from the verbatim source prompt, null for prompt-type cards", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toContain("usage_prompt");
    expect(prompt).toMatch(/usage_prompt[^；。]*可直接发给 agent 的调用示例/);
    expect(prompt).toMatch(/不是投递原文/);
    expect(prompt).toMatch(/prompt 类型必须填 null/);
  });

  it("says nothing about a pinned type when none is given", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios, pinnedType: null });
    expect(prompt).not.toMatch(/硬性约束/);
  });

  it("adds a hard constraint to use the pinned type and shape the playbook for it, when one is given", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios, pinnedType: "experience" });
    expect(prompt).toMatch(/硬性约束/);
    expect(prompt).toContain("experience");
    expect(prompt).toMatch(/必须原样保留/);
    expect(prompt).toMatch(/playbook\.content/);
  });

  it("instructs tags to be lowercase English words or hyphenated phrases, never Chinese or reserved words", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toContain("web-scraping");
    expect(prompt).toContain("不能是中文");
    for (const word of RESERVED_TAGS) expect(prompt).toContain(word);
  });

  it("requires one of the four fixed interface tags when the interface is clear, and bans synonyms", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    for (const tag of INTERFACE_TAGS) expect(prompt).toContain(tag);
    expect(prompt).toContain("mcp-server");
    expect(prompt).toContain("python-library");
    expect(prompt).toContain("cli-tool");
  });

  it("tells the model to reuse an existing tag when one fits", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: ["rag"], scenarios });
    expect(prompt).toContain("rag");
    expect(prompt).toMatch(/复用/);
  });

  it("lists candidate scenarios as slug（中文名：关键词…） and asks for 1–3 fitting ones", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toContain("coding（编程：开发、代码）");
    expect(prompt).toContain("writing（写作：文案）");
    expect(prompt).toMatch(/1–3 个/);
  });

  it("gives the scoring rubric (maturity, reproducibility, fit, complementarity) and the 1-5/4-5/1-2 guidance", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toMatch(/成熟度/);
    expect(prompt).toMatch(/可复现性/);
    expect(prompt).toMatch(/适用度/);
    expect(prompt).toMatch(/互补性/);
    expect(prompt).toMatch(/4[–-]5 分/);
    expect(prompt).toMatch(/1[–-]2 分/);
  });

  it("lists similar-card candidates as 编号 · 标题 · 类型 · 一句话, for overlap judging", () => {
    const similar = [{ id: "cab_1", code: "TOL-0009", title: "已有工具", type: "tool" as const, summary: "一句话摘要", tags: ["cli"] }];
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar, existingTags: [], scenarios });
    expect(prompt).toContain("TOL-0009 · 已有工具 · tool · 一句话摘要");
  });

  it("asks for the overlap relation to the most related candidate, with a ≤80-char reason, and forbids citing codes outside the list", () => {
    const similar = [{ id: "cab_1", code: "TOL-0009", title: "已有工具", type: "tool" as const, summary: "一句话摘要", tags: [] }];
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar, existingTags: [], scenarios });
    expect(prompt).toMatch(/overlap/);
    expect(prompt).toMatch(/none|duplicate|upgrade|superseded|complement/);
    expect(prompt).toMatch(/不超过 80 字/);
    expect(prompt).toMatch(/严禁引用候选列表以外的编号/);
  });

  it("tells the model overlap must be none/null when there are no similar candidates", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toMatch(/overlap\.relation 必须填 none/);
    expect(prompt).toMatch(/overlap\.target 必须为 null/);
  });

  it("tells summary it's the lead only, not the analysis process", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toMatch(/summary 是引子/);
    expect(prompt).toMatch(/不展开细节，细节交给 summary_points/);
    expect(prompt).toContain("经联网核实");
    expect(prompt).toContain("未直接证实");
    expect(prompt).toContain("待实测");
  });

  it("tells summary_points to give 3–5 short label+sentence points, one fact each, never a whole paragraph in one point", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toMatch(/summary_points 给 3–5 条/);
    expect(prompt).toMatch(/label 是不超过 8 字的短标签/);
    expect(prompt).toMatch(/text 是不超过 60 字的一句说明句/);
    expect(prompt).toMatch(/绝不能把一整段话塞进一条 point/);
  });

  it("confines provenance/confidence to exactly one signals entry, never the summary", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toMatch(/signals 给 2–3 条价值信号，其中恰好一条专门讲来源可信度/);
    expect(prompt).toMatch(/不得写进 summary/);
  });

  it("asks for 0-3 open_questions, each ≤30 chars, about the capability rather than the analysis", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toMatch(/open_questions 列出 0–3 条/);
    expect(prompt).toMatch(/每条不超过 30 字/);
    expect(prompt).toMatch(/不能是关于这次分析过程本身的问题/);
    expect(prompt).toMatch(/下一轮补充调研的检索目标/);
  });

  it("forbids guessing source facts: only fill a field the sources explicitly state", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toMatch(/source_facts/);
    expect(prompt).toMatch(/禁止推测/);
    expect(prompt).toMatch(/star/i);
    expect(prompt).toMatch(/更新时间|last_update/);
  });
});

const cardInput = {
  title: "用 Playwright 生成 axe 可访问性报告",
  summary: "一段摘要",
  signals: ["解决 CI 里可访问性回归"],
  playbook: { kind: "integrate", install: ["npm i -D @axe-core/playwright"], repo: "https://github.com/a/b" },
  tags: ["testing", "accessibility"],
  source_url: "https://github.com/a/b"
};

describe("backfillScorePrompt", () => {
  it("gives the same scoring rubric as reasonPrompt", () => {
    const prompt = backfillScorePrompt(cardInput);
    expect(prompt).toMatch(/成熟度/);
    expect(prompt).toMatch(/可复现性/);
    expect(prompt).toMatch(/适用度/);
    expect(prompt).toMatch(/互补性/);
    expect(prompt).toMatch(/4[–-]5 分/);
    expect(prompt).toMatch(/1[–-]2 分/);
  });

  it("includes the card's own fields, not a web source list", () => {
    const prompt = backfillScorePrompt(cardInput);
    expect(prompt).toContain(cardInput.title);
    expect(prompt).toContain(cardInput.summary);
    expect(prompt).toContain("accessibility");
    expect(prompt).toContain("https://github.com/a/b");
    expect(prompt).not.toMatch(/联网来源/);
  });

  it("says explicitly there is no new search, and only source_url/playbook may fill repo_url", () => {
    const prompt = backfillScorePrompt(cardInput);
    expect(prompt).toMatch(/没有.*联网搜索/);
    expect(prompt).toMatch(/禁止推测/);
    expect(prompt).toMatch(/star/i);
  });

  it("handles a card with no source_url, empty signals and tags", () => {
    const prompt = backfillScorePrompt({ ...cardInput, source_url: null, signals: [], tags: [] });
    expect(prompt).toContain("（无）");
  });
});

describe("deepSynthesizePrompt", () => {
  const subject = {
    title: "Scrapling", type: "tool" as const, summary: "抓取框架",
    tags: ["web-scraping"], source_url: "https://example.com", playbook: { kind: "reference" as const, points: ["p"] }
  };
  const sources = [
    { title: "Docs", url: "https://a.example/1", content: "Official implementation details" },
    { title: "Reddit", url: "https://b.example/2", content: "User feedback" }
  ];

  it("numbers the retrieved sources from 0 so both cases and feedback can index into them", () => {
    const prompt = deepSynthesizePrompt(subject, sources, [{ text: "fact one", source: 0 }]);
    expect(prompt).toContain("[0] Docs https://a.example/1");
    expect(prompt).toContain("[1] Reddit https://b.example/2");
  });

  it("asks feedback points for a source index, with null as the honest escape hatch rather than a guessed index", () => {
    const prompt = deepSynthesizePrompt(subject, sources, [{ text: "fact one", source: 0 }]);
    // The point itself is capped and shaped as { text, source } …
    expect(prompt).toMatch(/feedback[^\n]*text ≤ 40 字, source/);
    // … and the grounding rule spells out both branches, including the no-guessing instruction.
    expect(prompt).toMatch(/说不出具体出处时，必须填 null/);
    expect(prompt).toMatch(/绝不能为了把 source 填上就随便挑一个下标/);
  });

  it("still forbids invented cases when nothing was retrieved", () => {
    const prompt = deepSynthesizePrompt(subject, [], []);
    expect(prompt).toContain("原始检索结果：无。");
    expect(prompt).toMatch(/cases 必须是空数组/);
  });

  it("renders a （无） placeholder for 摘要要点 when the subject has no summary_points", () => {
    const prompt = deepSynthesizePrompt(subject, [], []);
    expect(prompt).toContain("摘要要点：（无）");
  });

  it("includes retrieved bodies and labels fact source indexes from the raw result list", () => {
    const prompt = deepSynthesizePrompt(subject, sources, [{ text: "The CLI supports config files", source: 0 }]);
    expect(prompt).toContain("Official implementation details");
    expect(prompt).toContain("原始 source: [0] Docs https://a.example/1");
  });

  it("folds the subject's summary_points into the deep-analysis subject text, not just the ~120-char summary lead (M3.8: most of a card's substance now lives in summary_points)", () => {
    const withPoints = { ...subject, summary_points: [{ label: "定位", text: "自适应反爬抓取库" }, { label: "限制", text: "仅支持 Python" }] };
    const prompt = deepSynthesizePrompt(withPoints, [], []);
    expect(prompt).toContain("摘要要点：**定位。** 自适应反爬抓取库 **限制。** 仅支持 Python");
  });
});

describe("reasonPrompt with human-pinned suggestions", () => {
  it("tells the model to keep both pinned type and usage and shape the playbook to match", () => {
    const prompt = reasonPrompt({
      material: { kind: "text", text: "source" }, extraction: null, sources: [], similar: [], existingTags: [],
      scenarios: [{ slug: "coding", labelZh: "编程", labelEn: "Coding", keywords: [] }],
      pinnedType: "skill", pinnedUsage: "reference"
    });
    expect(prompt).toContain("usage 已由人工确定为「reference」");
    expect(prompt).toContain("playbook 必须与 type/usage 匹配");
  });
});

describe("enrichPrompt", () => {
  const subject: EnrichSubject = {
    title: "Scrapling", type: "tool", usage: "integrate", summary: "一个抓取库",
    summary_points: [{ label: "定位", text: "自适应反爬抓取库" }],
    signals: ["s1"], playbook: { kind: "integrate", install: ["pip install scrapling"], repo: null, usage_prompt: null },
    tags: ["web-scraping"], source_url: "https://github.com/a/b", open_questions: [], pinned: false
  };

  it("asks for the nested public_card and states the owner guard", () => {
    const prompt = enrichPrompt(subject, null, []);
    expect(prompt).toContain(PUBLIC_CARD_INSTRUCTIONS);
    expect(prompt).toContain(PUBLIC_CARD_OWNER_GUARD);
    expect(prompt).toContain("放在 public_card 里");
  });

  it("includes the subject's existing summary_points, rendered as **label。** text", () => {
    const prompt = enrichPrompt(subject, null, []);
    expect(prompt).toContain("**定位。** 自适应反爬抓取库");
  });

  it("renders a （无） placeholder for 摘要要点 when the subject has no summary_points yet", () => {
    const prompt = enrichPrompt({ ...subject, summary_points: [] }, null, []);
    expect(prompt).toContain("摘要要点：（无）");
  });

  it("asks integrate to give usage_prompt as a model-written invocation example, distinct from the verbatim source prompt, null for prompt-type cards", () => {
    const prompt = enrichPrompt(subject, null, []);
    expect(prompt).toContain("usage_prompt");
    expect(prompt).toMatch(/usage_prompt[^；。]*可直接发给 agent 的调用示例/);
    expect(prompt).toMatch(/不是投递原文/);
    expect(prompt).toMatch(/prompt 类型必须填 null/);
  });

  it("tells summary it's the lead only (≤120 chars), not a process narration", () => {
    const prompt = enrichPrompt(subject, null, []);
    expect(prompt).toMatch(/summary 是引子：一句话（≤ 120 字）说明这个能力是什么，不展开细节，细节交给 summary_points/);
    expect(prompt).toMatch(/禁止出现「经核实」「未直接证实」「抓取失败」这类过程叙述占据正文/);
  });

  it("tells summary_points to give 3–5 short label+sentence points, one fact each, forbidding a whole paragraph in one point", () => {
    const prompt = enrichPrompt(subject, null, []);
    expect(prompt).toMatch(/summary_points 给 3–5 条 `\{ label, text \}`/);
    expect(prompt).toMatch(/label 是不超过 8 字的短标签/);
    expect(prompt).toMatch(/text 是不超过 60 字的一句说明句/);
    expect(prompt).toMatch(/绝不能把一整段话塞进一条 point，也不能让多条 point 重复同一件事/);
  });

  it("tells the model prompts are stored separately, so a missing playbook prompt doesn't get marked down or asked about", () => {
    const prompt = enrichPrompt(subject, null, []);
    expect(prompt).toContain(PROMPTS_STORED_SEPARATELY);
  });
});

describe("deep prompts carry the shared verbatim-prompts instruction", () => {
  const subject = {
    title: "Scrapling", type: "tool" as const, summary: "抓取框架",
    tags: ["web-scraping"], source_url: "https://example.com", playbook: { kind: "reference" as const, points: ["p"] }
  };
  const sources = [{ title: "Docs", url: "https://a.example/1", content: "bounded body" }];

  it("includes PROMPTS_STORED_SEPARATELY in deepPlanPrompt", () => {
    expect(deepPlanPrompt(subject)).toContain(PROMPTS_STORED_SEPARATELY);
  });

  it("includes PROMPTS_STORED_SEPARATELY in deepFactsPrompt", () => {
    expect(deepFactsPrompt(subject, sources)).toContain(PROMPTS_STORED_SEPARATELY);
  });

  it("includes PROMPTS_STORED_SEPARATELY in deepSynthesizePrompt", () => {
    expect(deepSynthesizePrompt(subject, sources, [{ text: "fact", source: null }])).toContain(PROMPTS_STORED_SEPARATELY);
  });
});

it("asks vision for verbatim prompts and reason for locators on text, never for prompt 全文", () => {
  expect(visionPrompt("")).toContain("逐字抄录");
  const common = { extraction: null, sources: [], similar: [], existingTags: [], scenarios: [{ slug: "coding", labelZh: "编程", labelEn: "Coding", keywords: [] }] };
  const text = reasonPrompt({ ...common, material: { kind: "text", text: "hi" } } as never);
  expect(text).toContain("prompt_locators 标出");
  expect(text).not.toContain("prompt 全文");
  const image = reasonPrompt({ ...common, material: { kind: "image", png: new Uint8Array(), ocrText: "", width: 1, height: 1 } } as never);
  expect(image).toContain("prompt_locators 给空数组");
});

it("caps vision prompt transcription and reason locators at 20 items, in order", () => {
  expect(visionPrompt("")).toContain("最多列出 20 条");
  const common = { extraction: null, sources: [], similar: [], existingTags: [], scenarios: [{ slug: "coding", labelZh: "编程", labelEn: "Coding", keywords: [] }] };
  const text = reasonPrompt({ ...common, material: { kind: "text", text: "hi" } } as never);
  expect(text).toMatch(/按出现顺序，最多列出 20 条/);
});

describe("video prompts", () => {
  const meta = { title: "Jev 实测", channel: "01Coder", publishedAt: "2026-09-20T00:00:00Z", durationSec: 1015, description: "repo https://github.com/typesafe-ai/skills" };
  const video = { kind: "video", platform: "youtube", url: "https://www.youtube.com/watch?v=tYvu6IpSfiM", videoId: "tYvu6IpSfiM", meta } as const;
  const common = { sources: [], similar: [], existingTags: [], scenarios: [{ slug: "coding", labelZh: "编程", labelEn: "Coding", keywords: [] }] };

  it("videoPrompt asks for content_points describing what the video itself says and shows", () => {
    expect(videoPrompt(meta, false)).toContain("content_points");
    expect(videoPrompt(meta, false)).toContain("只写视频里实际出现的内容");
    // The two timestamped lists use different field names; the prompt spells both out
    // (a key_moments list written with content_points' "point" once failed validation).
    expect(videoPrompt(meta, false)).toContain("content_points（每项字段为 t 与 point）");
    // Only reusable prompts: a demo's test inputs to the model under evaluation are sample data
    // (MDL-0078 once stored 11 Jev Playground state strings as prompts).
    expect(videoPrompt(meta, false)).toContain("不收喂给被测模型的测试输入、样例数据或示例用户消息");
    expect(videoPrompt(meta, false)).toContain("同一条提示词只收一次");
    expect(videoPrompt(meta, false)).toContain("key_moments（每项字段为 t 与 point）");
  });

  it("reasonPrompt pins a video card's content to the video and limits web sources to source facts", () => {
    const sources = [{ title: "Doc", url: "https://a.example/1", content: "benchmark 32.8ms" }];
    const extraction = { what: "w", visible_text: "", commands: [], prompts: [], source_hints: [], questions: [] };
    const v = reasonPrompt({ ...common, sources, material: video, extraction } as never);
    expect(v).toContain(VIDEO_CONTENT_ONLY);
    expect(VIDEO_CONTENT_ONLY).toContain('kind: "experience"');
    expect(v).toContain("视频投递：只能用于 source_facts 和那条来源可信度 signal");
    const text = reasonPrompt({ ...common, sources, material: { kind: "text", text: "hi" }, extraction: null } as never);
    expect(text).not.toContain(VIDEO_CONTENT_ONLY);
    expect(text).toContain("联网来源（已截断）");
  });

  it("videoPrompt carries metadata, asks for verbatim prompts and key moments, notes clipping", () => {
    const p = videoPrompt(meta, false);
    expect(p).toContain("Jev 实测");
    expect(p).toContain("https://github.com/typesafe-ai/skills");
    expect(p).toContain("逐字");
    expect(p).toContain("key_moments");
    expect(p).not.toContain("前 90 分钟");
    expect(videoPrompt(meta, true)).toContain("前 90 分钟");
    expect(videoPrompt(null, false)).toContain("无元数据");
  });

  it("reasonPrompt shows video metadata + extraction, and the failure/clip notes", () => {
    const ok = reasonPrompt({ ...common, material: video, extraction: { what: "w", visible_text: "", commands: [], prompts: [], source_hints: [], questions: [] } } as never);
    expect(ok).toContain("YouTube 视频");
    expect(ok).toContain("Jev 实测");
    expect(ok).toContain("视频内容提取结果");
    expect(ok).toContain("prompt_locators 给空数组");
    const failed = reasonPrompt({ ...common, material: video, extraction: null } as never);
    expect(failed).toContain("视频内容未能读取");
    const long = reasonPrompt({ ...common, material: { ...video, meta: { ...meta, durationSec: 7200 } }, extraction: null } as never);
    expect(long).toContain("只分析了前 90 分钟");
  });

  it("searchQuery falls back to the video title without an extraction", () => {
    expect(searchQuery(null, video as never)).toBe("Jev 实测");
    expect(searchQuery(null, { ...video, meta: null } as never)).toBe(video.url);
  });
});

describe("PUBLIC_CARD_INSTRUCTIONS", () => {
  it("writes for non-technical readers in plain language", () => {
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("不懂技术的普通人");
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("大白话");
  });

  it("asks for every public_card field with its prompt target", () => {
    for (const field of ["hook", "does", "verified", "good_for", "not_for", "setup", "cautions", "usage"]) {
      expect(PUBLIC_CARD_INSTRUCTIONS).toContain(field);
    }
    expect(PUBLIC_CARD_INSTRUCTIONS).toMatch(/hook[^。]*不超过 40 字/);
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("恰好 3 条");
    expect(PUBLIC_CARD_INSTRUCTIONS).toMatch(/verified[^。]*不超过 45 字/);
  });

  it("gives the per-type wording for does", () => {
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("skill / plugin 写成「你说……它做……」");
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("tool / model 写成「输入……得到……」");
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("prompt 写成「什么时候用 → 得到什么」");
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("experience 写成「情境 → 做法」");
  });

  it("allows only checkable facts in verified, never guesses", () => {
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("查不到就不写，不许猜");
  });

  it("requires a basis on every usage item: source only when given verbatim, else inferred", () => {
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("每条都必须标 basis");
    expect(PUBLIC_CARD_INSTRUCTIONS).toMatch(/原样给出的内容才标 source/);
    expect(PUBLIC_CARD_INSTRUCTIONS).toMatch(/一律标 inferred/);
  });

  it("keeps install items to a bare runnable command and forbids invented commands or placeholders", () => {
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("install 的 text 只放能直接复制运行的命令本身，说明文字另写一条 step");
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("不许编造命令，也不许用 <占位符>");
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("去官网按说明安装");
  });

  it("nests the fields in public_card and keeps public_card.usage apart from the top-level usage", () => {
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("以下字段都放在 public_card 对象里");
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("public_card.usage（不是顶层的 usage");
    expect(PUBLIC_CARD_INSTRUCTIONS).not.toMatch(/(^|\n)usage：/);
  });

  it("defines ai_related as a top-level boolean about AI", () => {
    expect(PUBLIC_CARD_INSTRUCTIONS).toMatch(/ai_related（顶层字段[^）]*）：内容与 AI 有关/);
    expect(PUBLIC_CARD_INSTRUCTIONS).toContain("填 true，否则填 false");
  });
});

describe("reasonPrompt public card", () => {
  it("ends with the public card and ai_related instructions", () => {
    const prompt = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(prompt).toContain(PUBLIC_CARD_INSTRUCTIONS);
    expect(prompt).toContain("ai_related");
    expect(prompt.endsWith(`${PUBLIC_CARD_INSTRUCTIONS}\n\n${PUBLIC_CARD_OWNER_GUARD}`)).toBe(true);
  });

  it("on a video, keeps public_card (except verified) to the video content", () => {
    const video = { kind: "video", platform: "youtube", url: "https://y", videoId: "v", meta: null } as const;
    const v = reasonPrompt({ material: video, extraction: null, sources: [], similar: [], existingTags: [], scenarios } as never);
    expect(v).toMatch(/public_card 里除 verified 之外的字段[^。]*只能依据视频内容/);
    const text = reasonPrompt({ material, extraction: null, sources: [], similar: [], existingTags: [], scenarios });
    expect(text).not.toMatch(/public_card 里除 verified 之外的字段/);
  });
});

describe("pilotReasonPrompt", () => {
  const sources = [{ title: "官方文档", url: "https://docs.example/a", content: "安装说明 npm i foo" }];
  const extraction = { what: "一个截图里的工具", visible_text: "foo", commands: ["npm i foo"], prompts: [], source_hints: [], questions: [] };
  const image = { kind: "image" as const, png: new Uint8Array(), ocrText: "", width: 1, height: 1 };

  it("carries the raw input, extraction, web sources and scenario list", () => {
    const prompt = pilotReasonPrompt({ material: { kind: "text", text: "原始投递文字" }, extraction: null, sources, scenarios });
    expect(prompt).toContain("原始输入：\n原始投递文字");
    expect(prompt).toContain("[1] 官方文档 https://docs.example/a\n安装说明 npm i foo");
    expect(prompt).toContain("coding（编程：开发、代码）");
    expect(prompt).toContain("writing（写作：文案）");
    const withImage = pilotReasonPrompt({ material: image, extraction, sources: [], scenarios });
    expect(withImage).toContain(`视觉提取结果：\n${JSON.stringify(extraction)}`);
    expect(withImage).toContain("联网来源：无");
  });

  it("asks for the pilot card fields, the public card and ai_related", () => {
    const prompt = pilotReasonPrompt({ material, extraction: null, sources, scenarios });
    expect(prompt).toContain(CAPABILITY_TYPE_DEFINITIONS);
    for (const field of ["title", "summary_points", "usage", "playbook", "tags", "source_url", "scenarios", "source_facts", "open_questions", "prompt_locators"]) {
      expect(prompt).toContain(field);
    }
    expect(prompt).toContain("prompt_locators 标出");
    expect(prompt).toContain(PUBLIC_CARD_INSTRUCTIONS);
    expect(prompt).toContain("ai_related");
    expect(prompt).toMatch(/tags 给 1–6 个标签，每个必须是英文小写/);
    const imagePrompt = pilotReasonPrompt({ material: image, extraction, sources, scenarios });
    expect(imagePrompt).toContain("prompt_locators 给空数组");
  });

  it("leaks nothing from the owner's library or triage", () => {
    const video = { kind: "video", platform: "youtube", url: "https://y", videoId: "v", meta: { title: "T", channel: "C", publishedAt: "2026", durationSec: 7200, description: "d" } } as const;
    const prompts = [
      pilotReasonPrompt({ material, extraction: null, sources, scenarios }),
      pilotReasonPrompt({ material: image, extraction, sources, scenarios }),
      pilotReasonPrompt({ material: { kind: "url", url: "https://u", text: null }, extraction: null, sources: [], scenarios }),
      pilotReasonPrompt({ material: video, extraction, sources, scenarios } as never),
      pilotReasonPrompt({ material: { ...video, meta: null }, extraction: null, sources: [], scenarios } as never)
    ];
    for (const prompt of prompts) {
      expect(prompt).not.toContain("Joey");
      expect(prompt).not.toContain("库内");
      expect(prompt).not.toContain("重叠");
      expect(prompt).not.toContain(SCORE_RUBRIC);
      expect(prompt).not.toContain("评分标准");
      expect(prompt).not.toContain("suggested_verdict");
      expect(prompt).not.toContain("score");
      expect(prompt).not.toContain("signal");
      expect(prompt).not.toContain("overlap");
      expect(prompt).not.toContain("confidence");
      expect(prompt).not.toContain("已有标签");
      expect(prompt).not.toContain("硬性约束");
    }
  });

  it("keeps a video card to the video, with web sources only for facts", () => {
    const meta = { title: "Jev 实测", channel: "C", publishedAt: "2026", durationSec: 600, description: "d" };
    const video = { kind: "video", platform: "youtube", url: "https://y", videoId: "v", meta } as const;
    const ok = pilotReasonPrompt({ material: video, extraction, sources, scenarios } as never);
    expect(ok).toContain("YouTube 视频：https://y");
    expect(ok).toContain("Jev 实测");
    expect(ok).toContain("视频内容提取结果");
    expect(ok).toContain("这是一条视频投递：卡片记录的是这个视频本身讲了什么");
    expect(ok).toContain("联网来源（已截断；视频投递：只能用于 source_facts 和 public_card.verified）");
    expect(ok).toMatch(/public_card 里除 verified 之外的字段[^。]*只能依据视频内容/);
    const failed = pilotReasonPrompt({ material: { ...video, meta: null }, extraction: null, sources: [], scenarios } as never);
    expect(failed).toContain("视频内容未能读取");
    const long = pilotReasonPrompt({ material: { ...video, meta: { ...meta, durationSec: 7200 } }, extraction: null, sources: [], scenarios } as never);
    expect(long).toContain("只分析了前 90 分钟");
  });
});

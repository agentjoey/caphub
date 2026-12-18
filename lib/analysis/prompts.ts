import type { CanonicalResult } from "./canonical";
import { INTERFACE_TAGS, RESERVED_TAGS, VIDEO_CLIP_SEC, type Card, type CapabilityType, type DeepSource, type Extraction, type SearchResult } from "./card";
import type { Material } from "./material";
import type { YouTubeMeta } from "./material/youtube";
import type { Scenario } from "./scenarios";
import { scenariosPromptList } from "./scenarios";
import type { SimilarCandidate } from "./similar";
import { formatDuration } from "../text/duration";

/**
 * Shared scoring rubric wording, used both in the pipeline's `reasonPrompt` (score assigned
 * alongside the rest of the card, with web sources in hand) and in the score backfill
 * script's `backfillScorePrompt` (score assigned after the fact, from the card's own text
 * only). Kept as one string so the two call sites can't drift into inconsistent rubrics.
 */
export const SCORE_RUBRIC = "评分标准：成熟度（是否稳定可用）、可复现性（是否有仓库 / 安装路径 / 提示词原文，能不能照着做出来）、对 Joey 的适用度（是否匹配他的实际场景）、与库内已有能力的互补性（是否重复造轮子）。4–5 分表示建议直接整合，1–2 分表示通常该丢弃，3 分是中间地带。";

/**
 * One coherent instruction about verbatim prompts, shared by every prompt that reads/rewrites
 * an already-analyzed card (enrich, review, deep analysis): `capabilities.prompts` is stored by
 * code (spec 2026-09-22), never written into `playbook`, so a model looking only at the card's
 * own fields must not mistake a missing `playbook.prompt_text` for a missing prompt -- it should
 * neither mark down SCORE_RUBRIC's 可复现性 for that nor raise "提示词原文是什么" as an open
 * question.
 */
export const PROMPTS_STORED_SEPARATELY = "提示词原文由系统单独保存（不在 playbook 中），不要因 playbook 里没有原文而降低可复现性评分，也不要把「提示词原文是什么」列为待核实问题。";

/**
 * Shared capability-type definitions, used both in the pipeline's `reasonPrompt` (assigns
 * `type` alongside the rest of the card) and in the one-off `scripts/reclassify-types.ts`
 * (re-asks `type` alone for existing cards). Kept as one string, and compact, since it's sent
 * on every analysis call — a prompt library ("GPT Image 2 提示词库与图像生成参考资源") was once
 * misclassified as `other` because `plugin`/`prompt`/`other` carried no definition at all.
 */
export const CAPABILITY_TYPE_DEFINITIONS =
  "能力类型定义：skill（可安装/可执行的技能，如脚本、CLI、agent skill、可复用的工作流）；experience（一次具体实践得到的做法/教训/复盘，需要保留核心内容本身而不只是链接）；plugin（面向某个宿主平台——IDE、浏览器、聊天客户端等——的可安装插件/扩展）；prompt（可直接复用的提示词本身，单条提示词或提示词合集/库都算）；tool（可独立运行的应用/工具/框架：自带运行入口，不依附某个宿主，如 CLI 应用、桌面或 Web 应用、本地服务、agent 运行框架）；model（模型本身：权重、基础模型、微调产物及其推理代码；不是围绕模型的应用）；other（以上六类都不合适时才用，不是默认兜底）。skill 与 tool 的边界：skill 是被你或 agent 调用的可复用技能/工作流/脚本，tool 是自己就能跑起来的成品应用或框架。tool 与 plugin 的边界：plugin 必须插进某个宿主平台，tool 不需要宿主、自己就是入口。tool 与 model 的边界：tool 是能直接跑起来的成品应用/框架；model 是模型资产，通常要被代码或应用调用。合集/库按它收录的内容定型，不要因为「是个合集」就归为 other：提示词合集/库记为 prompt，skill 合集/库记为 skill，以此类推。";

export function visionPrompt(ocrText: string): string {
  return [
    "你在整理一个个人 agent 能力库。请仔细看这张图片，提取其中关于「能力」（skill、经验、plugin、prompt 等）的信息。",
    "要求：what 用一两句话说明图里展示的是什么能力；visible_text 抄录图中可见的关键文字；commands 抄录可见的安装/运行命令；prompts 列出图中每一条完整的提示词原文，每条单独一项、逐字抄录（包括标点、换行、参数如 --s 250），不翻译、不润色、不补全、不合并，中英对照的两个版本算两条，图中没有完整提示词就给空数组，最多列出 20 条、按图中出现顺序排列；source_hints 列出可见的作者、仓库、网址、产品名；questions 列出看图无法确定、需要联网核实的问题（最多 5 条）。",
    ocrText ? `OCR 参考文本（可能有错）：\n${ocrText}` : ""
  ].filter(Boolean).join("\n\n");
}

/**
 * The pilot's image identification (AJ-1849/1851): the owner's vision prompt plus the main
 * subject, the subjects shown side by side, and which one the member's note points at.
 */
export function pilotVisionPrompt(ocrText: string, note: string | null): string {
  return [
    visionPrompt(ocrText),
    "另外三项：subject 用不超过 20 个字写出图里主要对象的名称（工具名、产品名、提示词主题等）。" +
      "candidates 列出图里并列呈现的不同对象，例如一份工具清单、一条同时介绍几个工具的推文或帖子，每项 name 为名称、hint 为图中可见的仓库、网址、作者等线索（没有就留空字符串），按图中顺序，最多 6 项（超过 6 项时只列前 6 项）；" +
      "如果图片围绕一个主要对象，其余只是顺带提到（对比对象、依赖、作者的其他作品），candidates 只列这一个。" +
      "focus：用户的说明明确指向 candidates 中的某一项时（例如「第三个」「那个画图的」「XX 怎么样」），给出它的下标（从 0 开始）；否则为 null。",
    note ? `用户发图时写的说明：\n${note}` : "用户发图时没有写说明，focus 为 null。"
  ].join("\n\n");
}

function videoMetaText(meta: YouTubeMeta | null): string {
  return meta
    ? `标题：${meta.title}\n频道：${meta.channel}\n发布：${meta.publishedAt}\n时长：${formatDuration(meta.durationSec)}\n简介：\n${meta.description.slice(0, 4000)}`
    : "（无元数据）";
}

/**
 * A video card summarises the video itself, not its topic (Joey, 2026-09-22 -- "如果只是对话题
 * 感兴趣，我会用截图来输入"). Web search still runs, but may only fill source facts and the one
 * source-credibility signal; everything describing the capability comes from the video.
 * `fields` names the card fields bound to the video: the owner card lists its signals, the
 * pilot card has none.
 */
function videoContentOnly(fields: string): string {
  return `这是一条视频投递：卡片记录的是这个视频本身讲了什么、演示了什么，而不是视频话题的通用介绍。${fields}，只能依据「视频内容提取结果」（尤其是 content_points）与视频简介来写；不得引入视频里没有出现的功能、数据、基准、版本或观点，即使联网来源里有也不行。视频没讲到的方面就不写，不要用联网来源补全。open_questions 写视频里没说清、但对复用这个能力重要的问题。如果把这条视频定为 experience（一次具体实践的记录），playbook 必须是 { kind: "experience", content, when_to_use }，把视频里的做法本身写进 content；定为其他类型时按 usage 给 integrate 或 reference 形状。`;
}

export const VIDEO_CONTENT_ONLY = videoContentOnly("title、summary、summary_points、playbook 以及除来源可信度那一条之外的 signals");
const PILOT_VIDEO_CONTENT_ONLY = videoContentOnly("title、summary、summary_points、playbook");

/** Prompt for the video understanding call (lib/providers/gemini-video.ts): carries YouTube metadata and asks for the same shape as visionPrompt, plus content_points and key_moments. */
export function videoPrompt(meta: YouTubeMeta | null, clipped: boolean): string {
  return [
    "你在整理一个个人 agent 能力库。请看这个 YouTube 视频（画面 + 语音），提取其中关于「能力」（skill、工具、plugin、prompt、模型、经验做法）的信息。",
    "要求：what 用一两句话说明视频展示/讲解的是什么能力；visible_text 抄录画面中出现的关键文字（仓库名、网址、命令、界面文字）；commands 列出画面或语音中出现的安装/运行命令；prompts 只收值得复用的提示词：作者为了产出视频里展示的结果而写给 AI 模型或 agent 的完整指令，别人照着用能复现（例如生成网站的提示词、交给编码 agent 的任务说明、系统提示词、提示词模板）；不收喂给被测模型的测试输入、样例数据或示例用户消息（例如被分类/判断/审核的文本、测试问题），不收「继续」「Implement the suggested plan」这类简短跟进语，不收界面文字与命令（命令放 commands），同一条提示词只收一次（带 Plan > 之类前缀的重复版本算同一条）；每条单独一项、逐字抄录（画面展示或口述均可），不翻译、不润色、不补全、不合并，最多 20 条、按出现顺序，没有就给空数组；source_hints 列出作者、仓库、网址、产品名（简介里的链接也算）；questions 列出看完仍无法确定、需要联网核实的问题（最多 5 条）；content_points（每项字段为 t 与 point）给 5–10 条视频本身讲了什么、演示了什么（观点、做法、演示步骤、结论、数据），每条一句话、只写视频里实际出现的内容，t 为该内容出现的时间点（mm:ss）或 null；key_moments（每项字段为 t 与 point）给 3–8 个关键片段，t 为 mm:ss（超过 1 小时用 h:mm:ss），point 一句话说明该片段的内容。",
    clipped ? "注意：视频超过 90 分钟，这里只提供了前 90 分钟的内容。" : "",
    `视频元数据（来自 YouTube Data API）：\n${videoMetaText(meta)}`
  ].filter(Boolean).join("\n\n");
}

export function searchQuery(extraction: Extraction | null, material: Material): string {
  if (extraction) return [extraction.what, ...extraction.source_hints, ...extraction.questions.slice(0, 2)].join(" ").slice(0, 400);
  if (material.kind === "video") return (material.meta?.title ?? material.url).slice(0, 400);
  if (material.kind === "url") return material.url;
  return material.kind === "text" ? material.text.slice(0, 400) : "";
}

/**
 * Instructions for the plain-language public card (A1-4, ruling R4) and the top-level
 * `ai_related` flag. One string, sent by both `reasonPrompt` and `pilotReasonPrompt`, so the
 * owner's cards and the pilot's archives are written to the same standard. Length targets are
 * the prompt targets from R1, tighter than `publicCardSchema`'s caps.
 */
export const PUBLIC_CARD_INSTRUCTIONS = [
  "public_card 是给不懂技术的普通人看的说明卡，读者可能刚开始接触 AI。全部用大白话，像跟朋友解释一样，不用行话；少用英文缩写（如 CLI、MCP、repo、agent），非用不可时顺手用几个字说明它是什么。只写这个东西本身，不写你是怎么分析的。除安装命令和提示词原文外，一律用中文。以下字段都放在 public_card 对象里：",
  "hook：一句话说清它能帮人做成什么事、为什么值得一试，不超过 40 字，不必重复名字。",
  "does：恰好 3 条 { trigger, result }，各不超过 40 字，写普通人真会遇到的具体场景，不要抽象概括。按类型写：skill / plugin 写成「你说……它做……」（trigger 是你对它说的话或做的事，result 是它替你做的事）；tool / model 写成「输入……得到……」（trigger 是你交给它的东西，result 是你拿到的东西）；prompt 写成「什么时候用 → 得到什么」（trigger 是使用时机，result 是得到的结果）；experience 写成「情境 → 做法」（trigger 是遇到的情境，result 是该怎么做）；other 选最贴近的一种写法。",
  "verified：1–4 条能核实的事实，每条只讲一件事，不超过 45 字，例如有没有官方仓库或官网、最近是否还在更新、是否收费或要自己申请密钥（API key）、原文有没有给出用法。只写能从「原始输入」、提取结果或「联网来源」里核实的事实，查不到就不写，不许猜，也不要把推测写成事实；没有别的可写时，至少写一条原文有没有给出用法。",
  "good_for / not_for：各 1–2 条，每条不超过 40 字，写什么样的人、在什么情况下适合用 / 不适合用。",
  "setup：装好或打开就能直接用填 ready；要注册账号、申请密钥、改配置文件或自己部署才能用填 config。",
  "cautions：0–3 条用之前该知道的事（如要付费、要上传个人资料、只支持某个平台），每条不超过 40 字；没有就给空数组，不要硬凑。",
  "public_card.usage（不是顶层的 usage，那个照旧填 integrate 或 reference）：0–6 条上手步骤，按先后顺序。kind 填 install（安装命令）、prompt（可以直接复制发给 AI 的话）或 step（一步操作说明，用大白话写）；install 的 text 只放能直接复制运行的命令本身，说明文字另写一条 step；不许编造命令，也不许用 <占位符>，来源里没有确切命令就写成 step（比如「去官网按说明安装」）；text 每条不超过 300 字，放不下的长提示词不要收。每条都必须标 basis：只有「原始输入」、提取结果或「联网来源」里原样给出的内容才标 source；你自己写的、改写的、翻译的、补全的或合并的，一律标 inferred；拿不准就标 inferred。",
  "ai_related（顶层字段，不放在 public_card 里）：内容与 AI 有关（模型、agent、提示词、AI 工具或 AI 玩法）填 true，否则填 false。"
].join("\n");

/** On a video, the public card follows the same video-only rule as the rest of the card; only `verified` may draw on web sources. */
const PUBLIC_CARD_VIDEO_ONLY = "这是一条视频投递：public_card 里除 verified 之外的字段同样只能依据视频内容来写，verified 可以用联网来源核实。";

type ReasonMaterial = { material: Material; extraction: Extraction | null; sources: SearchResult["sources"] };

/** The one subject of a multi-subject image the card is about (AJ-1849, AJ-1853). */
export type PilotFocus = { name: string; hint: string };

function focusSection(focus: PilotFocus | null | undefined): string {
  return focus
    ? `这张图里有多个对象，用户要核实的是：${focus.name}${focus.hint ? `（线索：${focus.hint}）` : ""}。卡片只写这一个对象，标题、摘要、来源和 public_card 都只关于它，图里其他对象一律不写。`
    : "";
}

/**
 * The input sections both reason prompts share: raw input, extraction, video notes and web
 * sources. The owner card carries `signals`, so its video notes point there; the pilot card has
 * none, so its notes name pilot fields instead.
 */
function materialSections(input: ReasonMaterial, audience: "owner" | "pilot"): string[] {
  const owner = audience === "owner";
  const isVideo = input.material.kind === "video";
  const materialText = input.material.kind === "text" ? input.material.text
    : input.material.kind === "url" ? `URL: ${input.material.url}\n页面正文：${input.material.text ?? "（抓取失败）"}`
    : input.material.kind === "video" ? `YouTube 视频：${input.material.url}\n${videoMetaText(input.material.meta)}`
    : `（图片，见视觉提取结果）`;
  const videoClipped = input.material.kind === "video" && (input.material.meta?.durationSec ?? 0) > VIDEO_CLIP_SEC;
  const extractionText = isVideo
    ? (input.extraction
      ? `视频内容提取结果：\n${JSON.stringify(input.extraction)}`
      : `视频内容未能读取：只能依据标题与简介判断，${owner ? "必须在 signals 里写一条「视频未能读取，仅依据标题与简介」。" : "不要猜视频里讲了什么，并在 public_card.cautions 里写一条「视频没能读取，只看了标题和简介」。"}`)
    : input.extraction ? `视觉提取结果：\n${JSON.stringify(input.extraction)}` : "";
  const videoSourcesNote = owner ? "；视频投递：只能用于 source_facts 和那条来源可信度 signal" : "；视频投递：只能用于 source_facts 和 public_card.verified";
  return [
    `原始输入：\n${materialText}`,
    extractionText,
    videoClipped ? `视频超过 90 分钟，只分析了前 90 分钟${owner ? "，必须在 signals 里写明这一点" : ""}。` : "",
    isVideo ? (owner ? VIDEO_CONTENT_ONLY : PILOT_VIDEO_CONTENT_ONLY) : "",
    input.sources.length
      ? `联网来源（已截断${isVideo ? videoSourcesNote : ""}）：\n${input.sources.map((s, i) => `[${i + 1}] ${s.title} ${s.url}\n${s.content}`).join("\n\n")}`
      : "联网来源：无"
  ];
}

function scenariosSection(scenarios: Scenario[]): string {
  return `候选应用场景（slug（中文名：关键词…））：${scenariosPromptList(scenarios)}`;
}

// The card-field instruction, in the pieces the two prompts share. The owner prompt joins them
// with its triage fields (signals, verdict, confidence) and tag reuse; the pilot prompt without.
const CARD_SUMMARY_INSTRUCTION = "请输出 CapabilityCard：title ≤ 30 字的一句话；type；summary 是引子——一句话（≤ 120 字）说明这个能力是什么，不展开细节，细节交给 summary_points；summary 只写关于能力的事实性描述，绝不能复述你是怎么分析/核实的，禁止出现「经联网核实」「未直接证实」「待实测」这类过程叙述占据正文；";
const SUMMARY_POINTS_INSTRUCTION = "summary_points 给 3–5 条 `{ label, text }`：label 是不超过 8 字的短标签（如「定位」「适用场景」「限制」「用法」），text 是不超过 60 字的一句说明句，呈现为 `**label。** text` 的效果；每条只讲一件事——它解决什么问题、怎么用、适合谁、边界/局限在哪等，绝不能把一整段话塞进一条 point，也不能让多条 point 重复同一件事；这部分承接 summary 留白的细节，合起来才是完整的能力说明；";
const OWNER_TRIAGE_INSTRUCTION = "signals 给 2–3 条价值信号，其中恰好一条专门讲来源可信度/是否已核实，其余讲解决什么场景、与库内谁重叠等；suggested_verdict 与 suggested_reason；confidence 是你对该建议的把握（0–1）；";
const PLAYBOOK_INSTRUCTION = "usage 在 integrate（可直接拿来用）与 reference（只作参考借鉴，不直接拿来用）之间选；prompt 原文由系统单独保存，不要在 summary、summary_points、playbook 里复述提示词原文；playbook 按 usage/type 给可执行内容：integrate 给 install 命令、repo，以及 usage_prompt：非 prompt 类型可给一条可直接发给 agent 的调用示例（这是你写的示例，不是投递原文；没有合适的就填 null），prompt 类型必须填 null；reference 给借鉴要点；experience 类型必须把核心内容本身写进 content；";
function tagsInstruction(reuseExisting: boolean): string {
  return `tags 给 1–6 个标签，每个必须是英文小写单词或用连字符连接的短语（如 web-scraping、time-series），不能是中文，不能是空格分隔的多词（"Web Scraping" 不合法，要写成 web-scraping），也不能是 ${RESERVED_TAGS.join("、")} 这类类型/用途词；${reuseExisting ? "已有贴切的标签要复用，不要为同一含义新造近义词；" : ""}当能力的接入方式明确时，必须使用这四个固定标签中的一个或多个（${INTERFACE_TAGS.join("、")}），不要自造近义词（例如 mcp-server、python-library、cli-tool、skill 都不允许）；接入方式标签与主题标签共用 1–6 个标签的名额，不额外增加数量；`;
}
const SCENARIOS_AND_SOURCE_URL_INSTRUCTION = "scenarios 从候选应用场景的 slug 中选出 1–3 个这个能力最可能被用在的应用场景，按贴切程度排列，只能用给出的 slug，不要自造；source_url 给最可信的来源链接或 null。";

function promptLocatorsSection(kind: Material["kind"]): string {
  return kind === "image"
    ? "prompt_locators 给空数组：截图里的提示词原文已由视觉提取单独保存。"
    : kind === "video"
      ? "prompt_locators 给空数组：视频里的提示词原文已由视频提取单独保存。"
      : "prompt_locators 标出「原始输入」里每一条完整提示词原文的位置，每条一项、按出现顺序，最多列出 20 条：start 是这条提示词开头约 20 个字，end 是结尾约 20 个字，二者都必须从原始输入里逐字照抄（包括标点与空格，不翻译、不改写）；原始输入里没有提示词就给空数组。";
}

const OPEN_QUESTIONS_INSTRUCTION = "open_questions 列出 0–3 条你看了当前输入后仍无法确定、需要进一步核实的问题，每条不超过 30 字；每条必须是关于这个能力本身的问题（例如「是否需要登录才能用」「免费额度上限是多少」「导出格式有哪些」），不能是关于这次分析过程本身的问题；这些问题会成为下一轮补充调研的检索目标，没有疑问就留空数组，不要为了填满而硬凑。";
const SOURCE_FACTS_INSTRUCTION = "source_facts 是关于来源的客观事实（repo_url、stars、last_update、license、homepage），只能填写「联网来源」中明确写出的内容；某一项在来源里没有明确出现就留空（不要填、不要猜），禁止推测 star 数与更新时间（last_update）这类你不确定的数字或日期；如果联网来源为空或完全没提到这些事实，source_facts 整体留空对象即可。as_of 填写你依据的来源信息的日期（若来源本身没有日期，可留空）。";

/** Owner-only: the owner reason call sees the library, overlap task and score, and public_card is shared with pilots. */
export const PUBLIC_CARD_OWNER_GUARD = "public_card 会原样给其他用户看：只写这个东西本身，不要提到 Joey 或任何人、评分与结论、库里已有的卡、卡片编号、重叠关系。";

function publicCardSections(kind: Material["kind"]): string[] {
  return [PUBLIC_CARD_INSTRUCTIONS, kind === "video" ? PUBLIC_CARD_VIDEO_ONLY : ""];
}

export function reasonPrompt(input: ReasonMaterial & {
  similar: SimilarCandidate[]; existingTags: string[]; scenarios: Scenario[];
  /** Human-edited suggestion fields, passed as hard constraints so the generated playbook fits. */
  pinnedType?: CapabilityType | null;
  pinnedUsage?: "integrate" | "reference" | null;
  /** AJ-1853: the subject the owner picked (or named in the note) on a multi-subject web screenshot. */
  focus?: PilotFocus | null;
}): string {
  const pinnedSuggestion = input.pinnedType || input.pinnedUsage
    ? `硬性约束：${input.pinnedType ? `type 已由人工确定为「${input.pinnedType}」，必须原样保留` : "type 按输入判断"}${input.pinnedUsage ? `；usage 已由人工确定为「${input.pinnedUsage}」，必须原样保留` : ""}；playbook 必须与 type/usage 匹配（experience 类型必须使用 { kind: "experience", content, when_to_use } 形状，并把核心内容写进 playbook.content）。`
    : "";
  return [
    `你在为一个个人 agent 能力库做评估与建档。${CAPABILITY_TYPE_DEFINITIONS}`,
    pinnedSuggestion,
    focusSection(input.focus),
    ...materialSections(input, "owner"),
    input.similar.length
      ? `库里已有的相似能力（候选相似卡，编号 · 标题 · 类型 · 一句话，用于判断是否重叠）：\n${input.similar.map((s) => `${s.code ?? "（无编号）"} · ${s.title} · ${s.type} · ${s.summary}`).join("\n")}`
      : "库里没有相似能力。",
    `已有标签（优先复用，找到贴切的就不要新造）：${input.existingTags.join(", ") || "（空）"}`,
    scenariosSection(input.scenarios),
    CARD_SUMMARY_INSTRUCTION + "来源是否可信、有没有核实到，只放进 signals 里恰好一条，不得写进 summary；" +
      SUMMARY_POINTS_INSTRUCTION + OWNER_TRIAGE_INSTRUCTION + PLAYBOOK_INSTRUCTION + tagsInstruction(true) + SCENARIOS_AND_SOURCE_URL_INSTRUCTION,
    promptLocatorsSection(input.material.kind),
    input.similar.length
      ? `overlap 判断本卡与上面「候选相似卡」列表中最相关的一张的关系：relation 在 none（无关）、duplicate（与对方重复）、upgrade（本卡是对方的升级版）、superseded（本卡已被对方取代）、complement（与对方互补）之间选；target 必须原样填写候选列表里给出的编号（如 TOL-0009），relation 为 none 时 target 必须为 null；严禁引用候选列表以外的编号；reason 用一句不超过 80 字的中文说明判断依据。`
      : "候选相似卡列表为空，overlap.relation 必须填 none，overlap.target 必须为 null，reason 说明库里暂无相似能力。",
    `score 给这个能力对 Joey 的 AI 价值打 1–5 分整数，${SCORE_RUBRIC}score_reason 用一句不超过 80 字的中文说明打分依据。`,
    OPEN_QUESTIONS_INSTRUCTION,
    SOURCE_FACTS_INSTRUCTION,
    ...publicCardSections(input.material.kind),
    PUBLIC_CARD_OWNER_GUARD
  ].filter(Boolean).join("\n\n");
}

/**
 * The pilot's reason prompt (A1-4, ruling R4): the same input sections and shared field
 * instructions as `reasonPrompt`, without anything from the owner's library or triage -- no
 * pinned suggestion, similar cards, existing tags, overlap, score, verdict, confidence or
 * signals. Its output is validated by `pilotCardSchemaFor`.
 */
export function pilotReasonPrompt(input: ReasonMaterial & { scenarios: Scenario[]; focus?: PilotFocus | null }): string {
  return [
    `你在为一个 AI 能力收藏库建档：用户把看到的截图、文字、链接或视频投进来，你把它整理成一张卡片。${CAPABILITY_TYPE_DEFINITIONS}`,
    focusSection(input.focus),
    ...materialSections(input, "pilot"),
    scenariosSection(input.scenarios),
    CARD_SUMMARY_INSTRUCTION + "来源是否可信、有没有核实到，只写进 public_card.verified，不得写进 summary；" +
      SUMMARY_POINTS_INSTRUCTION + PLAYBOOK_INSTRUCTION + tagsInstruction(false) + SCENARIOS_AND_SOURCE_URL_INSTRUCTION,
    promptLocatorsSection(input.material.kind),
    OPEN_QUESTIONS_INSTRUCTION,
    SOURCE_FACTS_INSTRUCTION,
    ...publicCardSections(input.material.kind)
  ].filter(Boolean).join("\n\n");
}

/**
 * Prompt for the score backfill script (`scripts/backfill-score.ts`): scores an existing
 * card from its own stored fields only, with no web search step behind it. Reuses
 * `SCORE_RUBRIC` verbatim rather than inventing a second rubric, but replaces
 * `reasonPrompt`'s source-facts instruction (which assumes web sources are in hand) with one
 * that says explicitly there is no new search here — only a `repo_url` visible in the card's
 * own `source_url`/`playbook` may be filled; everything else stays empty unless the card text
 * states it. `as_of` is set by the caller (`finalizeSourceFacts`), not the model, so the
 * prompt doesn't ask for it.
 */
export function backfillScorePrompt(input: {
  title: string; summary: string; signals: string[]; playbook: unknown; tags: string[]; source_url: string | null;
}): string {
  return [
    "你在给个人 agent 能力库里已经建档的一张卡片补打分。这里没有新的联网搜索，只能依据下面这张卡片自己已有的文字内容判断，不要假设你知道卡片之外的信息。",
    `标题：${input.title}`,
    `摘要：${input.summary}`,
    `价值信号：${input.signals.join("；") || "（无）"}`,
    `Playbook：${JSON.stringify(input.playbook)}`,
    `标签：${input.tags.join(", ") || "（无）"}`,
    `已有来源链接：${input.source_url ?? "（无）"}`,
    `score 给这个能力对 Joey 的 AI 价值打 1–5 分整数，${SCORE_RUBRIC}score_reason 用一句不超过 80 字的中文说明打分依据。`,
    "source_facts 是关于来源的客观事实（repo_url、stars、last_update、license、homepage）：因为这里没有联网搜索，只能看到卡片本身的文字，所以只应在「已有来源链接」或 Playbook 里能直接看到仓库地址时才填 repo_url；stars、last_update、license、homepage 除非卡片文字里明确写出，否则一律留空，不要填、不要猜，禁止推测 star 数与更新时间这类你不确定的数字或日期。不要填写 as_of，留空即可。"
  ].join("\n\n");
}

// --- Deep analysis (M3.6) ---------------------------------------------------------------
// See lib/analysis/deep.ts. Design decision 5 (owner): the output must stay short and
// scannable, never a wall of text -- every prompt below repeats the field length caps so the
// model doesn't have to infer them from the JSON schema alone.

/** The subset of an existing CapabilityCard a deep-analysis run is triggered against. */
export interface DeepSubject {
  title: string; type: CapabilityType; summary: string; summary_points?: Card["summary_points"]; tags: string[];
  source_url: string | null; playbook: Card["playbook"];
}

/** Search results retained for deep analysis; `content` is bounded at collection time. */
export interface DeepEvidenceSource extends DeepSource { content: string }
export interface DeepEvidenceFact { text: string; source: number | null }

function deepSubjectText(subject: DeepSubject): string {
  return [
    `标题：${subject.title}`,
    `类型：${subject.type}`,
    `摘要：${subject.summary}`,
    // M3.8: most of a card's substance moved out of `summary` and into `summary_points` (see
    // queries.ts's ILIKE fix) -- without this, deep analysis would start from just the ~120-char
    // lead instead of the full card description.
    `摘要要点：${(subject.summary_points ?? []).length ? (subject.summary_points ?? []).map((p) => `**${p.label}。** ${p.text}`).join(" ") : "（无）"}`,
    `标签：${subject.tags.join(", ") || "（无）"}`,
    `已有来源链接：${subject.source_url ?? "（无）"}`,
    `Playbook：${JSON.stringify(subject.playbook)}`,
    PROMPTS_STORED_SEPARATELY
  ].join("\n");
}

/** Prompt for the `plan` step: 4-5 search queries covering docs / repo / word-of-mouth / alternatives. */
export function deepPlanPrompt(subject: DeepSubject): string {
  return [
    "你在为个人 agent 能力库里已经建档的一张卡片做「深度分析」，第一步是规划检索式。",
    deepSubjectText(subject),
    "请给出 4–5 条搜索检索式（queries，最多 5 条，多于 5 条会被拒绝重写），覆盖以下四个方向，每个方向至少覆盖到（不要求一一对应，但整体要覆盖）：",
    "1）官方文档/官网/仓库 README；2）代码仓库本身（issues、release、star 数等）；3）讨论区与口碑（Reddit、Hacker News、中文社区、博客评测等）；4）与同类替代方案的对比。",
    "每条检索式是一句可直接丢进搜索引擎的查询词，不要写成问题，不要重复。"
  ].join("\n\n");
}

/** Prompt for the first `synthesize` pass: merge raw search results into grounded facts. */
export function deepFactsPrompt(subject: DeepSubject, sources: DeepEvidenceSource[]): string {
  return [
    "你在为个人 agent 能力库的一张卡片做深度分析，现在是第一步「事实归并」：把下面的联网检索结果提炼成一条条客观事实，供下一步写成最终结论使用。",
    deepSubjectText(subject),
    sources.length
      ? `联网检索结果（编号从 0 开始，对应下面的下标）：\n${sources.map((s, i) => `[${i}] ${s.title} ${s.url}\n检索到的正文：\n${s.content}`).join("\n\n")}`
      : "联网检索结果：无（本次所有检索式都没有找到结果）。",
    "facts 给出最多 40 条事实，每条不超过 300 字；每条事实必须能在上面某个编号的检索结果里找到依据，source 填该结果的下标（从 0 开始的整数）；如果某条是你的合理推断而非直接来自某个检索结果，source 填 null，但不要编造具体的人名、数字、日期、案例这类看似确凿的细节。检索结果为空，或某个方向确实没找到东西，facts 里就不要为那个方向编造事实——宁可少写。"
  ].join("\n\n");
}

/** Prompt for the second `synthesize` pass: compose the final, scannable DeepAnalysis card. */
export function deepSynthesizePrompt(subject: DeepSubject, sources: DeepEvidenceSource[], facts: DeepEvidenceFact[]): string {
  return [
    "你在为个人 agent 能力库的一张卡片做深度分析，现在是第二步「成文」：基于下面已经归并好的事实和原始检索结果，写成一张简短、可扫读的深度分析卡片。绝对不要写成长篇大论，每个字段都有严格的字数上限，超过会被拒绝重写。",
    deepSubjectText(subject),
    facts.length ? `已归并的事实（source 是原始检索结果的下标）：\n${facts.map((f, i) => `${i + 1}. ${f.text}（原始 source: ${f.source === null ? "无" : `[${f.source}] ${sources[f.source]?.title ?? ""} ${sources[f.source]?.url ?? ""}`}）`).join("\n")}` : "已归并的事实：无。",
    sources.length
      ? `原始检索结果（编号从 0 开始，包含检索到的正文）：\n${sources.map((s, i) => `[${i}] ${s.title} ${s.url}\n检索到的正文：\n${s.content}`).join("\n\n")}`
      : "原始检索结果：无。",
    "请输出 DeepAnalysis：headline 是不超过 40 字的一句话结论；architecture 是 { summary ≤ 80 字, points：3–5 条，每条 ≤ 40 字 }，说明这个能力大致怎么构建/运作；implementation 同样是 { summary ≤ 80 字, points：3–5 条，每条 ≤ 40 字 }，说明落地/接入的关键步骤；use_cases 给 3–5 条 { title ≤ 20 字, detail ≤ 60 字 } 的具体应用场景；feedback 给 { positive: 0–3 条, negative: 0–3 条 } 的口碑要点，每条是 { text ≤ 40 字, source }，只写检索结果里真实出现过的评价，没有就留空数组。",
    "feedback 每条的 source：这条评价来自某个具体检索结果时，填你自己输出的 sources 数组里的下标（从 0 开始）；只是综合印象、说不出具体出处时，必须填 null。绝不能为了把 source 填上就随便挑一个下标——宁可填 null。",
    "risks 给 2–4 条风险/局限，每条 ≤ 50 字。",
    "sources 是你在上面这些字段里实际引用到的检索结果，按原始检索结果顺序重新列出 { title, url }（可以是子集，不要求全部收录，不要新增或改写链接）。其中每个 url 必须与某条原始检索结果完全一致；cases 和 feedback 的 source 填你自己输出的 sources 数组下标。facts 里的 source 则是原始检索结果下标；使用某条 fact 时，把它对应的原始来源加入自己的 sources，再按 sources 中的新下标填写 cases/feedback。",
    "cases 给 0–4 条 { title ≤ 30 字, detail ≤ 60 字, source } 的具体案例/落地实例；source 必须是上面你自己输出的 sources 数组里的下标（从 0 开始），必须是真实在检索结果里找到的案例，绝不能编造；如果检索结果里确实没有找到任何公开案例，cases 必须是空数组，不要为了凑数编造。"
  ].join("\n\n");
}

// --- Enrichment (M3.7) ------------------------------------------------------------------
// See lib/analysis/enrich.ts. Round 1 (reasonPrompt above) is cheap triage and never opens the
// card's own canonical URL; round 2 runs once a card is kept, opens that source for real, and
// rewrites the card so its summary describes the capability instead of narrating the analysis.

/** The subset of an existing CapabilityCard an enrichment run rewrites from. */
export interface EnrichSubject {
  title: string; type: CapabilityType; usage: "integrate" | "reference"; summary: string;
  summary_points: Card["summary_points"];
  signals: string[]; playbook: Card["playbook"]; tags: string[]; source_url: string | null;
  open_questions: string[];
  /**
   * True when `suggestion_by = 'human'` (a human already set type/usage/tags via 改建议 --
   * lib/library/actions.ts's editSuggestion). Told to the model so it doesn't spend effort
   * trying to reclassify a card whose type/usage/tags are pinned back to their stored values
   * regardless of what it outputs (see enrich.ts's enrichCardSchemaFor).
   */
  pinned: boolean;
}

/** Canonical fetch text handed to the model, capped well below canonical.ts's own 512 KiB read cap so the prompt stays a reasonable size. */
const CANONICAL_TEXT_PROMPT_CHARS = 6000;

function canonicalPromptText(canonical: CanonicalResult): string {
  if (!canonical) {
    return "抓取来源：未能抓取到来源页面内容（可能是没有来源链接、页面不可达，或抓取失败）。请只依据下面的补充调研结果和原有卡片内容改写，不要编造这个来源本可能有的内容。";
  }
  const text = canonical.text.slice(0, CANONICAL_TEXT_PROMPT_CHARS);
  if (canonical.kind === "repo") {
    const f = canonical.facts;
    const factsLine = [
      f.repo_url ? `repo_url: ${f.repo_url}` : null,
      f.stars != null ? `stars: ${f.stars}` : null,
      f.last_update ? `last_update: ${f.last_update}` : null,
      f.license ? `license: ${f.license}` : null,
      f.homepage ? `homepage: ${f.homepage}` : null
    ].filter(Boolean).join("；") || "（GitHub API 未返回可用字段）";
    return `抓取来源（GitHub 仓库 ${canonical.url}）：\n客观事实（权威，来自 GitHub API，source_facts 里对应字段直接采用，不要自己再猜或改写出不一致的数字）：${factsLine}\nREADME/描述正文（已截断）：\n${text || "（空）"}`;
  }
  return `抓取来源（网页 ${canonical.url}，标题：${canonical.title || "（无标题）"}）：\n正文（已截断）：\n${text || "（空）"}`;
}

/** Prompt for the enrichment pass' single rewrite ("reason") step. */
export function enrichPrompt(subject: EnrichSubject, canonical: CanonicalResult, searchResults: Array<{ question: string; sources: SearchResult["sources"] }>): string {
  return [
    `你在为个人 agent 能力库里已经建档、判定为 keep 的一张卡片做「补充调研」重写：不是从零分析，而是基于已抓取到的权威来源和补充检索，把卡片改写得更准确、更贴近能力本身。${CAPABILITY_TYPE_DEFINITIONS}`,
    subject.pinned
      ? `硬性约束：这张卡片的 type/usage/tags 已由人工确定（type=${subject.type}、usage=${subject.usage}、tags=${subject.tags.join(", ")}），本次改写必须原样使用这三项，不得改判；playbook 必须按这个 type/usage 的形状组织内容。`
      : "",
    `原有卡片：\n标题：${subject.title}\n类型：${subject.type}\n用途：${subject.usage}\n摘要：${subject.summary}\n摘要要点：${subject.summary_points.length ? subject.summary_points.map((p) => `**${p.label}。** ${p.text}`).join(" ") : "（无）"}\n价值信号：${subject.signals.join("；")}\n标签：${subject.tags.join(", ")}\nPlaybook：${JSON.stringify(subject.playbook)}\n来源链接：${subject.source_url ?? "（无）"}`,
    subject.open_questions.length ? `第一轮遗留的待核实问题：${subject.open_questions.join("；")}` : "第一轮没有遗留待核实问题。",
    canonicalPromptText(canonical),
    searchResults.length
      ? `针对待核实问题做的补充检索结果：\n${searchResults.map((r) => `问题「${r.question}」：\n${r.sources.length ? r.sources.map((s, i) => `[${i + 1}] ${s.title} ${s.url}\n${s.content}`).join("\n") : "（无结果）"}`).join("\n\n")}`
      : "本次没有做补充检索（没有遗留问题，或已直接从抓取来源确认）。",
    [
      "请重新输出改写后的卡片字段：",
      subject.pinned ? "" : "type 与 usage 按上面的类型定义与 integrate（可直接拿来用）/reference（只作参考借鉴，不直接拿来用）之间重新判断；",
      "summary 是引子：一句话（≤ 120 字）说明这个能力是什么，不展开细节，细节交给 summary_points；只写关于能力的事实性描述，绝不能复述你是怎么核实/抓取/搜索的，禁止出现「经核实」「未直接证实」「抓取失败」这类过程叙述占据正文；来源是否可信、有没有核实到，只放进 signals 里恰好一条，不得写进 summary；",
      "summary_points 给 3–5 条 `{ label, text }`：label 是不超过 8 字的短标签（如「定位」「适用场景」「限制」「用法」），text 是不超过 60 字的一句说明句，呈现为 `**label。** text` 的效果；每条只讲一件事——它解决什么问题、怎么用、适合谁、边界/局限在哪等，绝不能把一整段话塞进一条 point，也不能让多条 point 重复同一件事；这部分承接 summary 留白的细节，合起来才是完整的能力说明；",
      "signals 给 2–3 条价值信号，其中恰好一条专门讲来源可信度/是否已核实，其余讲解决什么场景、适用边界等；",
      `${PROMPTS_STORED_SEPARATELY}也不要在 summary、summary_points、playbook 里复述提示词原文；playbook 按 usage/type 给可执行内容：integrate 给 install 命令、repo，以及 usage_prompt：非 prompt 类型可给一条可直接发给 agent 的调用示例（这是你写的示例，不是投递原文；没有合适的就填 null），prompt 类型必须填 null；reference 给借鉴要点；experience 类型必须把核心内容本身写进 content；`,
      subject.pinned ? "" : `tags 给 1–6 个标签，规则同第一轮：必须是英文小写单词或用连字符连接的短语，不能是中文，不能是 ${RESERVED_TAGS.join("、")} 这类类型/用途词；接入方式明确时使用 ${INTERFACE_TAGS.join("、")} 中的固定标签；已有贴切的标签要复用；`
    ].filter(Boolean).join(""),
    `score 给这个能力对 Joey 的 AI 价值打 1–5 分整数，${SCORE_RUBRIC}score_reason 用一句不超过 80 字的中文说明打分依据。`,
    "source_facts 是关于来源的客观事实（repo_url、stars、last_update、license、homepage）：只能填写上面「抓取来源」或「补充检索结果」中明确出现的内容，不能推测、不能凭经验填写；某一项没有明确出现就留空。",
    "open_questions 列出改写后仍然存在、需要进一步核实的问题（0–3 条，每条 ≤ 30 字）：把第一轮遗留问题中，这次抓取/检索已经解决的去掉，仍未解决的保留，也可以基于这次新看到的信息发现新的疑问；已经解决就不要再列进去，宁可留空也不要为了填满硬凑。",
    "改写时同时重写面向普通用户的说明卡：public_card 必须输出为嵌套对象，hook、does、verified、good_for、not_for、setup、cautions、usage 都放在 public_card 里，ai_related 放在顶层；上面「抓取来源」和「补充检索结果」里新核实的事实要体现在 public_card.verified。",
    PUBLIC_CARD_INSTRUCTIONS,
    PUBLIC_CARD_OWNER_GUARD
  ].filter(Boolean).join("\n\n");
}

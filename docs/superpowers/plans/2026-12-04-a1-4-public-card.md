# A1-4 大众版卡片：档案字段、提示词分角色、Telegram 与网页展示 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 分析时多产出一组写给大众看的「档案字段」和 `ai_related` 判定；试点用自己的提示词（不按 Joey 口味、不带个人库上下文），与 AI 无关的投递不入库；试点卡只显示档案字段，owner 的 Telegram 卡和网页详情把档案字段放在最上面，旧卡照旧。

**Architecture:** 档案字段是一个 JSON 对象 `public_card`（`publicCardSchema`）。reason 步骤的输出里新增 `public_card` 和 `ai_related`。试点的新档案把它写进已有的 `entities.card`（jsonb，目前恒为 `{}`），不需要改表；owner 的卡新增一列 `capabilities.public_card`（迁移 019，只加列），owner 卡建档案 / 同步档案时把它复制到 `entities.card`。提示词拆成共用片段 + owner 版 `reasonPrompt` + 试点版 `pilotReasonPrompt`；试点用只含档案相关字段的 schema。展示层用一个共享的 Telegram HTML 渲染函数和一个网页组件，没有 `public_card` 的卡走原来的布局。

**Tech Stack:** TypeScript、zod 4、node-postgres、Next.js 16（app router，服务端组件）、vitest（假 pool / 假模型）。

**Spec:** `docs/superpowers/specs/2026-12-04-a1-telegram-pilot-design.md` 第 4 节、第 3 节的 `ai_related`；Linear AJ-1638。

## Global Constraints

- 测试不连真实数据库，也不调用真实模型或真实 Telegram。沿用各模块现有的假 pool / 假 call 写法。
- 只新增一个迁移 `lib/db/migrations/019_public_card.sql`，只加列，不改、不删现有结构。
- 旧卡不回填新字段。没有 `public_card` 的卡（owner 卡的列为 NULL；档案的 `card` 为 `{}` 或不含 `public_card` 字段时）按现有布局显示，现有测试的期望输出不变。
- owner 的现有行为不变：裁决、评分、重叠、标签、场景、enrich、review、deep、保留 / 丢弃按钮、推送、MCP。
- 试点路径不读 `capabilities`，不把 owner 库的任何内容送进模型；`pilotReasonPrompt` 的文本里不能出现 `Joey`、`SCORE_RUBRIC` 的内容、「库内」「重叠」字样。
- 写进 `entities.card` 的内容要过 `scrubDeep`（与 `pilot.ts`、`link-owner.ts` 现有做法一致），档案字段只写与「这个东西本身」有关的事实。
- 用户可见文案用中文，简短、口语化。Telegram 文本是 `parse_mode: HTML`，所有动态内容都要 `escapeHtml`。
- 完成标准：`npm run typecheck`、`npm run lint`、`npx vitest run`、`npm run build` 全部通过（build 需要 APFS clone 的 `node_modules`，worktree 里已经是）。

## Rulings

- **R1 字段定义（`lib/analysis/card.ts` 的 `publicCardSchema`）。** 提示词里给的是写作目标，schema 上限留余量（沿用 `summaryPointSchema` 的理由）：
  - `hook`：string，提示词要求 ≤40 字，schema `min(1).max(60)`。
  - `does`：数组，每项 `{ trigger: string(1..40 提示 / 60 上限), result: string(1..40 / 60) }`，提示词要求恰好 3 条，schema `min(2).max(4)`。
  - `verified`：string 数组，每条一个可核实的事实（官方仓库或官网、维护状态、是否付费或要 API key、原文是否给出用法），提示词 ≤45 字 / schema 上限 90，`min(1).max(4)`。
  - `good_for` / `not_for`：string 数组，各 `min(1).max(3)`（提示词各 1–2 条），每条 ≤40 / 上限 60。
  - `setup`：`z.enum(["ready", "config"])`，显示为「装上即用」/「要配置」。
  - `cautions`：string 数组 `max(3)`，默认 `[]`，每条 ≤40 / 上限 60。
  - `usage`：数组 `max(6)`，默认 `[]`，每项 `{ kind: "install" | "prompt" | "step", text: string(1..500), basis: "source" | "inferred" }`。`basis` 必填：`source` 表示原文给出，`inferred` 表示模型推断。显示为「原文」/「推断」。
- **R2 `ai_related`。** reason 输出新增 `ai_related: boolean`。静态 `cardObjectSchema` 里 `public_card` 为 `publicCardSchema.nullable().default(null)`、`ai_related` 为 `z.boolean().default(true)`，这样现有 fixture、demo seed、enrich 的 `pick` 都不受影响；`cardSchemaFor`（真实 owner 运行）和新的 `pilotCardSchemaFor` 里两者都必填（`public_card` 不可为 null）。
- **R3 试点 schema。** `pilotCardSchemaFor(slugs)`：从 `cardObjectSchema` pick `title, type, summary, summary_points, usage, playbook, tags, source_url, scenarios, source_facts, open_questions, prompt_locators`，extend 必填的 `public_card`、`ai_related` 和按 slugs 收窄的 `scenarios`；跨字段校验只做 type/usage/playbook 一致性。把 `refineCard` 里这部分抽成 `refinePlaybook`，`refineCard` 调它再加 overlap 校验，行为不变。试点不产出 score、verdict、signals、overlap、confidence。
- **R4 提示词拆分。** `lib/analysis/prompts.ts` 里把 `reasonPrompt` 的共用部分抽成内部函数（角色与类型定义、原始输入 / 提取 / 视频说明 / 网页来源、场景列表、`prompt_locators`、`open_questions`、`source_facts`、新的档案字段说明 `PUBLIC_CARD_INSTRUCTIONS`）。`reasonPrompt` 的参数和现有输出文本保持不变，只在末尾加上档案字段说明和 `ai_related` 说明；新增 `pilotReasonPrompt({ material, extraction, sources, scenarios })`，不含 pinned、相似候选、已有标签、重叠、评分、裁决、signals。`PUBLIC_CARD_INSTRUCTIONS` 必须写明：
  - 读者是不懂技术的普通人，用大白话，不用行话；
  - `does` 按类型的写法：skill / plugin「你说……它做……」；tool / model「输入……得到……」；prompt「什么时候用 → 得到什么」；experience「情境 → 做法」；
  - `verified` 只写能从原始输入或网页来源核实的事实，查不到就不写，不许猜；
  - `usage` 每条必须标 `basis`：原始输入或来源里原样给出的才是 `source`，其余一律 `inferred`；
  - `ai_related`：内容与 AI（模型、agent、提示词、AI 工具或玩法）有关为 true，否则 false。
- **R5 与 AI 无关的试点投递。** `runPilotPipeline` 在 reason 之后，若 `ai_related === false`：不建档案、不建收藏、不记验证事件，抛出 `code: "NOT_AI_RELATED"` 的错误（加进 `lib/worker/tick.ts` 的 `RUN_ERROR_CODES`），run 以 failed 结束。这次 run 已经建过，照常计入当天限额（spec：限额按 run 计）。试点推送遇到这个错误码回 `PILOT_TEXT.notAiRelated`：「这条内容看起来和 AI 没什么关系，就不收藏了。」命中已有档案的投递不走 reason，不做这个判断。owner 路径只把 `ai_related` 存进 `public_card` 旁边，不据此改变任何行为。
- **R6 存储。** 
  - 试点新档案：`createEntity` 的 `content.card = { public_card, ai_related }`（scrub 后）。
  - owner 卡：迁移 019 `ALTER TABLE caphub_v2.capabilities ADD COLUMN public_card jsonb;`。`upsertCapability` 在 INSERT 和 ON CONFLICT 时都写 `public_card`（重跑覆盖，NULL 也覆盖）。存的是 `{ ...public_card, ai_related }`，即 `ai_related` 放进同一个对象里，读出时用 `publicCardSchema` 的扩展 `storedPublicCardSchema`（`publicCardSchema.extend({ ai_related: z.boolean().optional() })`）`safeParse`，解析失败当作没有。
  - 档案存法统一为 `entities.card.public_card`（同一个 stored 形状），owner 卡建档案（`linkOwnerCards` → `createEntity`）和 `syncEntityFromOwnerCard` 都把 scrub 后的 `public_card` 写进 `entities.card`（`card = jsonb_set(card, '{public_card}', …)` 或整体写 `{ public_card }`；owner 卡没有 `public_card` 时不动 `entities.card`）。
- **R7 读取入口。** 新增 `parseStoredPublicCard(value: unknown): StoredPublicCard | null`（放在 `card.ts`），所有读端只用它，不直接信任 jsonb。
- **R8 Telegram 展示。** 新文件 `lib/telegram/public-card-format.ts` 导出 `formatPublicCardHtml(card: StoredPublicCard): string`，顺序：hook（加粗）→「能帮你干什么」3 条 `trigger → result` →「验证结论」→「适合 / 不适合」→「上手成本：装上即用 / 要配置」→「注意」（有才显示）→「用法」每条前缀 `[原文]` / `[推断]`，`install` 和 `prompt` 类用 `<code>`。
  - 试点卡：有 `public_card` 时显示标题 + `formatPublicCardHtml` + 来源链接 + 原有两个按钮；没有时完全按现在的布局。`getMemberItemCard` 多选 `e.card`。
  - owner 卡（`lib/telegram/format.ts` 的 keep / discard / pending）：有 `public_card` 时在标题之后、现有内容之前插入 `formatPublicCardHtml` 的输出，其余不变；按钮不变。`notify.ts` 的 `CANDIDATE_COLUMNS` 和 `buildFormatInput`、`commands.ts` 的 `toDecidedCardInput`（若其查询能带上该列）都带上 `publicCard`。
  - 长度：Telegram 单条上限 4096。`formatPublicCardHtml` 自身按字段截断（每段最多 N 条已由 schema 限制，`usage` 的单条 `text` 在渲染时截到 300 字），整卡超过 3800 字时先丢 `usage`，再丢 `verified`，保证能发出。
- **R9 网页展示。** `lib/library/queries.ts` 的 `getCapabilityDetail` 返回 `publicCard: StoredPublicCard | null`（多选 `public_card` 列，经 `parseStoredPublicCard`）。新组件 `components/capability/public-card.tsx`（服务端组件，沿用现有 panel 样式和 CSS 变量，Paper Workbench 风格），在 `app/(chrome)/library/[id]/page.tsx` 的 `detail-main` 最前面、`app/mini/library/[id]/page.tsx` 的摘要面板之前渲染；`publicCard` 为 null 时不渲染任何东西。
- **R10 不做。** enrich 不重写 `public_card`；MCP 工具不暴露新字段；不回填旧卡；`/pilot` 看板属于 A1-5。

## Review Focus

1. 模型给出的 `usage` 没有标依据，或把推断的写成 `source`：schema 要求 `basis` 必填；提示词写清判定规则；渲染时每条都带标签。
2. 旧卡（`public_card` 为 NULL、`entities.card = {}`、或 jsonb 里是坏数据）：展示与现在完全相同，且不抛错。各展示任务都要有一个「没有 public_card」的测试断言原输出不变，和一个「坏数据」测试。
3. owner 库内容泄漏进试点提示词：`pilotReasonPrompt` 的测试断言不含 `Joey`、`库内`、`重叠`、评分标准文本。
4. 与 AI 无关的试点投递：不建档案 / 收藏 / 验证事件，run failed 且 `error_code = 'NOT_AI_RELATED'`，推送回专门文案。
5. 档案字段让 owner 的 Telegram 卡超长发不出去：长度保护的测试（构造一个各字段都打满的卡，断言输出 ≤ 4096）。

---

### Task 1: 档案字段 schema 与 `ai_related`

**Files:**
- Modify: `lib/analysis/card.ts`、`lib/analysis/scenarios.ts`、`lib/worker/tick.ts`
- Test: `lib/analysis/card.test.ts`、`lib/analysis/scenarios.test.ts`

**Interfaces:**
- Produces: `publicCardSchema`、`type PublicCard`、`storedPublicCardSchema`、`type StoredPublicCard`、`parseStoredPublicCard(value: unknown): StoredPublicCard | null`、`refinePlaybook(card, ctx)`（card.ts）；`cardObjectSchema` 新增 `public_card`（nullable default null）、`ai_related`（default true）；`cardSchemaFor` 把两者改为必填；`pilotCardSchemaFor(slugs: string[])` 与 `type PilotCard`（scenarios.ts）；`RUN_ERROR_CODES` 增加 `"NOT_AI_RELATED"`。

- [ ] **Step 1: 写失败的测试。** card.test.ts：`publicCardSchema` 接受一个完整样例；拒绝缺 `basis` 的 usage 项、`setup` 非枚举值、`does` 只有 1 条；`cardSchema.parse(valid)`（不含新字段）得到 `public_card: null, ai_related: true`；`parseStoredPublicCard` 对 `null`、`{}`、`{ hook: 1 }` 返回 null，对完整样例（带 `ai_related`）返回对象。scenarios.test.ts：`cardSchemaFor(["x"])` 拒绝缺 `public_card` 或缺 `ai_related` 的输出；`pilotCardSchemaFor(["x"])` 接受只有试点字段 + `public_card` + `ai_related` 的输出，并在输出里不产生 `score`、`overlap`；type=experience 配 integrate playbook 仍被拒。
- [ ] **Step 2: 运行确认失败**：`npx vitest run lib/analysis/card.test.ts lib/analysis/scenarios.test.ts`。
- [ ] **Step 3: 实现**（字段与上限按 R1/R2/R3）。注意 `z.toJSONSchema` 要能表示 `cardSchemaFor` 和 `pilotCardSchemaFor` 的结果（`runStructured` 会转换它们）：加一个测试对两者调用 `z.toJSONSchema` 不抛错。
- [ ] **Step 4: 运行确认通过**，再跑 `npx vitest run lib/analysis lib/seed lib/spike`、`npm run typecheck`。
- [ ] **Step 5: Commit** `feat(analysis): public card fields and ai_related in the card schema (AJ-1638)`

### Task 2: 提示词分成 owner 版和试点版

**Files:**
- Modify: `lib/analysis/prompts.ts`
- Test: `lib/analysis/prompts.test.ts`

**Interfaces:**
- Consumes: Task 1 的字段名。
- Produces: `PUBLIC_CARD_INSTRUCTIONS: string`、`pilotReasonPrompt(input: { material: Material; extraction: Extraction | null; sources: SearchResult["sources"]; scenarios: Scenario[] }): string`；`reasonPrompt` 签名不变。

- [ ] **Step 1: 写失败的测试。** `reasonPrompt` 现有测试全部保持通过；新增：`reasonPrompt` 输出包含 `PUBLIC_CARD_INSTRUCTIONS` 和 `ai_related`；`pilotReasonPrompt` 输出包含原始输入、提取、来源、场景列表、`PUBLIC_CARD_INSTRUCTIONS`、`ai_related`、`prompt_locators` 说明，且不包含 `Joey`、`库内`、`重叠`、`SCORE_RUBRIC` 文本、`suggested_verdict`、`score`；`PUBLIC_CARD_INSTRUCTIONS` 含四种类型的 `does` 写法和 `basis` 的判定规则（断言关键短语）。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**（R4）。共用片段抽成内部函数，两版共用，避免复制粘贴；`reasonPrompt` 现有文本除末尾追加外不变。
- [ ] **Step 4: 运行确认通过**：`npx vitest run lib/analysis`。
- [ ] **Step 5: Commit** `feat(analysis): split the reason prompt into owner and pilot versions (AJ-1638)`

### Task 3: owner 卡保存档案字段并同步到档案（含迁移 019）

**Files:**
- Create: `lib/db/migrations/019_public_card.sql`
- Modify: `lib/analysis/capabilities.ts`、`lib/entities/link-owner.ts`
- Test: `lib/analysis/capabilities.test.ts`、`lib/entities/link-owner.test.ts`、迁移若有清单测试一并更新

**Interfaces:**
- Consumes: `Card.public_card`、`Card.ai_related`、`parseStoredPublicCard`。
- Produces: `capabilities.public_card` 列；`entities.card.public_card`。

- [ ] **Step 1: 写失败的测试。** `upsertCapability` 的 SQL 参数里带上 `{ ...public_card, ai_related }`（public_card 为 null 时参数为 null），INSERT 和 ON CONFLICT 都写这一列；`linkOwnerCards` 新建档案时 `createEntity` 收到 `content.card = { public_card: <scrubbed> }`，owner 卡没有 `public_card` 时 `content.card` 为 `{}`；`syncEntityFromOwnerCard` 的 UPDATE 在有 `public_card` 时写 `card`，没有时不改 `card`。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**（R6）。迁移文件开头写中文注释说明用途，风格同 018。
- [ ] **Step 4: 运行确认通过**：`npx vitest run lib/analysis lib/entities lib/db`。
- [ ] **Step 5: Commit** `feat(entities): store the public card on owner cards and their entities (AJ-1638)`

### Task 4: 试点管线用试点提示词，过滤与 AI 无关的投递

**Files:**
- Modify: `lib/analysis/pilot.ts`、`lib/telegram/pilot-notify.ts`、`lib/telegram/pilot-format.ts`（新文案）
- Test: `lib/analysis/pilot.test.ts`、`lib/telegram/pilot-notify.test.ts`

**Interfaces:**
- Consumes: `pilotReasonPrompt`、`pilotCardSchemaFor`、`NOT_AI_RELATED`。
- Produces: `PILOT_TEXT.notAiRelated`；试点新档案的 `entities.card = { public_card: {...scrubbed, ai_related: true} }`。

- [ ] **Step 1: 写失败的测试。** 未命中时 reason 调用收到的 prompt 等于 `pilotReasonPrompt(...)` 的输出、schemaName 为 `pilot_card`；`createEntity` 收到的 `content.card.public_card` 是 scrub 后的档案字段；模型返回 `ai_related: false` 时抛出 `code === "NOT_AI_RELATED"`，且没有任何 `entities` / `member_items` / `verification_events` 写入；命中路径不调用 reason（现有测试保持）。pilot-notify：failed run 的 `errorCode === "NOT_AI_RELATED"` 时发送 `PILOT_TEXT.notAiRelated`。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**（R3、R5、R6）。试点 card 不再有 `card.scenarios` 以外的 owner 字段，`embeddingText` 的入参照旧取 title、summary、summary_points、tags、场景标签。
- [ ] **Step 4: 运行确认通过**：`npx vitest run lib/analysis lib/telegram lib/worker`。
- [ ] **Step 5: Commit** `feat(pilot): pilot prompt, public card on new entities, skip non-AI captures (AJ-1638)`

### Task 5: Telegram 展示档案字段

**Files:**
- Create: `lib/telegram/public-card-format.ts`、`lib/telegram/public-card-format.test.ts`
- Modify: `lib/telegram/pilot-format.ts`、`lib/members/items.ts`（`getMemberItemCard` 多选 `e.card`，`MemberItemCard` 增加 `publicCard: StoredPublicCard | null`）、`lib/telegram/format.ts`、`lib/telegram/notify.ts`、必要时 `lib/telegram/commands.ts` / `lib/library/queries.ts` 的 pending 行
- Test: `lib/telegram/pilot-format.test.ts`、`lib/telegram/format.test.ts`、`lib/telegram/notify.test.ts`、`lib/members/items.test.ts`

**Interfaces:**
- Consumes: `parseStoredPublicCard`、`StoredPublicCard`。
- Produces: `formatPublicCardHtml(card: StoredPublicCard): string`；`PilotCardInput.publicCard?: StoredPublicCard | null`；`DecidedCardInput.publicCard?: StoredPublicCard | null`。

- [ ] **Step 1: 写失败的测试。** `formatPublicCardHtml`：顺序与标签（R8），`usage` 每条带「原文」或「推断」，动态文本被转义（含 `<script>` 的 hook），`cautions` 为空时不出现「注意」。试点卡：有 publicCard 时含 hook、「能帮你干什么」，不含 summary_points；没有时输出与现有测试完全一致。owner 卡 keep / discard / pending：有 publicCard 时它出现在标题之后、原有内容之前，按钮不变；没有时输出不变。长度：各字段打满（usage 6 条每条 500 字）时 owner pending 卡和试点卡的文本长度 ≤ 4096。坏 jsonb（`{ hook: 1 }`）当作没有。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**（R7、R8）。
- [ ] **Step 4: 运行确认通过**：`npx vitest run lib/telegram lib/members`。
- [ ] **Step 5: Commit** `feat(telegram): show the public card on pilot and owner cards (AJ-1638)`

### Task 6: 网页详情页展示档案字段

**Files:**
- Create: `components/capability/public-card.tsx`（及其测试，沿用 `components/capability` 现有测试写法）
- Modify: `lib/library/queries.ts`（`getCapabilityDetail` → `publicCard`）、`app/(chrome)/library/[id]/page.tsx`、`app/mini/library/[id]/page.tsx`、必要的 CSS（沿用现有 panel 类和变量，若需新类放进现有样式文件）
- Test: 组件测试、`lib/library/queries.test.ts`（若有 detail 测试）

**Interfaces:**
- Consumes: `StoredPublicCard`、`parseStoredPublicCard`。
- Produces: `<PublicCard card={...} />`。

- [ ] **Step 1: 写失败的测试。** 组件渲染 hook、三条 does、验证结论、适合 / 不适合、上手成本文字、注意（有才显示）、用法每条的「原文」/「推断」标签；`getCapabilityDetail` 对 NULL 和坏数据返回 `publicCard: null`。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现**（R9）。先读 `node_modules/next/dist/docs/` 里与服务端组件相关的页面，确认写法。
- [ ] **Step 4: 运行确认通过**：`npx vitest run components lib/library app`，`npm run build`。
- [ ] **Step 5: Commit** `feat(web): public card panel on the capability detail pages (AJ-1638)`

### Task 7: 真实环境人工检查（controller 执行，不派实现者）

- [ ] 建临时 Neon branch 和临时角色，在临时 branch 上跑迁移 019。
- [ ] 用测试 bot 以 pilot 身份投至少 5 张真实截图（含一张与 AI 无关的），owner 身份投 1 张；查 `entities.card`、`capabilities.public_card`，检查每条 `usage` 都有 `basis`、措辞是否让不懂技术的人看得懂；本地起 web 看 owner 卡详情页的档案字段面板（localhost）。
- [ ] 结果写进 PR；临时 branch 用完后按规则删除（需 Owner 确认）。
- [ ] 合并前：Owner 确认后用 owner 连接串在生产跑迁移 019，再合并。

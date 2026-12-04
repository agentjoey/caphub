# A1-2 投递流程：识别 → 匹配档案 → 命中复用 / 未命中完整分析 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让试点成员的投递走「完全相同 → 识别 → 锚点 / 向量匹配 → 命中复用，未命中完整分析」，owner 的卡片持续挂到共享档案上，并提供纠错、验证事件、来源事实刷新和档案生命周期。

**Architecture:** 投递仍然统一进 `analysis_runs` 队列。worker 领到 run 后按投递的 `member_id` 分流：owner 走现有 `runPipeline`，不做改动；试点成员走新的 `runPilotPipeline`。owner 卡在 embed tick 写入 embedding 后挂到档案：先按锚点匹配，再按卡片之间的向量相似度匹配，都没命中就新建档案。匹配只考虑仍然有效的档案，也就是还有存活的 owner 卡或存活的成员收藏。

**Tech Stack:** Next.js 16 / TypeScript、node-postgres、pgvector、vitest（测试用假的 pool，不连数据库）。

**Spec:** `docs/superpowers/specs/2026-12-04-a1-telegram-pilot-design.md` 第 2 节；Linear AJ-1636，包括它评论里 A1-1 转过来的事项。

## Global Constraints

- 测试不连真实数据库，也不调用真实模型。沿用各模块现有的假 pool 和假 provider 写法。
- 迁移编号是 `018`，只做加法，不删除或修改现有约束。新表要按 017 的写法给 `caphub_v2_app` 授权。
- 新 id 用 `newId`，前缀限定为 `"cap" | "run" | "cab" | "mem" | "itm" | "ent"`。不新增前缀。
- 试点路径的任何 SQL 都不能读 `capabilities` 表，也不能读别的成员的 `member_items`；送进模型的提示词不能带 owner 库里的内容，包括相似卡、标签、序号和重叠候选。
- owner 现有的流程、提示词、Telegram 推送和网页展示，行为都不能变。
- 只有完全相同的输入（同一个 `dedupe_key`）才在不调用模型的情况下复用档案。
- 阈值放在 config 里：`ENTITY_MATCH_DOC_THRESHOLD`，默认 `0.96`；`ENTITY_MATCH_QUERY_THRESHOLD`，默认不设。不设时，试点投递不做向量匹配。
- typecheck、lint、test、build 都要通过。

## Rulings

- **R1 owner 照常走完整分析。** owner 的个人化内容（裁决、评分、重叠关系）本来就需要 reason 这一步，所以 owner 投递不走「命中就跳过分析」，成本和现在一样。挂档案放在 embed tick 里做，这时卡片已经有 embedding，可以和档案做卡片对卡片的比较。这样以后新增的 owner 卡会自动挂上档案，不用再手动跑回填。
- **R2 卡片对卡片的阈值取 0.96。** 2026-12-04 在库里实测：同一档案内的 18 对卡片，相似度中位数 0.974；每张卡与其他档案最接近的卡，最高 0.978。高于 0.94 的跨档案组合只有 4 对，其中 3 对是锚点没认出来的真重复（dsh-oil-creator、MotMark、unslop），剩下 1 对是 0.959 的同系列 Midjourney 提示词。所以取 0.96，代价是同系列的提示词仍然分开建档。
- **R3 试点的向量匹配先关着。** 试点这边比较的是识别文本的 query embedding 和档案的 document embedding，两者不对称，不能沿用 R2 的数字。Task 7 的校准脚本需要 Gemini key，由 Owner 在本机运行，把结果写进 PR 后再设置 `ENTITY_MATCH_QUERY_THRESHOLD`。在那之前，试点投递只做完全相同匹配和锚点匹配。
- **R4 试点投递没命中时的处理。** 走 vision、search、reason 三步，但 reason 不给 owner 的相似卡、标签和重叠候选，也不做 enrich。档案字段按现有卡片 schema 映射，大众版字段由 A1-4 负责。
- **R5 来源事实的刷新。** 投递命中档案，且档案的 `facts_refreshed_at` 为空或超过 30 天、`source_url` 不为空时，在本次结果写入提交之后调用 `fetchCanonical` 刷新。这一步不调用模型，超时 10 秒，失败只记日志。刷新内容合并进 `entities.source_facts`，并更新 `facts_refreshed_at`。
- **R6 纠错（「不是这个」）。** 记录一条误匹配，然后给这次投递排一个强制重跑的 run。强制重跑跳过完全相同匹配和向量匹配，锚点即使指向被否定的档案也不采用，最后把收藏和验证事件改挂到新档案上。
- **R7 验证事件每次投递一条**（`UNIQUE (capture_id)`），owner 和试点成员都记。纠错时改写这一条，不新增。

## Review Focus

1. 两个成员先后投同一张图：第二个人不触发任何模型调用，直接得到同一份档案，也不会因此看到第一个人的收藏。
2. 档案的 owner 卡已被删除、且没有成员收藏时，不能再被匹配到；retention 会清掉这种孤儿档案。
3. 成员删掉收藏后再投同一张图，收藏能恢复，不会报错，也不会返回 `undefined`。
4. 被否定的档案在强制重跑后不会再挂回来，哪怕新的分析结果仍然带着它的锚点。
5. owner 的待 Review 汇总、失败提醒、网页最近投递和图片接口里，都不出现试点成员的投递。

---

### Task 1: 迁移 018 和匹配阈值配置

**Files:**
- Create: `lib/db/migrations/018_matching.sql`
- Modify: `lib/config.ts`，`lib/config.test.ts`
- Test: `lib/db/migrate.test.ts`（如果它会列举迁移文件）

**Interfaces — Produces:**
- `member_items`：
  - `match_method text NOT NULL DEFAULT 'new' CHECK (match_method IN ('exact','anchor','vector','new'))`
  - `match_score real`
- `verification_events`：
  - `UNIQUE (capture_id)`
  - `capture_id` 的外键改为 `ON DELETE CASCADE`。只是给外键加 cascade，属于放宽约束。
  - `entity_id` 外键加 `ON DELETE CASCADE`。
- `analysis_runs`：
  - `force_new boolean NOT NULL DEFAULT false`
  - `reject_entity_id text`
- 新表 `entity_mismatches`：
  - `id bigserial PK`
  - `member_id` FK → members
  - `capture_id` FK → captures，`ON DELETE CASCADE`
  - `rejected_entity_id text NOT NULL`（不加外键，档案可能已经被清掉）
  - `method text NOT NULL`
  - `score real`
  - `resolved_entity_id text`
  - `at timestamptz NOT NULL DEFAULT now()`
  - 授权给 `caphub_v2_app`，序列也要授权。
- `Config.entityMatchDocThreshold: number`，默认 0.96。
- `Config.entityMatchQueryThreshold: number | null`，默认 null。
- 两个阈值都限定在 [0, 1]，超出范围时 `loadConfig` 抛错。

- [ ] 写配置测试：默认值，读取 `ENTITY_MATCH_DOC_THRESHOLD=0.9`、`ENTITY_MATCH_QUERY_THRESHOLD=0.8`，`1.5` 应抛错。
- [ ] 实现配置项。
- [ ] 写迁移文件。改外键时先 `DROP CONSTRAINT` 再 `ADD CONSTRAINT`，约束名从 017 推出来（`verification_events_capture_id_fkey`、`verification_events_entity_id_fkey`）。全部放在一个事务里，这和现有迁移的执行方式一致。
- [ ] 运行 `npm run typecheck && npx vitest run lib/config.test.ts lib/db`，然后提交。

### Task 2: 隔离修补（A1-1 转过来的事项）

**Files:** `lib/members/items.ts`、`lib/captures/captures.ts`（只改 `listRecentCaptures`）、`lib/telegram/notify.ts`、`lib/objects/serve.ts`、`lib/members/members.ts`、`scripts/worker.ts`（只改 `ensureOwnerTelegramId` 的调用），以及它们各自的测试。

**Interfaces — Produces:**
- `saveMemberItem(pool, memberId, { entityId, captureId, method, score? })` 返回 `Promise<MemberItem | null>`。
  - 用 `ON CONFLICT (capture_id) DO UPDATE SET deleted_at = NULL, entity_id = excluded.entity_id, match_method = excluded.match_method, match_score = excluded.match_score WHERE member_items.member_id = excluded.member_id`，再加一个 `EXISTS` 条件，校验这条投递确实属于该成员（`captures.member_id = $1`）。
  - 投递不属于该成员时返回 null。
  - 同一成员、同一档案已经有另一条存活收藏时，返回已有的那条，不报错。
- `listRecentCaptures` 只返回 `member_id = 'mem_owner'` 的投递。
- `notify.ts` 里 `selectCandidates`、`selectFailedCaptureRuns`、`selectDeepRuns` 三个查询都加 `c.member_id = 'mem_owner'`。用 `OWNER_MEMBER_ID` 参数传入，不要写死字符串。
- `handleObjectRequest` 处理原图和缩略图时，只在存在 owner 的投递引用这个 key 时才返回图片，否则返回 404。
- worker 启动时 `ensureOwnerTelegramId` 抛错只记日志，不让启动失败。
- 时间字段的类型标注改成 `Date`，涉及 members 和 member items。

- [ ] 每一项先写失败的测试：
  - 别的成员的投递：`saveMemberItem` 返回 null。
  - 收藏删除后再保存：能恢复。
  - 同一档案已有存活收藏：返回已有那条。
  - 三个 notify 查询的 SQL 都带上 owner 条件。
  - `serve.ts` 对没有 owner 投递引用的 key 返回 404。
- [ ] 实现，跑相关测试，然后提交。

### Task 3: 匹配模块 `lib/entities/match.ts`

**Files:** Create `lib/entities/match.ts`、`lib/entities/match.test.ts`；Modify `lib/entities/entities.ts`（如有需要）。

**Interfaces — Produces:**
- `LIVE_ENTITY_SQL`：一个 SQL 片段字符串，表示档案 `e` 有存活的 owner 卡（`capabilities.deleted_at IS NULL`）或者有存活的成员收藏。
- `matchExact(db, { dedupeKey, captureId })` 返回 `Promise<string | null>`：
  - 在别的投递里找 `dedupe_key` 相同、并且已经挂上有效档案的，不限成员；
  - 关联关系可以来自 `capabilities.entity_id`，也可以来自存活的 `member_items`；
  - 返回档案 id。
- `matchAnchors(db, anchors, { excludeEntityId? })` 返回 `Promise<string | null>`：
  - 和 `findEntityByAnchors` 一样按锚点顺序取第一个命中；
  - 只认有效档案，并跳过 `excludeEntityId`。
- `matchVector(db, embedding, threshold, { excludeEntityId? })` 返回 `Promise<{ entityId: string; score: number } | null>`：
  - 用 `1 - (embedding <=> $1::vector)` 取前 1 名的有效档案，分数不低于阈值才返回。
- `anchorsFromText(text)` 返回 `string[]`：
  - 先从文本里抽出 URL，以及形如 `github.com/owner/repo` 的片段；
  - 再用 `normalizeAnchorUrl` 规整，去重，保持原有顺序。
- `recordVerification(db, { memberId, entityId, captureId })`：按 `capture_id` 做 upsert；冲突时更新 `entity_id`、`member_id` 和 `at`。
- `weeklyVerifiers(db, entityId)` 返回 `Promise<Array<{ week: string; members: number }>>`：按 `date_trunc('week', at)` 分组，每组数 distinct 的 `member_id`。
- `scrubOwnerRefs(text)` 返回 `string`：
  - 去掉形如 `[A-Z]{3}-\d{4}` 的序号，连同它外面的括号（全角或半角都算）和前面多出来的空格；
  - 结构化字段里的字符串由调用方逐个处理。

- [ ] 写测试：
  - `anchorsFromText` 处理混在中文里的 URL；
  - `scrubOwnerRefs` 处理「与 SKL-0157 重叠」和「（TOL-0012）」两种写法；
  - 每个 SQL 函数用假 pool 断言 SQL 带上了有效档案条件和排除条件，并且参数传对；
  - `weeklyVerifiers` 返回的结果做了正确映射。
- [ ] 实现，跑测试，然后提交。

### Task 4: owner 卡在 embed tick 里挂档案

**Files:** Modify `lib/worker/embeddings.ts`、`lib/worker/embeddings.test.ts`；Create `lib/entities/link-owner.ts`、`lib/entities/link-owner.test.ts`。

**Interfaces:**
- 用到 Task 3 的 `matchAnchors`、`matchVector`、`recordVerification`、`scrubOwnerRefs`，以及 `createEntity`、`linkCapabilityToEntity`、`anchorsFromFacts`。
- 新增 `linkOwnerCards(db, { docThreshold, limit })` 返回 `Promise<number>`：
  - 选出 `entity_id IS NULL AND embedding IS NOT NULL AND deleted_at IS NULL` 的卡，最多 `limit` 张；
  - 每张卡在自己的事务里处理：
    1. 用 `anchorsFromFacts` 算锚点，然后 `matchAnchors`；
    2. 没命中，就用卡片 embedding 做 `matchVector`，阈值用 docThreshold；
    3. 还没命中，就新建档案：内容取自这张卡的共享字段，文本都过一遍 `scrubOwnerRefs`；embedding 直接在 SQL 里从卡片复制，和回填脚本的做法一样；
    4. 挂上档案，把锚点补进档案（`ON CONFLICT DO NOTHING`），再写验证事件（成员是 `mem_owner`，投递取卡片的 `capture_id`）。
  - 返回挂上的卡片数。
- 新增 `syncEntityFromOwnerCard(db, entityId)`：
  - 当这个档案「最新的存活且保留的 owner 卡」被更新时，把共享字段重新写回档案，并且过一遍 scrub；
  - 在 embed tick 给一张已挂档案的卡重算 embedding 后调用。
- `runEmbedTick` 在处理完 embedding 之后调用 `linkOwnerCards(limit = BATCH_SIZE)`，失败只记日志，不改变 tick 的返回值。

- [ ] 写测试：
  - 锚点命中时不新建档案；
  - 锚点没命中、向量 0.97 命中；
  - 向量 0.95 不命中，于是新建档案；
  - 新建档案的文本里没有序号；
  - 写了验证事件；
  - 卡片重算 embedding 后会同步档案。
- [ ] 实现，跑测试，然后提交。

### Task 5: 试点管线和 worker 分流

**Files:**
- Create：`lib/analysis/pilot.ts`、`lib/analysis/pilot.test.ts`
- Modify：
  - `lib/analysis/pipeline.ts`：把读投递和素材、vision 提取这两段抽成可以共用的函数，owner 的行为不变；
  - `scripts/worker.ts`：分流；
  - `lib/captures/captures.ts`：移除临时拦截，并补测试；
  - `lib/worker/pipelines.ts`：如果需要的话。

**Interfaces — Produces:**
- `runPilotPipeline(deps: PipelineDeps & { queryThreshold: number | null }, lease: Lease, signal)` 返回 `Promise<{ entityId: string; itemId: string; method: "exact" | "anchor" | "vector" | "new" }>`。
- 处理流程：
  1. 读取投递，包括 `member_id` 和 `dedupe_key`，以及这条 run 的 `force_new` 和 `reject_entity_id`。
  2. 不是 `force_new` 时，先做 `matchExact`。命中就跳到第 6 步，不调用任何模型。
  3. 识别：
     - 准备素材。
     - 图片调用 vision，得到 extraction。视频只取 URL，不调用 Gemini。
     - 锚点 = `anchorsFromText`，输入依次是投递的 url、文字、`extraction.source_hints`、`extraction.visible_text`，结果去重。
  4. 用 `matchAnchors` 匹配，排除 `reject_entity_id`。
  5. 没有 `force_new`、`queryThreshold` 不为 null，并且识别文本（`extraction.what`，或者文字、URL 本身）不为空时，先 `embedQuery`，再 `matchVector`。
  6. 命中后，在一个 lease 事务里：
     - `saveMemberItem`，带上 method 和 score；
     - `recordVerification`。
     - 提交之后按 R5 刷新来源事实。
  7. 没命中：
     - 用已有的 extraction 走 search 和 reason。`reasonPrompt` 传 `similar: []`、`existingTags: []`，`cardSchemaFor` 的重叠候选传空；
     - `collectPrompts`；
     - 新建档案，内容来自卡片的共享字段，文本都过一遍 `scrubOwnerRefs`；锚点 = 识别出的锚点加上 `anchorsFromFacts`；embedding 用 `embeddingText` 生成后调用 document 类型的 embed，失败时留 null；
     - 收藏的 method 记 `new`，写验证事件。
  8. 是 `force_new` 时：
     - 把投递原来的收藏改挂到新档案（`saveMemberItem` 的 upsert 会改写 `entity_id`）；
     - 更新 `entity_mismatches.resolved_entity_id`。
- 在 `PipelineDeps` 上新增可选的 `embedDocument`，用于新档案的 embedding。`createPipelineDeps` 用 Gemini document embed 实现；没有 key 时返回 null。
- worker 的 analysis tick 根据投递的 `member_id` 选 `runPipeline` 或 `runPilotPipeline`。`queryThreshold` 取自 `config.entityMatchQueryThreshold`。
- `submitCapture` 移除拦截后，非 owner 的投递正常入库并排队。

- [ ] 写测试，用 mock 断言调用了哪些 provider：
  - 完全相同时，vision、search、reason、embed 都没被调用；
  - 锚点命中时只调用了 vision，search 和 reason 没调用；
  - 设了阈值、向量命中时，search 和 reason 没调用；
  - 没命中时三者都调用了，并且 reason 提示词里没有「SKL-」，也没有相似卡段落；
  - 阈值为 null 时不调用 embedQuery；
  - `force_new` 时跳过完全相同匹配，排除被否定的档案，并改挂收藏；
  - 来源事实过期时调用 `fetchCanonical`，它失败了也不影响结果；
  - owner 投递仍然走 `runPipeline`（worker 分流的测试，如果有现成的入口）。
- [ ] 实现，跑全部测试，然后提交。

### Task 6: 纠错 `rejectMatch`

**Files:** Create `lib/entities/reject.ts`、`lib/entities/reject.test.ts`。

**Interfaces — Produces:**
- `rejectMatch(pool, memberId, itemId)` 返回 `Promise<{ runId: string } | null>`。处理步骤：
  1. 在一个事务里读这条收藏，条件是 `member_id = memberId` 且未删除。读不到就返回 null。
  2. 写入 `entity_mismatches`：
     - `method` 和 `score` 取自这条收藏；
     - `rejected_entity_id` 是收藏当前挂的档案。
  3. 插入一条 analysis run：`force_new = true`，`reject_entity_id` 设为被否定的档案，`pipeline` 沿用该投递最近一次 run 的 pipeline。
     - 如果已经有活跃的 analysis run，冲突时什么也不做，返回已有的那条 run。
     - 这条 run 由 Task 5 处理。
- Telegram 按钮由 A1-3 接入，这里只提供函数。

- [ ] 写测试：
  - 别人的收藏返回 null；
  - 正常情况会写误匹配记录、插入 run，并且 run 带上了 `force_new` 和 `reject_entity_id`；
  - 已有活跃 run 时不重复插入。
- [ ] 实现，跑测试，然后提交。

### Task 7: 档案生命周期和校准脚本

**Files:**
- Modify：`lib/retention/retention.ts`，以及 `scripts/worker.ts` 中 retention 调用的那一行
- Create：`scripts/calibrate-entity-threshold.ts`，以及它的测试（只测纯函数）

**Interfaces — Produces:**
- `purgeOrphanEntities(pool)` 返回 `Promise<number>`：
  - 删除 `capabilities` 和 `member_items` 里都没有引用的档案，被删的、未删的引用都算；
  - `entity_anchors` 和 `verification_events` 靠级联删除。
  - worker 在每次调用 `purgeDeletedCapabilities` 之后调用它。
- 校准脚本：
  - 只读数据库；
  - 需要 `DATABASE_URL` 和 `GEMINI_API_KEY`；
  - 默认最多 300 次 embed 调用。
- 输入数据：
  - 每张存活的 owner 卡，取它那次 analysis run 里 vision 这一步存下的 `output.what`；文字和链接类投递改用投递本身的文本或 URL。
  - 把这段文本做 query embed。
- 每张卡算两个分数：
  - 正例分：与同一档案里其他卡片 embedding 的最高相似度，只统计档案里有两张及以上卡片的情况；
  - 负例分：与其他档案的最高相似度。
- 输出：
  - 正例和负例各自的分位数（min、p10、p50、p90、max）；
  - 阈值从 0.70 到 0.95、步长 0.01，每档的命中率和误合率；
  - 推荐阈值：误合率为 0 的最低一档。
- 把统计和推荐阈值的计算写成纯函数 `summarize(pos: number[], neg: number[])`，单独测试。

- [ ] 写测试：
  - `purgeOrphanEntities` 的 SQL 断言；
  - 用固定数据测 `summarize`。
- [ ] 实现，跑测试，然后提交。

### 完成后（由 controller 负责）

- 对整个分支做一次总审查，用最强的模型。
- 跑 typecheck、lint、test、build，然后开 PR。
- 先在临时 Neon 分支上执行迁移 018 并验证，再在库上执行。
- 合并后检查 worker 日志：
  - embed tick 有没有在挂档案；
  - 有没有新建出重复的档案。
- 把校准脚本的运行命令交给 Owner，跑完后再设置 `ENTITY_MATCH_QUERY_THRESHOLD`。

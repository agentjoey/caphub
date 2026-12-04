# A1 收尾：上线后已知问题修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修掉 A1-2、A1-3、A1-4 审查时记录、上线时暂缓的 14 个问题（Linear AJ-1647、AJ-1648、AJ-1649），让试点开始前档案匹配、Telegram 收发和大众卡片更稳。

**Architecture:** 都是对现有模块的局部修改，不新增迁移。两个一次性数据操作做成脚本（合并重复档案、回填旧档案的档案字段），默认只预览，生产执行由 Owner 确认。

**Tech Stack:** TypeScript、node-postgres、zod、Telegram Bot API、vitest（假 pool / 假 api / 假模型）。

**Spec:** Linear AJ-1647 / AJ-1648 / AJ-1649 的描述（各自的「要修的」与验收标准）；问题来源见 Notion Requests 两页（AJ 描述首行链接）。设计背景：`docs/superpowers/specs/2026-12-04-a1-telegram-pilot-design.md`。

## Global Constraints

- 测试不连真实数据库、模型或 Telegram；沿用各模块现有的假 pool / recorder / 假 api 写法。
- 不新增迁移，不改表结构。
- owner 现有行为不变：网页、Review、MCP（只增字段）、Telegram 命令和按钮、推送。
- 试点路径不读 owner 个人层（裁决、评分、重叠、标签），不把 owner 库内容送进模型。
- 用户可见文案用中文、简短；Telegram 文本是 HTML，动态内容 `escapeHtml`。
- 每个 commit 主题带对应 issue：`(AJ-1647)` / `(AJ-1648)` / `(AJ-1649)`。
- 完成标准：`npm run typecheck`、`npm run lint`、`npx vitest run`、`npm run build` 全部通过。

## Rulings

- **R1 挂档案失败退避（AJ-1647 #1）。** 不加列。`linkOwnerCards` 接受一个可选的失败记录（进程内 `Map<capabilityId, { failures: number; retryAt: number }>`，由 worker 持有并传入）：失败一次后按 1 分钟起、翻倍、上限 6 小时退避；选卡 SQL 排除仍在退避期的 id（`AND NOT (id = ANY($2))`）。成功后清掉记录。worker 重启后记录清空，这是可以接受的。
- **R2 同步不覆盖（AJ-1647 #2）。** `syncEntityFromOwnerCard`：
  - `source_facts`：档案的 `facts_refreshed_at` 晚于这张 owner 卡的 `updated_at` 时保留档案的值，否则用卡的值。
  - `prompts`：在 TS 里合并——先放 owner 卡的提示词，再追加档案上已有、卡里没有的（按文本去重），总数不超过 `MAX_PROMPTS`。
  - 其余字段行为不变。
- **R3 纠错不复活、不回到被否决的档案（AJ-1647 #3）。**
  - 强制重跑（`force_new`）挂结果时，如果这条 capture 的收藏已被成员删除，就不恢复收藏：仍记验证事件、仍回填 `entity_mismatches.resolved_entity_id`，但收藏保持删除。`saveMemberItem` 增加选项 `{ reviveDeleted?: boolean }`（默认 `true`，保持现有行为），强制重跑传 `false`。
  - `resolveCaptureEntity`（重发时恢复收藏用）排除该成员对这条 capture 仍未解决的纠错里被否决的档案（`entity_mismatches` 中 `resolved_entity_id IS NULL` 的 `rejected_entity_id`）。排除后没有可恢复的档案，就按现有逻辑按限额重新排一个分析。
- **R4 待审 owner 卡算有效档案（AJ-1647 #4）。** `liveEntitySql` 的 owner 卡条件从 `verdict = 'keep'` 改为 `verdict IN ('keep', 'pending')`。这样待审卡建的档案不会被试点接管锚点，也会被试点匹配到。丢弃的卡仍不算。
- **R5 合并脚本（AJ-1647 #5）。** `scripts/merge-entities.ts --keep <ent> --drop <ent> [--apply]`，一个事务内：
  1. 锚点改指向保留档案；
  2. 同一成员在两边都有有效收藏时，软删除被合并那边的收藏，其余收藏改指向保留档案；
  3. 验证事件、纠错记录（`rejected_entity_id`、`resolved_entity_id`）、`analysis_runs.reject_entity_id`、`capabilities.entity_id` 改指向保留档案；
  4. 保留档案缺档案字段而被合并的有时，补过去；
  5. 删除被合并的档案。
  默认只打印每一步影响的行数，`--apply` 才提交。另提供 `--find <关键词>` 列出标题匹配的档案和它们的锚点、收藏数，方便找出要合并的 id。
- **R6 陌生人限流（AJ-1648 #1）。** 进程内节流：同一 Telegram 用户 10 分钟内最多回一次注册说明（按钮回调「注册」不受限）。节流器由 deps 注入，带可替换的时钟。
- **R7 推送退避分开（AJ-1648 #2）。** `runNotifyTick` 分别返回 owner 和试点两部分的状态；worker 各用一个退避器，各自跳过、各自退避。轮询退避导致整轮跳过的现有行为不变。
- **R8 Telegram 长度（AJ-1648 #3）。** 新增共用函数 `telegramTextLength(html)`：去掉标签、还原 HTML 实体后按 UTF-16（`.length`）计数。`pilot-format.ts` 的 `fits`、`format.ts` 的 `withinMessageLimit`、`public-card-format.ts` 的长度判断都改用它；上限常量不变。
- **R9 补锚点（AJ-1648 #4）。** 分析后按卡片相似度命中旧档案时，在同一个事务里用 `attachAnchors` 把这次的 `newEntityAnchors` 补到命中的档案上（被其他有效档案占用的不动，`attachAnchors` 已保证）。
- **R10 推送写回（AJ-1648 #5）。** 记录消息 id 的 UPDATE 加 `AND member_id = $3`。消息已发出但记录消息 id 失败时，记日志并继续标记已推送，不再返回 error（代价：这条结果以后不能再被编辑，可以接受）。
- **R11 enrich 重写档案字段（AJ-1649 #1）。** enrich 的 schema 加入必填的 `public_card` 和 `ai_related`；`enrichPrompt` 末尾加 `PUBLIC_CARD_INSTRUCTIONS` 相关段落和 `PUBLIC_CARD_OWNER_GUARD`；UPDATE 写 `public_card = { ...public_card, ai_related }`。同步到档案走现有的 re-embed → `syncEntityFromOwnerCard` 路径。
- **R12 MCP（AJ-1649 #2）。** `get_capability` 的输出加 `publicCard` 和 `promptUnresolved`（查询已经取到了）；输出 schema 同步。
- **R13 原文未定位（AJ-1649 #3）。** 试点新建档案时把 `found.unresolved` 存为 `entities.card.prompt_unresolved`（数字）。试点卡和 owner 的 Telegram 卡在有未定位提示词时加一行「⚠️ 有提示词原文没能定位，内容可能不全。」（文案进 `PILOT_TEXT` / owner 格式化里一处常量，两边共用）。owner 网页已有提示，不改。
- **R14 回填脚本（AJ-1649 #4）。** `scripts/backfill-public-cards.ts [--apply] [--limit=N]`：选 `NOT (card ? 'public_card')` 且有效（`liveEntitySql`）的档案，按 `updated_at` 倒序；用新的 `publicCardBackfillPrompt(entity)`（输入：标题、类型、摘要、要点、playbook、来源链接、来源事实、提示词原文前几条；共用 `PUBLIC_CARD_INSTRUCTIONS`，不含 owner 内容）直接调用 DeepSeek（沿用 `scripts/backfill-score.ts` 的 `call.invoke` 写法），输出用 `publicCardSchema` 加 `ai_related` 校验，scrub 后写 `card = jsonb_set(card, '{public_card}', …)`，WHERE 带 `NOT (card ? 'public_card')`。默认只预览（打印将处理的条数和第一条的输出），`--apply` 才写。打印总调用数，便于估费用。

## Review Focus

1. R3 的排除条件写错，导致恢复时把正确档案也排除，或者排除不生效。
2. R4 改动 `liveEntitySql` 后，锚点接管、向量匹配、孤儿清理三处的行为变化是否都符合预期（清理不受影响）。
3. R5 合并脚本在唯一约束（`member_items_member_entity_active`、`verification_events.capture_id`、`entity_anchors.anchor`）上会不会失败。
4. R8 长度计算：标签、`&amp;` 等实体、emoji（UTF-16 两个单位）都按 Telegram 的方式计。
5. R10 之后，同一条结果不会被重复推送。

---

### Task 1: 档案匹配：挂档案退避、同步不覆盖、待审卡算有效（AJ-1647 #1 #2 #4）

**Files:** Modify `lib/entities/link-owner.ts`、`lib/entities/entities.ts`、`lib/worker/embeddings.ts`、`scripts/worker.ts`（若需持有失败记录）；Test `lib/entities/link-owner.test.ts`、`lib/entities/entities.test.ts`、`lib/worker/embeddings.test.ts`

- [ ] Step 1: 失败的测试：失败的卡在退避期内不再被选中、成功后记录清空；同步时档案刷新更晚则保留 `source_facts`、提示词合并去重；`liveEntitySql` 文本包含 `'pending'` 且不含 `'discard'`。
- [ ] Step 2: 确认失败。Step 3: 实现（R1、R2、R4）。Step 4: 确认通过 + 全量、typecheck、lint。Step 5: commit `fix(entities): link-owner backoff, sync keeps refreshed facts and prompts, pending cards are live (AJ-1647)`

### Task 2: 纠错不复活、重发不回到被否决的档案（AJ-1647 #3）

**Files:** Modify `lib/members/items.ts`、`lib/analysis/pilot.ts`；Test `lib/members/items.test.ts`、`lib/analysis/pilot.test.ts`

- [ ] Step 1: 失败的测试：`saveMemberItem(..., { reviveDeleted: false })` 的 SQL 不会把 `deleted_at` 置空；强制重跑挂结果时传 `reviveDeleted: false`，非强制仍为默认；`resolveCaptureEntity` 的 SQL 排除未解决纠错里的被否决档案。
- [ ] Step 2–5 同上（R3）。commit `fix(pilot): a 不是这个 re-run never revives a deleted item or resurfaces the rejected entity (AJ-1647)`

### Task 3: 合并重复档案脚本（AJ-1647 #5）

**Files:** Create `scripts/merge-entities.ts`、`lib/entities/merge.ts`、`lib/entities/merge.test.ts`

- [ ] Step 1: 失败的测试（recorder 假 pool）：合并的各步 SQL 都带正确的 keep/drop 参数、顺序正确（先处理冲突收藏再改指向、最后删档案）；预览模式以 ROLLBACK 结束、`apply` 以 COMMIT 结束；keep 与 drop 相同时报错。
- [ ] Step 2–5（R5）。commit `feat(entities): merge-entities script for duplicate entities (AJ-1647)`

### Task 4: Telegram：陌生人限流、推送退避分开、长度按 Telegram 计、推送写回（AJ-1648 #1 #2 #3 #5）

**Files:** Modify `lib/telegram/pilot-bot.ts`、`lib/telegram/notify.ts`、`lib/telegram/pilot-notify.ts`、`lib/telegram/format.ts`、`lib/telegram/pilot-format.ts`、`lib/telegram/public-card-format.ts`、`scripts/worker.ts`；Create `lib/telegram/text-length.ts` + test；Test 各对应 test 文件

- [ ] Step 1: 失败的测试：同一陌生人 10 分钟内第二条消息不回、注册回调不受限；`runNotifyTick` 分别返回两部分状态，worker 两个退避器互不影响（worker 逻辑若难测，把门控抽成小函数测）；`telegramTextLength('<b>a</b>&amp;😀')` 为 4；记录消息 id 失败后仍标记已推送、UPDATE 带成员过滤。
- [ ] Step 2–5（R6、R7、R8、R10）。commit `fix(telegram): stranger intro throttle, separate notify backoffs, Telegram-accurate length, safe writeback (AJ-1648)`

### Task 5: 试点管线：命中时补锚点、记录原文未定位并显示（AJ-1648 #4、AJ-1649 #3）

**Files:** Modify `lib/analysis/pilot.ts`、`lib/members/items.ts`（`getMemberItemCard` 带出 `promptUnresolved`）、`lib/telegram/pilot-format.ts`、`lib/telegram/format.ts`、`lib/telegram/notify.ts`（owner 候选查询带 `prompt_unresolved`）；Test 对应 test 文件

- [ ] Step 1: 失败的测试：分析后向量命中时 `attachAnchors` 以命中档案和这次的锚点被调用（同一事务）；新档案的 `card.prompt_unresolved` 等于未定位数；试点卡和 owner 卡在 `promptUnresolved > 0` 时显示提示行，为 0 时输出与现在一致。
- [ ] Step 2–5（R9、R13）。commit `fix(pilot): add this capture's anchors on a post-analysis hit; flag unlocated prompts on cards (AJ-1648, AJ-1649)`

### Task 6: enrich 重写档案字段、MCP 返回档案字段（AJ-1649 #1 #2）

**Files:** Modify `lib/analysis/enrich.ts`、`lib/analysis/prompts.ts`、`lib/mcp/tools.ts`、`lib/mcp/schema.ts`；Test 对应 test 文件

- [ ] Step 1: 失败的测试：enrich schema 要求 `public_card`、`ai_related`；`enrichPrompt` 含档案字段说明和 owner 限制句；UPDATE 写 `public_card`；`get_capability` 输出含 `publicCard`、`promptUnresolved`。
- [ ] Step 2–5（R11、R12）。commit `feat(analysis): enrich rewrites the public card; MCP returns it (AJ-1649)`

### Task 7: 回填旧档案的档案字段（AJ-1649 #4）

**Files:** Create `scripts/backfill-public-cards.ts`、`scripts/backfill-public-cards.test.ts`（或放 `lib/`）；Modify `lib/analysis/prompts.ts`（`publicCardBackfillPrompt`）

- [ ] Step 1: 失败的测试：候选 SQL 带 `NOT (card ? 'public_card')` 和有效条件、`--limit` 生效；预览模式不写；写入 SQL 带守卫、内容经过 scrub；提示词不含 Joey / 库内 / 重叠 / 评分。
- [ ] Step 2–5（R14）。commit `feat(entities): backfill-public-cards script for older entities (AJ-1649)`

### Task 8: 临时环境实测与上线（controller 执行）

- [ ] 临时 Neon branch：用合并脚本找出并合并 3 对重复档案（先预览再 apply），核对结果；回填脚本用真实模型跑 3–5 条，检查输出。
- [ ] 开 PR，结果写进 PR。
- [ ] 生产：合并（3 对）与回填（数量、费用）分别请 Owner 确认后执行；合并 PR 前无迁移。

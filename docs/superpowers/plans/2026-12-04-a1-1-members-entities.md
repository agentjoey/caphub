# A1-1 账号与数据分层 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 Caphub 加上账号（members）、共享档案（entities）和个人收藏（member_items）三层数据，并把现有的 owner 卡片关联到档案上。owner 现有的任何流程都不能改变。

**Architecture:** 采用设计文档第 1 节两种拆表方式中迁移风险更小的那一种。

- `capabilities` 原样保留，作为「owner 的个人卡片」，只新增一列 `entity_id` 指向共享档案。owner 相关的约 29 个读写文件一行都不用改，这正是选这个方案的理由。
- 新建 `entities`（共享档案）、`entity_anchors`（锚点到档案的精确索引）、`member_items`（试点成员的个人收藏，只用于非 owner）、`verification_events`（验证事件，A1-2 写入）。
- 所有试点成员的数据只通过 `lib/members/items.ts` 读写，每条 SQL 都带上 `member_id`。
- `captures` 增加 `member_id`，去重范围从「全局」改成「每个成员各自」。

**Tech Stack:** TypeScript、Postgres（Neon，pgvector）、vitest（recorder 风格的 pool mock，不连真实数据库）、tsx 脚本。

**Spec:** `docs/superpowers/specs/2026-12-04-a1-telegram-pilot-design.md`（第 1 节、第 3 节账号部分）。Linear：AJ-1635。

## Global Constraints

- 先迁移再推送；迁移文件只能新增，不能修改已经存在的迁移。
- owner 能看到的卡片数量和内容都不能减少；`capabilities` 的现有列一律不改、不删。
- 共享档案只能存「关于这个东西本身」的事实。以下内容一律不得进入 `entities`：
  - 裁决、Review、评分及评分理由；
  - 与 owner 库的重叠关系、深度分析、标签、序号；
  - 截图原图的 key。
- 测试不连真实数据库或模型；真实验证用临时 Neon branch，用完删除。
- 密钥不打印、不写进仓库。
- owner 成员的 id 固定为 `mem_owner`。

## Review Focus

1. **两个成员投了同一张图片**：图片按内容寻址，`object_key` 相同。去掉全局唯一约束后，两个人都应能各自插入一条 capture，互不报错。由 Task 1 的迁移和 Task 4 的测试覆盖。
2. **没有任何锚点的 owner 卡片**：例如纯经验、纯提示词。回填时这类卡各自生成一份档案，不能被误并到别的档案里。由 Task 5 的测试覆盖。
3. **同一 repo 写法不一**：大小写、`.git` 后缀、末尾 `/`、`www`、`http` 与 `https` 混用，都要归到同一个锚点。由 Task 2 的测试覆盖。
4. **owner 的 Telegram id 在环境变量里改了**：`ensureOwnerTelegramId` 应更新 `mem_owner` 的 `telegram_user_id`，而不是再建一个新的 owner。由 Task 3 的测试覆盖。
5. **已删除或已被取代的 owner 卡片**：回填时同样关联到档案；被取代的卡和取代它的卡并入同一份档案。由 Task 5 的测试覆盖。

---

### Task 1: 迁移 017 —— 账号、档案、收藏、验证事件

**Files:**
- Create: `lib/db/migrations/017_members_entities.sql`
- Test: `lib/db/migrate.test.ts`（新增一个用例）

**Interfaces:**
- Produces（表结构，后续所有任务依赖）：
  - `caphub_v2.members`
    - 列：`id text PK`、`telegram_user_id text UNIQUE`（可空）、`display_name text`、`role text CHECK IN ('owner','pilot')`、`status text CHECK IN ('active','blocked') DEFAULT 'active'`、`registered_at timestamptz DEFAULT now()`、`consent_at timestamptz`
    - 迁移时插入一行 `('mem_owner', NULL, 'owner', 'owner', 'active', now(), now())`
  - `captures.member_id text NOT NULL DEFAULT 'mem_owner' REFERENCES members(id)`
    - 删除原来的全局唯一约束 `captures_dedupe_key_key`，改为 `UNIQUE (member_id, dedupe_key)`
  - `caphub_v2.entities`
    - 列：`id text PK`、`title text NOT NULL`、`type text NOT NULL`、`card jsonb NOT NULL DEFAULT '{}'`、`summary text`、`summary_points jsonb`、`playbook jsonb`、`prompts jsonb`、`source_url text`、`source_facts jsonb`、`embedding vector(768)`、`facts_refreshed_at timestamptz`、`created_at`、`updated_at`
    - 索引：在 `embedding` 上建 hnsw（`vector_cosine_ops`）
  - `caphub_v2.entity_anchors`
    - 列：`anchor text PK`、`entity_id text NOT NULL REFERENCES entities(id) ON DELETE CASCADE`、`created_at`
  - `caphub_v2.member_items`
    - 列：`id text PK`、`member_id text NOT NULL REFERENCES members(id)`、`entity_id text NOT NULL REFERENCES entities(id)`、`capture_id text NOT NULL UNIQUE REFERENCES captures(id) ON DELETE CASCADE`、`created_at`、`deleted_at timestamptz`
    - 部分唯一索引：`(member_id, entity_id) WHERE deleted_at IS NULL`
  - `caphub_v2.verification_events`
    - 列：`id bigserial PK`、`member_id`、`entity_id`、`capture_id`（均为 NOT NULL 外键）、`at timestamptz NOT NULL DEFAULT now()`
    - 索引：`(entity_id, at)`
  - `capabilities.entity_id text REFERENCES entities(id)`（可空，删除档案时按默认的 RESTRICT 处理）
    - 索引：`capabilities_entity`

- [ ] **Step 1: 写失败的测试** `it("017 scopes capture dedupe per member and seeds the owner member")`

  读取 `017_members_entities.sql`，断言：
  - SQL 匹配 `/DROP CONSTRAINT\s+captures_dedupe_key_key/i`；
  - SQL 匹配 `/UNIQUE\s*\(member_id,\s*dedupe_key\)/i`；
  - SQL 匹配 `/INSERT INTO caphub_v2\.members[\s\S]*'mem_owner'/i`；
  - SQL 不匹配 `/ON DELETE SET NULL/i`（避免现有 015 的用例误命中）。

- [ ] **Step 2:** 运行 `npx vitest run lib/db/migrate.test.ts`，预期 FAIL（文件不存在）。

- [ ] **Step 3: 写迁移。** 内容按上面的 Interfaces。

  先用 `SELECT conname FROM pg_constraint WHERE conrelid='caphub_v2.captures'::regclass` 在临时分支上确认约束名确实是 `captures_dedupe_key_key`。如果不一致，以查到的名字为准，并同步修改测试。

  授权：`caphub_v2_app` 对新表需要 `SELECT, INSERT, UPDATE, DELETE`；对 `verification_events_id_seq` 需要 `USAGE`。写法参考之前迁移里的 GRANT 语句。

- [ ] **Step 4:** 运行 `npx vitest run lib/db/migrate.test.ts`，预期 PASS。

- [ ] **Step 5: Commit**

  ```bash
  git add lib/db/migrations/017_members_entities.sql lib/db/migrate.test.ts
  git commit -m "feat(db): members, shared entities, member items and verification events (AJ-1635)"
  ```

### Task 2: 锚点标准化

**Files:**
- Create: `lib/entities/anchors.ts`
- Test: `lib/entities/anchors.test.ts`

**Interfaces:**
- Produces:
  - `normalizeAnchorUrl(raw: string): string | null`：把任意 URL 规范成 `github:<owner>/<repo>`、`appstore:<id>` 或 `url:<host><path>`（host 小写、去掉 `www.`，path 去掉末尾的 `/`，丢弃 query 和 hash）。无法解析时返回 `null`。
  - `anchorsFromFacts(input: { sourceFacts: { repo_url?: string | null; homepage?: string | null } | null; sourceUrl: string | null }): string[]`：返回去重后的锚点，按优先级排序：github → appstore → url。

- [ ] **Step 1: 写失败的测试**

  ```ts
  expect(normalizeAnchorUrl("https://GitHub.com/Foo/Bar.git/")).toBe("github:foo/bar");
  expect(normalizeAnchorUrl("http://www.github.com/foo/bar/tree/main/src")).toBe("github:foo/bar");
  expect(normalizeAnchorUrl("https://apps.apple.com/cn/app/xxx/id1552314395")).toBe("appstore:1552314395");
  expect(normalizeAnchorUrl("https://www.Example.com/tools/x/?utm=1#a")).toBe("url:example.com/tools/x");
  expect(normalizeAnchorUrl("not a url")).toBeNull();
  expect(anchorsFromFacts({ sourceFacts: { repo_url: "https://github.com/a/b", homepage: "https://b.dev" }, sourceUrl: "https://github.com/A/B" }))
    .toEqual(["github:a/b", "url:b.dev"]);
  expect(anchorsFromFacts({ sourceFacts: null, sourceUrl: null })).toEqual([]);
  ```

- [ ] **Step 2:** 运行 `npx vitest run lib/entities/anchors.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现**。用 `URL` 解析；GitHub 只取路径的前两段。
- [ ] **Step 4:** 运行同一条命令，预期 PASS。
- [ ] **Step 5:** Commit：`feat(entities): anchor normalisation (AJ-1635)`

### Task 3: 账号读写

**Files:**
- Create: `lib/members/members.ts`
- Test: `lib/members/members.test.ts`
- Modify: `scripts/worker.ts`（启动时调用 `ensureOwnerTelegramId`）

**Interfaces:**
- Produces：
  - `type Member = { id: string; telegramUserId: string | null; displayName: string | null; role: "owner" | "pilot"; status: "active" | "blocked"; registeredAt: string; consentAt: string | null }`
  - `OWNER_MEMBER_ID = "mem_owner"`
  - `ensureOwnerTelegramId(pool, ownerChatId: string): Promise<void>`
    - 只执行一条 `UPDATE ... SET telegram_user_id = $1 WHERE id = 'mem_owner' AND telegram_user_id IS DISTINCT FROM $1`
  - `findMemberByTelegramId(pool, telegramUserId: string): Promise<Member | null>`
  - `registerPilot(pool, input: { telegramUserId: string; displayName: string | null; maxMembers: number }): Promise<{ ok: true; member: Member } | { ok: false; reason: "full" | "exists" }>`
    - 在一个事务里先统计 `role='pilot'` 的人数，达到上限返回 `full`
    - id 用 `mem_` 前缀加随机串，生成方式参考现有 id 的写法
    - 同时写入 `consent_at = now()`
  - `setMemberStatus(pool, memberId: string, status: "active" | "blocked"): Promise<boolean>`
    - 不允许修改 `mem_owner`，遇到时返回 `false`
  - `listMembers(pool): Promise<Array<Member & { capturesLast7d: number }>>`

- [ ] **Step 1: 写失败的测试**（recorder 风格，参考 `lib/library/queries.test.ts`）
  - `ensureOwnerTelegramId`：调用的 SQL 包含 `WHERE id = 'mem_owner'`，参数是 `["12345"]`。
  - `registerPilot`：计数行返回 `{ n: "50" }`、`maxMembers` 为 50 时，结果是 `{ ok: false, reason: "full" }`，且没有执行 INSERT。
  - `registerPilot`：正常路径下执行的 INSERT 带 `role` 为 `'pilot'`，并写入 `consent_at`。
  - `setMemberStatus(pool, "mem_owner", "blocked")` 返回 `false`，且不执行任何 SQL。
- [ ] **Step 2:** 运行 `npx vitest run lib/members/members.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现。** `scripts/worker.ts` 中，在已有 `config.telegram.ownerChatId` 的分支里调用 `ensureOwnerTelegramId`。
- [ ] **Step 4:** 运行同一条命令，预期 PASS；再运行 `npx vitest run scripts`，确认 worker 相关测试仍然通过。
- [ ] **Step 5:** Commit：`feat(members): member accounts and owner bootstrap (AJ-1635)`

### Task 4: 投递按成员去重 + 试点个人收藏读写

**Files:**
- Modify: `lib/captures/captures.ts`（`submitCapture` 的查重 SELECT 和 INSERT 带上 `member_id`）
- Create: `lib/members/items.ts`
- Test: `lib/captures/captures.test.ts`（新增用例）、`lib/members/items.test.ts`

**Interfaces:**
- Consumes：Task 1 的表、Task 3 的 `OWNER_MEMBER_ID`
- Produces：
  - `submitCapture` 的输入新增可选字段 `memberId?: string`，默认是 `OWNER_MEMBER_ID`。
    - 查重改为 `WHERE dedupe_key = $1 AND member_id = $2`。
    - INSERT 写入 `member_id`。
    - 其他行为不变：现有调用方都不传 `memberId`，行为等同 owner。
  - `lib/members/items.ts`。下面所有函数的第一个业务参数都是 `memberId`，每条 SQL 都包含 `member_id = $1`，并只返回 `deleted_at IS NULL` 的行：
    - `type MemberItem = { id: string; entityId: string; captureId: string; createdAt: string; title: string; type: string; card: Record<string, unknown> }`（从 entities 联表取出；不返回 `object_key`）
    - `saveMemberItem(pool, memberId, input: { entityId: string; captureId: string }): Promise<MemberItem>`
      - 如果 `(member_id, entity_id)` 已有一条未删除的记录，直接返回那条
    - `listMemberItems(pool, memberId, limit = 10): Promise<MemberItem[]>`
    - `searchMemberItems(pool, memberId, q: string, limit = 10): Promise<MemberItem[]>`
      - 对 `entities.title` 和 `entities.card::text` 做 ILIKE
    - `getMemberItem(pool, memberId, itemId): Promise<MemberItem | null>`
    - `deleteMemberItem(pool, memberId, itemId): Promise<boolean>`

- [ ] **Step 1: 写失败的测试**
  - captures：传入 `memberId: "mem_x"` 时，查重 SQL 匹配 `/dedupe_key = \$1 AND member_id = \$2/`，参数里包含 `"mem_x"`；不传时参数里是 `"mem_owner"`。
  - items 隔离：对上面 5 个函数逐一调用，断言每条 SQL 都匹配 `/member_id = \$1/`，并且第一个参数等于传入的 memberId。
  - items 隔离：任何一条 SQL 都不包含 `caphub_v2.capabilities`，也不包含 `object_key`。
  - `deleteMemberItem`：SQL 同时以 `id` 和 `member_id` 作为条件，删别人的记录时返回 `false`（recorder 返回 `rowCount: 0`）。
- [ ] **Step 2:** 运行 `npx vitest run lib/captures lib/members`，预期 FAIL。
- [ ] **Step 3: 实现。**
- [ ] **Step 4:** 运行 `npx vitest run lib/captures lib/members`，预期 PASS；再运行 `npm test`，确认全部现有测试不变。
- [ ] **Step 5:** Commit：`feat(members): per-member capture dedupe and pilot item access (AJ-1635)`

### Task 5: 档案读写 + 回填 owner 卡片

**Files:**
- Create: `lib/entities/entities.ts`、`scripts/backfill-entities.ts`
- Test: `lib/entities/entities.test.ts`、`scripts/backfill-entities.test.ts`

**Interfaces:**
- Consumes：Task 1 的表、Task 2 的 `anchorsFromFacts`
- Produces：
  - `type EntityContent = { title: string; type: string; summary: string | null; summaryPoints: unknown; playbook: unknown; prompts: unknown; sourceUrl: string | null; sourceFacts: unknown; card?: Record<string, unknown> }`
  - `createEntity(client, content: EntityContent, anchors: string[], embedding: number[] | null): Promise<string>`
    - 返回 entity id，前缀 `ent_`
    - 锚点写入时用 `ON CONFLICT (anchor) DO NOTHING`
  - `findEntityByAnchors(pool, anchors: string[]): Promise<string | null>`
    - `SELECT entity_id FROM caphub_v2.entity_anchors WHERE anchor = ANY($1)`，按传入锚点的顺序取第一个命中
  - `linkCapabilityToEntity(client, capabilityId: string, entityId: string): Promise<void>`
  - `groupForBackfill(rows: Array<{ id: string; supersededBy: string | null; anchors: string[] }>): string[][]`
    - 纯函数，用并查集把卡片分组：共享任一锚点的、或存在 `superseded_by` 关系的，归为一组
    - 没有锚点也没有取代关系的卡片单独成组
    - 每组内的 id 保持输入顺序
- `scripts/backfill-entities.ts`：
  - 默认 dry-run，只打印分组数和示例；加 `--apply` 才写入
  - 只处理 `entity_id IS NULL` 的卡片，可以重复运行
  - 包含已删除和已被取代的卡片
  - 每组以组内最新一张卡（按 `created_at` 最大）的内容建档案，并复用这张卡的 embedding
  - 每组一个事务

- [ ] **Step 1: 写失败的测试**

  ```ts
  expect(groupForBackfill([
    { id: "a", supersededBy: null, anchors: ["github:x/y"] },
    { id: "b", supersededBy: null, anchors: ["github:x/y", "url:y.dev"] },
    { id: "c", supersededBy: "d", anchors: [] },
    { id: "d", supersededBy: null, anchors: ["url:d.com"] },
    { id: "e", supersededBy: null, anchors: [] },
    { id: "f", supersededBy: null, anchors: [] }
  ])).toEqual([["a", "b"], ["c", "d"], ["e"], ["f"]]);
  ```

  - `createEntity`：写锚点的 SQL 包含 `ON CONFLICT (anchor) DO NOTHING`。
  - `createEntity`：写入的列里没有 `verdict`、`score`、`tags`、`serial`、`object_key`。
  - `findEntityByAnchors(pool, [])`：直接返回 `null`，不执行任何 SQL。
- [ ] **Step 2:** 运行 `npx vitest run lib/entities scripts/backfill-entities.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现。** 并查集放在 `groupForBackfill` 里；分组输出按每组第一张卡在输入里的位置排序。
- [ ] **Step 4:** 运行同一条命令，预期 PASS。
- [ ] **Step 5:** Commit：`feat(entities): entity store and owner-card backfill (AJ-1635)`

### Task 6: 在临时 Neon 分支上验证，并完成交付

**Files:**
- Create: `docs/research/2026-12-a1-1-migration-check.md`（记录验证结果，不含任何密钥）

- [ ] **Step 1:** 从生产分支 `br-shiny-mode-b3z6ezub` 建一个临时分支，命名为 `tmp-aj-1635`。用 owner 连接串（经 stdin 传入，不打印）执行 `npm run migrate`，确认 017 迁移被应用。

- [ ] **Step 2:** 记录迁移前后的数据，三组数字必须一致：
  - `SELECT count(*) FROM caphub_v2.capabilities WHERE deleted_at IS NULL AND verdict='keep'`
  - 按 type 分组的计数
  - `SELECT count(*) FROM caphub_v2.captures`

  另外确认 `SELECT DISTINCT member_id FROM caphub_v2.captures` 只返回 `mem_owner`。

- [ ] **Step 3:** 运行 `npx tsx scripts/backfill-entities.ts`（dry-run），记录分组数、多卡分组的示例，并人工确认这些示例确实是同一个东西。然后加 `--apply` 正式运行。

  运行后检查：
  - `SELECT count(*) FROM caphub_v2.capabilities WHERE entity_id IS NULL` 返回 0；
  - `SELECT count(*) FROM caphub_v2.entities` 不超过卡片总数。

- [ ] **Step 4:** 在临时分支上把 web 跑在 localhost，打开能力库、一张卡片的详情页和 Review 页，确认 owner 看到的内容和迁移前一致。

- [ ] **Step 5:** 删除临时分支。运行全套检查：`npm run typecheck && npm run lint && npm test && npm run build`，全部通过。

- [ ] **Step 6:** 把验证结果写进 `docs/research/2026-12-a1-1-migration-check.md`，commit，开 PR，PR 描述里说明选择这种拆表方式的理由。

  **上线顺序**：
  1. 先在生产库执行 017 迁移；
  2. 运行回填脚本；
  3. 合并 PR；
  4. 等自动部署完成后，确认 worker 启动日志正常。

  这些生产操作在执行前都要先和 Owner 确认。

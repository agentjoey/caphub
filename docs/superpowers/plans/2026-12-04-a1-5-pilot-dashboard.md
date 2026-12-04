# A1-5 Owner 试点看板 /pilot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 owner 一个网页 `/pilot`，看试点成员的活跃度和留存、每周投递量和命中已有档案的比例、被多人验证的档案，以及「不是这个」的点击率。

**Architecture:** 数据层分两步：`loadPilotData(pool)` 用几条只读 SQL 取出原始行（试点成员、他们的投递及匹配结果、验证事件、纠错记录）；`buildPilotDashboard(data, now)` 是纯函数，在 TypeScript 里算出页面要的全部统计。试点规模最多 50 人、每人每天最多 20 条，数据量小，放在 TS 里算便于用固定数据测试（测试不连真实数据库）。页面是服务端组件 `app/(chrome)/pilot/page.tsx`，沿用 Paper Workbench 的表格和面板样式。

**Tech Stack:** TypeScript、node-postgres、Next.js 16 服务端组件、vitest。

**Spec:** `docs/superpowers/specs/2026-12-04-a1-telegram-pilot-design.md` 第 5 节和「成功指标」；Linear AJ-1639。

## Global Constraints

- 测试不连真实数据库：SQL 用现有的 recorder 假 pool 断言（参考 `lib/library/queries.test.ts`），统计逻辑用固定数据测纯函数。
- 不新增迁移，只读现有表：`members`、`captures`、`member_items`、`verification_events`、`entity_mismatches`、`entities`。
- 页面不展示任何截图、投递原文、链接或文字内容；成员只显示昵称、成员 id、状态。档案只显示标题。
- 网页整体已在 Cloudflare Access 后，并由 `proxy.ts` 校验，不需要另加鉴权。
- 文案走 i18n 词典（`lib/i18n/dict-zh.ts`、`dict-en.ts`，`dict.test.ts` 检查两边键一致）。
- 完成标准：`npm run typecheck`、`npm run lint`、`npx vitest run`、`npm run build` 全部通过；本地 localhost 打开页面截图写进 PR。

## Rulings

- **R1 统计口径。**
  - 试点成员 = `members.role = 'pilot'`（含已停用的，表里显示状态）。owner 不计入任何统计。
  - 投递 = 试点成员名下的一条 `captures`（同一成员重复投同一个东西不会新建 capture，所以不重复计）。
  - 一条投递的匹配结果取这条 capture 最新的一条 `member_items`（不论是否已删除）的 `match_method`：`exact` / `anchor` / `vector` 记为「命中」，`new` 记为「新建」；没有收藏的（分析失败、与 AI 无关）只计入投递数，不计入命中率的分母。命中率 = 命中 /（命中 + 新建）；分母为 0 时显示「—」。
  - 「不是这个」点击率 = 试点成员的 `entity_mismatches` 条数 / 试点成员有收藏的投递数（同一口径，分母为 0 显示「—」）。
- **R2 时间。** 日历周按 `Asia/Shanghai`、周一开始。「近 7 天」= `now` 往前 7×24 小时。成员留存周按各自注册时间算：第 k 周 = `[registered_at + 7(k-1) 天, registered_at + 7k 天)`；第 2/3/4 周在这周里有 ≥1 条投递记「✓」，没有记「✗」，这周还没开始（或还没结束且没有投递）记「—」。
- **R3 页面内容（自上而下）。**
  1. 标题「试点看板」和一行说明（统计口径一句话）。
  2. 概览数字（成功指标）：试点成员数、第 2–4 周留存率（注册满 4 周的成员中第 2、3、4 周都有投递的比例；没人满 4 周时显示「—」并注明）、人均每周投递数（最近 4 个完整日历周，按当周已注册的成员平均）、命中率（全部）、「不是这个」点击率（全部）。
  3. 成员表：昵称、成员 id、状态、注册日期、累计投递、近 7 天投递、第 2 / 3 / 4 周（✓ ✗ —）、命中率。按注册时间倒序。
  4. 每周投递量：最近 8 个日历周（含本周），每周一行：投递、命中、新建、命中率、「不是这个」次数；下面一个成员 × 最近 4 周的小矩阵，格子里是该成员当周投递数，满足 spec 的「按成员分开显示」。
  5. 档案重合：被 ≥2 个不同成员（`verification_events` 里的 `member_id`，含 owner）验证过的档案，列标题、验证人数、首次验证时间、最近一次验证时间、最近 4 个日历周每周的不同验证人数。按验证人数倒序、最近一次时间倒序，最多 50 行。
  6. 每块没有数据时显示一句空状态说明。
- **R4 导航。** 主导航在「能力库」后加「试点」（`/pilot`）。只有 owner 能访问网页，所以不做额外判断。
- **R5 不做。** 不做筛选、导出、图表库；不做 Mini App 版本。数字表格即可，周量可用纯 CSS 的横条辅助（可选）。

## Review Focus

1. 口径错误：没有收藏的投递被算进命中率分母；deleted 的收藏被漏掉导致命中被当成没有结果。
2. 时区：周边界按 UTC 算错一天（周日晚上 8 点后的上海时间投递）。用固定数据测一个跨周边界的样例。
3. 留存「—」与「✗」混淆：注册不满 2 周的成员第 2 周应是「—」不是「✗」。
4. 隐私：任何查询选出 `captures.text`、`url`、`object_key` 或任何 owner 卡内容。SQL 测试断言不选这些列。
5. 分母为 0 时页面不能出现 `NaN` 或 `Infinity`。

---

### Task 1: 试点统计（数据加载 + 纯函数）

**Files:**
- Create: `lib/pilot/stats.ts`、`lib/pilot/stats.test.ts`

**Interfaces:**
- Produces:
  - `type PilotData = { members: Array<{ id; displayName: string | null; status: "active" | "blocked"; registeredAt: Date }>; captures: Array<{ id; memberId; createdAt: Date; matchMethod: "exact" | "anchor" | "vector" | "new" | null }>; verifications: Array<{ memberId; entityId; entityTitle: string; at: Date }>; mismatches: Array<{ memberId; at: Date }> }`
  - `loadPilotData(pool: Pick<Pool, "query">): Promise<PilotData>`
  - `buildPilotDashboard(data: PilotData, now: Date): PilotDashboard`，`PilotDashboard` 含 `overview`、`members`（行）、`weeks`（8 行）、`memberWeeks`（矩阵，周标签 + 每成员 4 个数）、`overlap`（≤50 行）。比率字段用 `number | null`（null = 分母为 0）。
  - `shanghaiWeekStart(d: Date): Date`（上海时间周一 00:00 对应的 UTC 时刻），导出供测试。

- [ ] **Step 1: 写失败的测试。** 纯函数：一组固定数据覆盖 R1–R3 的口径（含无收藏的投递、已删除收藏、跨上海周边界的投递、注册不满 2 周 / 满 4 周的成员、被 1 人和 3 人验证的档案、owner 的验证事件计入重合人数、0 分母）；`loadPilotData` 的 SQL：只取 `role = 'pilot'` 的成员和他们的数据，不选 `text`、`url`、`object_key`。
- [ ] **Step 2: 运行确认失败**：`npx vitest run lib/pilot`。
- [ ] **Step 3: 实现。**
- [ ] **Step 4: 运行确认通过**，再跑全量、typecheck、lint。
- [ ] **Step 5: Commit** `feat(pilot): pilot dashboard stats (AJ-1639)`

### Task 2: `/pilot` 页面与导航

**Files:**
- Create: `app/(chrome)/pilot/page.tsx`、`components/pilot/*.tsx`（概览、成员表、周量、重合）及其测试
- Modify: `components/shell/primary-nav.tsx`（及 `app-shell.tsx` 的 labels）、`lib/i18n/dict-zh.ts`、`lib/i18n/dict-en.ts`、`app/globals.css`（仅在现有表格 / 面板样式不够时新增）

**Interfaces:**
- Consumes: `loadPilotData`、`buildPilotDashboard`、`PilotDashboard`。

- [ ] **Step 1: 写失败的测试。** 组件用一个固定的 `PilotDashboard` 渲染：成员表的列和 ✓ ✗ — 符号、比率为 null 时显示「—」、空状态文案、导航出现「试点」链接；页面不渲染任何 `<img>`。
- [ ] **Step 2: 运行确认失败**。
- [ ] **Step 3: 实现。** 先读 `node_modules/next/dist/docs/` 里服务端组件和动态渲染的页面（`export const dynamic = "force-dynamic"` 沿用 review 页的写法）。样式沿用现有 `page-head`、`panel`、表格类和 CSS 变量。
- [ ] **Step 4: 运行确认通过**，再跑全量、typecheck、lint、build。
- [ ] **Step 5: Commit** `feat(web): /pilot dashboard page (AJ-1639)`

### Task 3: localhost 实测（controller 执行）

- [ ] 临时 Neon branch + 临时角色，造一组试点数据（成员、投递、收藏、验证事件、纠错），本地起 web 打开 `/pilot`，截图写进 PR；用完删除临时 branch（需 Owner 确认）。

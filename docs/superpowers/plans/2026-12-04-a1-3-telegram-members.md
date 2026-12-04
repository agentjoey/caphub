# A1-3 Telegram 多人接入：注册、按成员路由、命令、限额 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让非 owner 的 Telegram 用户能注册成为试点成员，按成员投递、收卡、列表、检索、删除、纠错；owner 的现有流程保持不变，并新增成员管理命令。

**Architecture:** worker 的长轮询仍然只有一个。`classifyUpdate` 对 owner chat 的处理不变；判定为 `not-owner` 的更新改交给新的试点入口 `handlePilotUpdate`。这个入口按 `from.id` 找账号，处理注册、停用、限额，然后投递、执行命令或处理按钮。试点投递照常进 `analysis_runs`，由 A1-2 的 `runPilotPipeline` 处理；结果由 `runNotifyTick` 里新增的试点推送分支回给投递人自己的 chat。试点管线在漏匹配时，分析完成后先用卡片对卡片做一次向量查重，再决定是否新建档案。

**Tech Stack:** TypeScript、node-postgres、Telegram Bot API（长轮询）、vitest（假 pool、假 api）。

**Spec:** `docs/superpowers/specs/2026-12-04-a1-telegram-pilot-design.md` 第 3 节；Linear AJ-1637 的描述和两条评论（A1-2 转来的两件事、2026-12-04 Owner 确认的分析后查重）。

## Global Constraints

- 测试不连真实数据库，也不调用真实模型或真实 Telegram。沿用各模块现有的假 pool / 假 api 写法（参考 `lib/telegram/capture.test.ts`、`lib/members/items.test.ts`）。
- 不新增迁移。只用 017、018 已有的表和列。
- 试点路径的 SQL 不读 `capabilities`，读 `member_items` 时一律带 `member_id = 当前成员`。`lib/members/items.ts` 里已有的函数都按成员过滤，优先复用。
- owner 的所有现有行为不变：私聊纯文字仍是检索，`/add` 投递，`/find`、`/pending`、`/stats`、`/help`，keep / discard / rerun / deep 按钮，推送和「待 Review 汇总」。
- 试点用户发来的任何更新都不能触发 owner 的命令、按钮或推送；owner 的推送查询保持 `member_id = 'mem_owner'`。
- 处理 Telegram 更新的函数不能抛异常，失败要变成一句中文回复或一条日志（沿用 `handleCapture` 的写法）。
- 卡片和回复里不显示匹配方式（不能让成员知道「别人投过同一张图」）。
- 新 id 用 `newId`，前缀限定在 `"cap" | "run" | "cab" | "mem" | "itm" | "ent"`。
- 新配置：`PILOT_MAX_MEMBERS`，整数，默认 `50`；`PILOT_DAILY_LIMIT`，整数，默认 `20`。两者都必须 ≥ 1。
- 完成标准：`npm run typecheck`、`npm run lint`、`npx vitest run`、`npm run build` 全部通过。

## Rulings

- **R1 owner 判定沿用 chat id。** `classifyUpdate` 仍以 `TELEGRAM_OWNER_CHAT_ID` 判定 owner；判定为 `not-owner` 的更新才进试点入口。试点入口只接受私聊（`chat.type === "private"`），按 `from.id` 查 `members`。查到的若是 owner 行（理论上不会发生）也不处理。
- **R2 每日限额按「分析 run 数」计。** 用量 = 今天（`Asia/Shanghai` 自然日）该成员名下 capture 新建的 `kind='analysis'` run 数。新投递（含命中已有档案的投递）和「不是这个」都会新建 run，所以都计入；同一成员重复投同一个东西、只恢复收藏不排 run 的，不计入。投递在下载图片之前检查，「不是这个」在调用 `rejectMatch` 之前检查。超限后不排任何 run。
- **R3 试点私聊的文字一律当投递。** 纯文字、链接、图片都是投递；`/search 关键词` 才是检索。owner 不受影响。
- **R4 `ai_related` 交给 A1-4。** A1-4 才在分析 schema 里加 `ai_related` 字段，A1-3 不处理「与 AI 无关就不入库」。A1-4 负责在 `runPilotPipeline` 里加这一步，并在试点推送里加对应的回复。
- **R5 试点卡片的内容。** A1-4 之前，试点卡片只用档案已有的字段：标题、类型、摘要、`summary_points` 前 3 条、来源链接，外加「删除」「不是这个」两个按钮。A1-4 再换成大众版字段。
- **R6 命令菜单按 chat 区分。** 现在 `setMyCommands` 和 `setChatMenuButton` 都是全局设置，试点用户会看到 owner 的命令和 Mini App 按钮。改为：默认作用域只放试点命令（`/list`、`/search`、`/help`），默认菜单按钮设为 `commands`；owner 的 chat 单独设置 owner 命令（现有 5 个加 `/members`、`/block`、`/unblock`）和 Mini App 菜单按钮。
- **R7 增加 `/unblock`。** spec 只写了 `/block`。误停用后没有办法在 Telegram 里恢复，所以加 `/unblock`，用法同 `/block`。这是我的决定，代价很小。
- **R8 `/block` 的参数。** 接受成员 id（`mem_…`）或 Telegram user id，`/members` 的列表里两者都显示。不能停用 owner。
- **R9 重复投递的处理。** 同一成员再次投同一个东西时，`submitCapture` 返回 `duplicate: true`。此时先看有没有进行中的 run（比如「不是这个」触发的重跑），有就回「还在验证中」；没有就按这条 capture 当前关联的档案恢复收藏（档案取自该成员这条 capture 的 `verification_events`，没有再用它自己的收藏行；`saveMemberItem`，method 沿用上次记录），直接回卡，不排 run；仍然没有可恢复的收藏，才按限额规则排一个新的 analysis run（计入限额），回「验证中」。（总审查后修订）
- **R10 「不是这个」遇到原图已清理。** 按钮回调先检查：capture 是图片，且 `retention` 里它的 `object_key` 的 `purged_at` 不为空，就直接提示「原图已过期，请重新发一次截图」，不排 run，不计入限额。另外，推送失败结果时如果 `error_code = 'OBJECT_UNAVAILABLE'`，用同样的提示。
- **R11 停用的成员。** 不回复任何消息；按钮点击也不调用 `answerCallbackQuery`。已排队的 run 照常完成，结果照常推送。

## Review Focus

1. **未注册用户发来任何东西**（图片、文字、旧卡片转发过来的按钮）：只回注册说明，不写 capture、不排 run、不调模型。→ Task 4 测试。
2. **伪造或过期的按钮数据**：试点成员点了别人的 item id、已删除的 item，或 owner 的 `k|…` 按钮：只提示「找不到这条收藏」或忽略，不改任何数据。→ Task 2、Task 4 测试。
3. **限额边界**：第 20 次允许，第 21 次在下载图片之前就拒绝；「不是这个」也计入；上海时间零点切换。→ Task 3、Task 4 测试。
4. **重复点「注册」或名额刚好满**：已注册再点算成功（回欢迎语）；满额回「名额已满」。→ Task 4 测试。
5. **群聊、频道、没有 `from` 的更新**：一律忽略，不回复。→ Task 2 测试。

---

### Task 1: 配置项、命令菜单按 chat 区分

**Files:**
- Modify: `lib/config.ts`（新增两个配置）
- Modify: `lib/telegram/api.ts`（`setMyCommands` 支持 scope，`setChatMenuButton` 支持 chat 和 `commands` 类型）
- Modify: `lib/telegram/commands.ts`（`COMMANDS` 拆成 owner / 试点两组，`syncCommands` 按 R6 设置）
- Modify: `scripts/worker.ts`（`syncCommands` 传 owner chat id）
- Test: `lib/config.test.ts`、`lib/telegram/api.test.ts`、`lib/telegram/commands.test.ts`

**Interfaces:**
- Produces:
  - `Config.pilotMaxMembers: number`、`Config.pilotDailyLimit: number`（env `PILOT_MAX_MEMBERS`、`PILOT_DAILY_LIMIT`）
  - `TelegramApi.setMyCommands(params: { commands: BotCommand[]; scope?: { type: "default" } | { type: "chat"; chat_id: number | string }; signal?: AbortSignal }): Promise<true>`
  - `TelegramApi.setChatMenuButton(params: { menuButton: MenuButton; chatId?: number | string; signal?: AbortSignal }): Promise<true>`，`MenuButton` 改为 `{ type: "web_app"; text: string; web_app: { url: string } } | { type: "commands" }`
  - `OWNER_COMMANDS: BotCommand[]`（现有 5 个 + `members`「查看试点成员」、`block`「停用成员」、`unblock`「恢复成员」），`PILOT_COMMANDS: BotCommand[]`（`list`「我最近的收藏」、`search`「搜索我的收藏」、`help`「使用说明」）
  - `syncCommands(api, ownerChatId: number | string): Promise<void>`

- [ ] **Step 1: 写失败的测试**
  - `config.test.ts`：不设时 `pilotMaxMembers === 50`、`pilotDailyLimit === 20`；设为 `"0"`、`"-1"`、`"abc"` 时 `loadConfig` 抛错。
  - `api.test.ts`：`setMyCommands({ commands, scope: { type: "chat", chat_id: 42 } })` 的请求体带 `scope`；不传 scope 时请求体不带 `scope`。`setChatMenuButton({ menuButton: { type: "commands" } })` 请求体为 `{ menu_button: { type: "commands" } }`；传 `chatId: 42` 时带 `chat_id: 42`。
  - `commands.test.ts`：`syncCommands(api, 42)` 依次调用：默认作用域设 `PILOT_COMMANDS`；`chat_id 42` 设 `OWNER_COMMANDS`；默认菜单按钮 `{ type: "commands" }`；`chatId 42` 的菜单按钮是现有的 web_app 按钮。任何一个调用失败只记日志，其余照常执行。

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run lib/config.test.ts lib/telegram/api.test.ts lib/telegram/commands.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**，`scripts/worker.ts` 里把 `syncCommands(api)` 改为 `syncCommands(api, ownerChatId)`。

- [ ] **Step 4: 运行确认通过**（同上命令，PASS），再跑 `npm run typecheck`。

- [ ] **Step 5: Commit**

```bash
git add lib/config.ts lib/config.test.ts lib/telegram/api.ts lib/telegram/api.test.ts lib/telegram/commands.ts lib/telegram/commands.test.ts scripts/worker.ts
git commit -m "feat(telegram): pilot config and per-chat command menus (AJ-1637)"
```

---

### Task 2: 试点更新分类（纯函数）

**Files:**
- Create: `lib/telegram/pilot-router.ts`
- Test: `lib/telegram/pilot-router.test.ts`

**Interfaces:**
- Consumes: `router.ts` 里的 `SEARCH_QUERY_MAX_LEN`、`CAPTURE_TEXT_MAX_LEN`、`CALLBACK_DATA_MAX_BYTES`、`PhotoSize`（复用，不复制常量）。
- Produces:

```ts
export type PilotAction = "register" | "delete" | "reject";
export type PilotUpdate =
  | { kind: "ignored"; reason: "not-private" | "no-sender" | "unsupported" | "bad-callback" }
  | { kind: "image"; from: PilotSender; chatId: number; messageId: number; fileId: string }
  | { kind: "url"; from: PilotSender; chatId: number; messageId: number; url: string }
  | { kind: "text"; from: PilotSender; chatId: number; messageId: number; text: string; truncated: boolean }
  | { kind: "command"; from: PilotSender; chatId: number; messageId: number; name: string; arg: string }
  | { kind: "callback"; from: PilotSender; chatId: number; messageId: number; callbackId: string; action: PilotAction; itemId: string | null };
export interface PilotSender { telegramUserId: string; displayName: string | null }
export function classifyPilotUpdate(update: unknown): PilotUpdate;
export function encodePilotCallback(action: PilotAction, itemId?: string): string;
export function decodePilotCallback(data: string): { action: PilotAction; itemId: string | null } | null;
```

- 回调编码：注册 `pr`；删除 `pd|<itemId>`；不是这个 `pn|<itemId>`。和 owner 的编码（`k|`、`d|`、`r|`、`rc|`、`da|`）互不重叠。
- `displayName`：`first_name` 加空格加 `last_name`；都没有时用 `username`；再没有就是 `null`；截到 64 个字符。
- 命令名转小写，去掉 `@bot` 后缀。`/search` 的参数截到 `SEARCH_QUERY_MAX_LEN`；文字投递截到 `CAPTURE_TEXT_MAX_LEN`。
- 图片规则和 `router.ts` 相同：取最大的 photo；document 只接受 png / jpeg / webp。

- [ ] **Step 1: 写失败的测试**，至少覆盖：
  - 私聊图片 / 链接 / 纯文字 / `/search 关键词` / `/list@caphub_bot` 分别得到 `image`、`url`、`text`、`command`（`name: "search", arg: "关键词"`）、`command`（`name: "list"`）。
  - `chat.type` 为 `group`、`supergroup`、`channel` → `{ kind: "ignored", reason: "not-private" }`；没有 `from` → `no-sender`。
  - `encodePilotCallback("delete", "itm_abc")` 等于 `"pd|itm_abc"`，再 decode 回 `{ action: "delete", itemId: "itm_abc" }`；`decodePilotCallback("pr")` 得 `{ action: "register", itemId: null }`；`"k|cab_x|123"`、`"pd|"`、`"pd|a|b"`、超过 64 字节的数据都返回 `null`，分类结果为 `bad-callback`。
  - `displayName` 的拼接、回退和 64 字截断。
  - 任何畸形输入（`null`、数字、缺字段）都不抛异常。

- [ ] **Step 2: 运行确认失败**：`npx vitest run lib/telegram/pilot-router.test.ts` → FAIL

- [ ] **Step 3: 实现** `lib/telegram/pilot-router.ts`。

- [ ] **Step 4: 运行确认通过** → PASS

- [ ] **Step 5: Commit** `feat(telegram): classify pilot updates and pilot callback data (AJ-1637)`

---

### Task 3: 成员用量与收藏恢复（数据层）

**Files:**
- Create: `lib/members/usage.ts`
- Test: `lib/members/usage.test.ts`

**Interfaces:**
- Consumes: `saveMemberItem`、`MemberItem`、`MatchMethod`（`lib/members/items.ts`）。
- Produces:

```ts
export const PILOT_TIME_ZONE = "Asia/Shanghai";
/** 今天（上海自然日）该成员名下 capture 新建的 analysis run 数（R2）。 */
export async function countRunsToday(pool: Queryable, memberId: string, now?: Date): Promise<number>;
/** R9：按这条 capture 上次关联的档案恢复收藏。没有可恢复的记录返回 null。 */
export async function restoreDuplicateItem(pool: Pool, memberId: string, captureId: string): Promise<MemberItem | null>;
/** 该 capture 是否有 queued / running 的 analysis run。 */
export async function hasActiveRun(pool: Queryable, captureId: string): Promise<boolean>;
/** R9：为该成员自己的 capture 排一个新的 analysis run（不是 force_new）；capture 不属于该成员时返回 null。 */
export async function queueAnalysisRun(pool: Pool, memberId: string, captureId: string, pipeline: Pipeline): Promise<{ runId: string } | null>;
/** R10：图片 capture 的原图是否已被 retention 清理。非图片返回 false。 */
export async function isCaptureObjectPurged(pool: Queryable, memberId: string, captureId: string): Promise<boolean>;
```

- `countRunsToday` 的 SQL：`ar.kind = 'analysis' AND c.member_id = $1 AND ar.created_at >= (date_trunc('day', $2::timestamptz AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')`，`$2` 默认 `now()`。
- `restoreDuplicateItem`：从 `member_items` 读这条 capture 的记录（包括已删除的，`member_id = $1`），用它的 `entity_id` 和 `match_method` 调 `saveMemberItem`；档案已不存在时返回 null。
- `queueAnalysisRun` 的插入沿用 `rejectMatch` 的 `ON CONFLICT (capture_id, pipeline) WHERE state IN ('queued','running') AND kind = 'analysis' DO NOTHING` 写法，冲突时返回已有 run。

- [ ] **Step 1: 写失败的测试**（假 pool 断言 SQL 和参数）：
  - `countRunsToday(pool, "mem_a", new Date("2026-12-04T16:30:00Z"))` 传给 SQL 的时间参数是这个时间点，SQL 含 `Asia/Shanghai` 和 `member_id = $1`，返回 pool 给的计数（字符串 `"3"` → `3`）。
  - `restoreDuplicateItem`：有记录时用记录里的 `entity_id`、`match_method` 调 `saveMemberItem`；没有记录时返回 null 且不写库；所有查询都带 `member_id`。
  - `queueAnalysisRun`：capture 不属于该成员时返回 null、不插入；冲突时返回已有 run id。
  - `isCaptureObjectPurged`：图片且 `purged_at` 非空 → true；文字 / 链接 capture → false；查询带 `member_id`。

- [ ] **Step 2: 运行确认失败**：`npx vitest run lib/members/usage.test.ts` → FAIL
- [ ] **Step 3: 实现** `lib/members/usage.ts`。
- [ ] **Step 4: 运行确认通过** → PASS
- [ ] **Step 5: Commit** `feat(members): daily usage, duplicate restore and run queueing for pilots (AJ-1637)`

---

### Task 4: 试点入口与试点卡片

**Files:**
- Create: `lib/telegram/pilot-bot.ts`（入口和各处理分支）
- Create: `lib/telegram/pilot-format.ts`（试点卡片和文案）
- Modify: `lib/telegram/capture.ts`（导出图片下载校验，供试点复用）
- Test: `lib/telegram/pilot-bot.test.ts`、`lib/telegram/pilot-format.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `classifyPilotUpdate`、`encodePilotCallback`；Task 3 的全部函数；`findMemberByTelegramId`、`registerPilot`（`lib/members/members.ts`）；`listMemberItems`、`searchMemberItems`、`getMemberItem`、`deleteMemberItem`（`lib/members/items.ts`）；`rejectMatch`（`lib/entities/reject.ts`）；`submitCapture`、`recordTelegramReceipt`（`lib/captures/captures.ts`）。
- `capture.ts` 改动：把 `resolveImageInput` 改名为 `downloadTelegramImage` 并导出，签名改为 `downloadTelegramImage(api: Pick<TelegramApi, "getFile" | "downloadFile">, fileId: string): Promise<{ ok: true; input: CaptureInput } | { ok: false; reason: "oversized" | "download-failed" | "unsupported-mime"; message: string }>`。`handleCapture` 改用它，owner 的行为和文案不变。
- Produces:

```ts
export interface PilotBotDeps {
  pool: Pool;
  api: Pick<TelegramApi, "sendMessage" | "editMessageText" | "answerCallbackQuery" | "getFile" | "downloadFile">;
  objects: ObjectStore;
  pipeline: Pipeline;
  maxMembers: number;
  dailyLimit: number;
  log?: (o: Record<string, unknown>) => void;
}
export type PilotOutcome =
  | { kind: "ignored"; reason: string }
  | { kind: "intro" } | { kind: "registered" } | { kind: "full" }
  | { kind: "blocked" }
  | { kind: "limited" }
  | { kind: "submitted"; captureId: string; runId: string }
  | { kind: "restored"; itemId: string }
  | { kind: "listed"; count: number } | { kind: "searched"; count: number }
  | { kind: "deleted" } | { kind: "rejected"; runId: string }
  | { kind: "not-found" } | { kind: "object-gone" } | { kind: "help" }
  | { kind: "failed"; reason: string };
export async function handlePilotUpdate(deps: PilotBotDeps, update: unknown): Promise<PilotOutcome>;

// pilot-format.ts
export interface PilotCardInput { itemId: string; title: string; type: string; summary: string | null; summaryPoints: Array<{ label: string; text: string }> | null; sourceUrl: string | null }
export function formatPilotCard(card: PilotCardInput): { text: string; replyMarkup: InlineKeyboardMarkup };
export function formatPilotList(items: MemberItem[], heading: string): string;
export const PILOT_TEXT: { intro: string; registered: string; full: string; limited: string; verifying: string; stillVerifying: string; help: string; searchUsage: string; notFound: string; deleted: string; objectGone: string; failed: string; listEmpty: string; searchEmpty: string };
```

- 处理顺序（`handlePilotUpdate`）：
  1. `classifyPilotUpdate`；`ignored` 直接返回。
  2. `findMemberByTelegramId(from.telegramUserId)`。
  3. **没有账号**：`register` 按钮 → `registerPilot({ maxMembers })`。成功或 `exists` → 回 `registered`（编辑按钮所在消息，去掉按钮）；`full` → 回 `full`。其他任何更新 → 发 `intro`，附「注册」按钮（`encodePilotCallback("register")`）。不写 capture。
  4. **owner 行**：返回 `ignored`（理论上不会出现，见 R1）。
  5. **停用**：返回 `blocked`，不调用任何 api（R11）。
  6. **投递**（image / url / text）：`countRunsToday >= dailyLimit` → 回 `limited`，返回 `limited`，不下载、不提交。否则图片先 `downloadTelegramImage`；`submitCapture({ ..., memberId })`。
     - 非重复：发 `verifying` 回执，`recordTelegramReceipt`，返回 `submitted`。
     - 重复（R9，总审查后修订顺序）：`hasActiveRun` → 回 `stillVerifying`；否则 `restoreDuplicateItem` 有结果 → 发 `formatPilotCard` 卡片，返回 `restored`；都没有 → 再查一次限额，`queueAnalysisRun`，发 `verifying` 回执并 `recordTelegramReceipt`，返回 `submitted`。
  7. **命令**：`start`、`help` → `help`；`list` → `listMemberItems(10)`；`search` 有参数 → `searchMemberItems(10)`，无参数 → `searchUsage`；其他命令 → `help`。
  8. **按钮**：先 `answerCallbackQuery`。`register`（已注册）→ 回 `registered`。`delete` → `deleteMemberItem`，成功编辑卡片为 `deleted`，否则提示 `notFound`。`reject` → `getMemberItem` 不存在提示 `notFound`；`isCaptureObjectPurged` → 提示 `objectGone`；超限提示 `limited`；否则 `rejectMatch`，把卡片编辑为 `verifying`，并用当前消息 id 调 `recordTelegramReceipt`，返回 `rejected`。
- 文案（口语、简短；实现者可以微调措辞，但必须包含以下信息）：
  - `intro`：能做什么（发截图、链接或文字，帮你核实这个 AI 工具 / 玩法是什么、靠不靠谱，并收进你的收藏）；截图保存 30 天，只有你自己能看到；识别出的、关于这个东西本身的事实会进入共享档案；点下面的按钮注册后才能使用。
  - `full`：「试点名额已满，暂时不能注册。」
  - `limited`：「今天的验证次数用完了，明天再来。」
  - `verifying`：「收到，验证中…」
  - `objectGone`：「原图已过期，请重新发一次截图。」
- 试点卡片（R5）：标题加粗；类型用 `typeLabel(type, "zh")`；摘要；`summaryPoints` 前 3 条；有 `sourceUrl` 时附「来源」链接。全部内容 `escapeHtml`，总长不超过 `TELEGRAM_MESSAGE_MAX_LEN`。按钮一行两个：「删除」→ `pd|itemId`，「不是这个」→ `pn|itemId`。不出现匹配方式。

- [ ] **Step 1: 写失败的测试**（假 pool、假 api；每个用例断言发出的 api 调用和写库语句）：
  - 未注册用户发图片 → 只发一条 `intro` 消息，带 `pr` 按钮；没有调用 `getFile` 或 `submitCapture`。
  - 未注册用户点 `pr` → 调 `registerPilot`，参数 `maxMembers` 等于 deps；`full` → 回 `PILOT_TEXT.full`；`exists` → 回 `registered`。
  - 停用成员发消息或点按钮 → 返回 `blocked`，api 没有任何调用。
  - 用量 `19` → 正常提交；用量 `20`（等于 `dailyLimit: 20`）→ 回 `limited`，没有调用 `getFile` / `submitCapture`。
  - 正常投递：`submitCapture` 收到 `memberId`；回执文案是 `verifying`；`recordTelegramReceipt` 用回执消息 id。
  - 重复投递：能恢复 → 发卡片，按钮数据为 `pd|itm_1`、`pn|itm_1`；不能恢复且有进行中 run → `stillVerifying`；都没有 → `queueAnalysisRun` 后回 `verifying`。
  - `/list`、`/search 关键词`、`/search`（无参数）、`/add`（未知）分别调用对应函数或回对应文案；`listMemberItems` / `searchMemberItems` 的 memberId 是当前成员。
  - `pd|itm_x` 而 `deleteMemberItem` 返回 false → 提示 `notFound`，不编辑消息。
  - `pn|itm_x`：原图已清理 → 提示 `objectGone`，不调 `rejectMatch`；用量已满 → 提示 `limited`；正常 → `rejectMatch(pool, memberId, "itm_x")`，消息编辑为 `verifying`，`recordTelegramReceipt` 用按钮所在消息 id。
  - 任一依赖抛错 → 返回 `failed`，回 `PILOT_TEXT.failed`，函数本身不抛。
  - `pilot-format.test.ts`：卡片转义 `<`、`&`；只显示前 3 条要点；没有 `sourceUrl` 时没有来源行；文本里不含 `exact`、`anchor`、`vector`、`new` 这类匹配方式字样。
  - `capture.test.ts` 现有用例全部仍然通过（owner 行为不变）。

- [ ] **Step 2: 运行确认失败**：`npx vitest run lib/telegram/pilot-bot.test.ts lib/telegram/pilot-format.test.ts lib/telegram/capture.test.ts` → FAIL
- [ ] **Step 3: 实现** `pilot-format.ts`、`pilot-bot.ts`，以及 `capture.ts` 的导出改动。
- [ ] **Step 4: 运行确认通过** → PASS
- [ ] **Step 5: Commit** `feat(telegram): pilot entry — registration, capture, list, search, delete, reject (AJ-1637)`

---

### Task 5: 试点结果推送

**Files:**
- Create: `lib/telegram/pilot-notify.ts`
- Modify: `lib/telegram/notify.ts`（`runNotifyTick` 末尾调用试点推送）
- Test: `lib/telegram/pilot-notify.test.ts`、`lib/telegram/notify.test.ts`

**Interfaces:**
- Consumes: Task 4 的 `formatPilotCard`、`PILOT_TEXT`；`isMessageNotModified`（`notify.ts`）。
- Produces: `export async function runPilotNotify(deps: NotifyTickDeps, signal: AbortSignal): Promise<"idle" | "notified" | "error">`

- 选取：`analysis_runs` 中 `kind = 'analysis'`、`state IN ('done','failed')`、`notified_at IS NULL`，对应 capture 的 `member_id <> 'mem_owner'`，且 `telegram_chat_id`、`telegram_message_id` 都不为空；按 `finished_at` 排序，每次最多 10 条。每条 capture 只取最新一条这样的 run，同一 capture 更早的未推送 run 一并标记已推送。
- `done`：取这条 capture 的收藏（`member_items.capture_id = 这条`，`member_id = capture 的成员`）；该收藏已删除时，取同一成员同一档案的存活收藏（R9 和 A1-2 的 `attach` 会出现这种情况）。拼成卡片，编辑回执消息；编辑失败（消息不存在等）改为新发一条，并把新消息 id 写回 `captures.telegram_message_id`。`isMessageNotModified` 视为成功。找不到任何存活收藏 → 发 `PILOT_TEXT.failed`。
- `failed`：`error_code = 'OBJECT_UNAVAILABLE'` 发 `objectGone`，其他发 `failed`。
- 每条推送完成后设置 `analysis_runs.notified_at = now()`。发送遇到临时错误（网络、429、5xx）时不标记，返回 `"error"`，下次重试。
- 消息只发往 capture 自己的 `telegram_chat_id`，不回退到 owner chat。
- `runNotifyTick` 在现有 owner 推送之后调用 `runPilotNotify`；两者任一为 `"notified"` 则返回 `"notified"`，任一为 `"error"` 则返回 `"error"`，都为 `"idle"` 才返回 `"idle"`。owner 部分的查询和行为不变。

- [ ] **Step 1: 写失败的测试**：
  - 选取 SQL 含 `member_id <> 'mem_owner'`（或参数化的等价写法）和 `kind = 'analysis'`。
  - `done` 且收藏存活：`editMessageText` 的 chatId 是 capture 的 chat，文本来自 `formatPilotCard`，之后 `notified_at` 被设置。
  - 收藏已删、同档案另有存活收藏 → 用那条收藏的 item id 生成按钮。
  - 编辑报「message to edit not found」→ 改为 `sendMessage`，并把新 id 写回 capture。
  - `failed` + `OBJECT_UNAVAILABLE` → 文本为 `objectGone`；其他错误 → `failed`。
  - 发送遇到 500 → 不设置 `notified_at`，返回 `"error"`。
  - `notify.test.ts`：owner 现有用例全部通过；新增一个用例证明 owner 推送为 idle、试点推送为 notified 时 `runNotifyTick` 返回 `"notified"`。

- [ ] **Step 2: 运行确认失败**：`npx vitest run lib/telegram/pilot-notify.test.ts lib/telegram/notify.test.ts` → FAIL
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 运行确认通过** → PASS
- [ ] **Step 5: Commit** `feat(telegram): push pilot results to the member's own chat (AJ-1637)`

---

### Task 6: 接入轮询，owner 新命令

**Files:**
- Modify: `lib/telegram/loop.ts`（`not-owner` 改交给试点入口）
- Modify: `lib/telegram/commands.ts`（`/members`、`/block`、`/unblock`）
- Modify: `scripts/worker.ts`（组装 `PilotBotDeps`）
- Test: `lib/telegram/loop.test.ts`、`lib/telegram/commands.test.ts`

**Interfaces:**
- Consumes: Task 4 的 `handlePilotUpdate`、`PilotBotDeps`；`listMembers`、`setMemberStatus`、`OWNER_MEMBER_ID`（`lib/members/members.ts`）；Task 1 的配置项。
- `TelegramLoopDeps` 新增 `pilot: PilotBotDeps`；`TelegramLoopHandlers` 新增 `handlePilotUpdate`。`dispatch` 里 `classifyUpdate` 返回 `ignored` 且 `reason === "not-owner"` 时，调用 `handlers.handlePilotUpdate(deps.pilot, update)`；它的 `ignored` 结果仍计入 `ignoredCounts`（键名 `pilot:<reason>`）。其他 `ignored` 原因的处理不变。
- `CommandDeps` 保持等于 `SearchDeps`（已含 `pool` 和 `api.sendMessage`），新命令只用这两样。
- `/members`：每行一个成员：显示名（无则「未命名」）、角色、状态、近 7 天投递数、成员 id、Telegram id；没有试点成员时回「还没有试点成员」。
- `/block <id>` / `/unblock <id>`（R7、R8）：参数为空回用法；按成员 id 或 Telegram id 找到成员，owner 不可停用（回「不能停用 owner」）；找不到回「没找到这个成员」；成功回「已停用 <显示名>」/「已恢复 <显示名>」。

- [ ] **Step 1: 写失败的测试**：
  - `loop.test.ts`：一条来自非 owner chat 的私聊更新会调用 `handlePilotUpdate`，不会调用 owner 的 4 个 handler；owner chat 的更新不会调用 `handlePilotUpdate`；`handlePilotUpdate` 抛错时 offset 仍然前进。
  - `commands.test.ts`：`/members` 输出包含成员 id 和近 7 天数；`/block mem_x` 调 `setMemberStatus(pool, "mem_x", "blocked")`；`/block 12345` 先按 Telegram id 找到成员再停用；`/block mem_owner` 回「不能停用 owner」且不调 `setMemberStatus`；`/unblock` 调用 `"active"`；`/block` 无参数回用法。
- [ ] **Step 2: 运行确认失败**：`npx vitest run lib/telegram/loop.test.ts lib/telegram/commands.test.ts` → FAIL
- [ ] **Step 3: 实现**，`scripts/worker.ts` 用 `config.pilotMaxMembers`、`config.pilotDailyLimit`、`config.pipeline`、现有 `objects` 组装 `pilot`。
- [ ] **Step 4: 运行确认通过** → PASS；再跑 `npm run typecheck`。
- [ ] **Step 5: Commit** `feat(telegram): route non-owner chats to the pilot entry; /members /block /unblock (AJ-1637)`

---

### Task 7: 试点管线的分析后查重

**Files:**
- Modify: `lib/analysis/pilot.ts`
- Modify: `lib/worker/pipelines.ts`、`scripts/worker.ts`（把 doc 阈值传进 `PilotDeps`）
- Test: `lib/analysis/pilot.test.ts`、`lib/worker/pipelines.test.ts`

**Interfaces:**
- Consumes: `matchVector(db, embedding, threshold, { excludeEntityIds })`（`lib/entities/match.ts`）；`config.entityMatchDocThreshold`。
- `PilotDeps` 新增 `docThreshold: number`。
- `runAnalysisLease` 的第 4 个参数由 `queryThreshold: number | null` 改为 `thresholds: { query: number | null; doc: number }`，试点分支传 `{ ...deps, queryThreshold: thresholds.query, docThreshold: thresholds.doc }`；`scripts/worker.ts` 传 `{ query: config.entityMatchQueryThreshold, doc: config.entityMatchDocThreshold }`。同步更新 `lib/worker/pipelines.test.ts`。
- 在漏匹配分支里，embedding 算出来以后、进入新建档案的事务之前：`embedding` 不为 null 时，调用 `matchVector(deps.pool, embedding, deps.docThreshold, { excludeEntityIds })`（`excludeEntityIds` 与前面锚点、向量匹配用的同一份）。命中则走和命中分支相同的 `attach(db, entityId, "vector", score)`（在 lease 事务里），不调用 `createEntity`，并同样触发 R5 来源事实刷新；返回 `{ entityId, itemId, method: "vector" }`。没命中或 `matchVector` 抛错（只记日志）→ 维持现有新建档案流程。embedding 为 null 时不查重。

- [ ] **Step 1: 写失败的测试**：
  - 分析后 `matchVector` 返回 `{ entityId: "ent_old", score: 0.97 }` → 没有调用 `createEntity`；`saveMemberItem` 的 `method` 为 `"vector"`、`score` 为 `0.97`；返回 `method: "vector"`。
  - `matchVector` 返回 null → 照常新建档案，`method: "new"`。
  - force_new 运行（有被否决的档案）→ 传给 `matchVector` 的 `excludeEntityIds` 包含被否决的档案 id。
  - `matchVector` 抛错 → 仍然新建档案，run 不失败。
  - embedding 为 null → 不调用分析后的 `matchVector`。
- [ ] **Step 2: 运行确认失败**：`npx vitest run lib/analysis/pilot.test.ts` → FAIL
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 运行确认通过** → PASS
- [ ] **Step 5: Commit** `feat(analysis): post-analysis card-to-card dedupe for pilot submissions (AJ-1637)`

---

### Task 8: 全量检查与真实路径验证

- [ ] **Step 1: 全量检查**

Run: `npm run typecheck && npm run lint && npx vitest run && npm run build`
Expected: 全部通过

- [ ] **Step 2: 真实路径验证（需要 Owner 参与）**

用测试 bot 走一遍：注册 → 投递截图 → 收卡 → 用另一个账号投同一个东西，命中同一份档案 → 删除 → 「不是这个」→ 第 21 次投递被限额拒绝 → owner 的 `/members`、`/block` 生效，被停用的账号不再收到回复 → owner 原有流程（投递、keep/discard、`/pending`）正常。

需要 Owner 提供：一个测试 bot 的 token（BotFather 新建，经 stdin 输入，不落盘）、第二个 Telegram 账号、一个临时 Neon branch（用完删除）。这一步在合并前和 Owner 约时间做，结果写进 PR。

- [ ] **Step 3: PR 与上线**

开 PR，描述里写清 R1–R11 和验证结果。本次没有迁移，合并后 Railway 自动部署。部署后在生产 bot 上用 owner 账号回归一次，并确认非 owner 账号能看到注册说明。

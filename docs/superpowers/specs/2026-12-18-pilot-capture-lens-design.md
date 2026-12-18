# 试点投递借鉴 Lens：多候选选择、先回识别、图片说明、回复追问（2026-12-18）

来源：`docs/design/google-lens-reference-2026-12-18.md` 的建议 1–4。Owner 2026-12-18 在会话中确认「记录然后做 1-4」。

范围只在**试点成员**（非 owner）的 Telegram 路径：`lib/telegram/pilot-*`、`lib/analysis/pilot.ts`、pilot 推送。owner 的投递、卡片和命令行为不变。

## 目标

1. 截图里并列着几样东西时，先让用户选要核实哪一个，再花分析成本。
2. 首次分析时，识别完成就告诉用户认成了什么，并允许在分析前喊停。
3. 用户发图时写的说明（caption）不再丢掉：用来选中目标，也当作问题回答。
4. 回复一张卡片（或回复一条回答）就是针对这份档案提问，回答只依据档案内容。

成功的标志：试点指标「不是这个」点击率下降；用户的说明和追问有回应。

## 不做

- 「全部都核实」按钮（一次建 N 份档案，成本不可控）。
- 文字 / 链接投递的多候选（只对截图做）。
- 追问的多轮上下文：每个问题只带档案，不带之前的问答。
- 追问用联网搜索：只依据档案已有字段，答不了就直说。

## 1. 多候选选择

**识别输出。** 试点的截图识别（vision）在原有字段外多输出三项（只用于试点，owner 的 vision 提示词和 schema 不变）：

- `subject`：图里主要对象的短名称（≤80 字），给第 2 节的「认出来是」用。
- `candidates`：图里**并列呈现**的不同对象（如「10 个必装工具」列表、一条推文点名几个工具），每项 `{ name, hint }`，`hint` 是图中可见的仓库、网址、作者等线索；只围绕一个主体、其余只是顺带提到时，只列这一个。最多 6 项，与选择按钮数相同，保证识别出的每一项都能选。
- `focus`：用户说明明确指向其中一项时，给它的下标；否则 null。

**流程（`runPilotPipeline`）。** 完全相同匹配（exact）之后、锚点匹配之前判断：

- 本次运行带 `choice`（用户已选）：以所选对象为目标，见下。
- `candidates` ≥ 2 且 `focus` 为空：把候选写进本次运行的 `candidates` 列，记 `captures.subject_count`，以 `NEEDS_CHOICE` 结束运行（不做锚点、向量匹配和分析）。
- `focus` 有效：以 `candidates[focus]` 为目标，同样记 `captures.subject_count`（这张图对其他成员仍是多主体）。
- 其他：照旧。

**以某个对象为目标时：** 锚点只取所选项 `hint` 和投递本身的 url / 文字（不取识别的 `source_hints`，它含其他候选）；向量匹配用「名称 + 线索」；搜索词用「名称 + 线索」；分析提示词加一段「图里有多个对象，用户要核实的是：X（线索）。卡片只写这一个」；新档案的锚点同样排除识别的 `source_hints`。

**容错。** 看图模型只在提示词里看到 schema，不受强制。schema 的上限放宽（候选 ≤50、名称 ≤400 字），由代码去掉空名、截断到 80 / 200 字、最多保留 6 项，列表超长不会让整次运行失败。

**选择消息。** 推送把 `NEEDS_CHOICE` 的运行显示为「这张图里有好几个，你想核实哪一个？」，每个候选一个按钮（最多 6 个，名称截到 30 字），外加「都不是」。回调 `pk|<runId>|<下标>`，「都不是」为 `pk|<runId>|x`。

**按下按钮（`pilot-bot`）。** 校验运行属于该成员的投递、是这条投递最新的分析运行、状态为 `NEEDS_CHOICE`、当前没有进行中的运行，否则提示「这条已经处理过了」。新建运行，`choice` 为所选候选，`force_new` 和 `reject_entity_id` 沿用上一次运行。消息改成「好，核实「X」…」。「都不是」只把消息改成「好的，这张先不核实了。想核实图里别的，在截图下面写一句是哪个，再发一次。」，不建运行。

**复用识别结果。** 带 `choice` 的运行优先读同一投递最近一次成功的 vision 步骤输出，不再调一次看图模型；读不到或解析失败时才重新识别。

**相同图片的复用。** `matchExact` 加选项：试点路径只匹配 `subject_count` 不大于 1 的投递。否则第二个人发同一张列表截图，会被静默套上第一个人选的档案。

**限额。** `NEEDS_CHOICE` 的运行计 1 次；带 `choice` 的运行不计。一张图总共计 1 次。

## 2. 先回识别结果

只在未命中、即将联网搜索和分析时触发；命中已有档案本来就快，不改。

- `PilotDeps` 加可选钩子 `onIdentified({ captureId, runId, label })`，`label` 是所选候选名或 `subject`。worker 在 daemon 模式下接上 Telegram：把这条投递的回执消息改成「认出来是：**X**\n正在核实，通常一两分钟。」，挂「不是这个」按钮（回调 `px|<runId>`）。尽力而为，5 秒超时，失败只记日志，不影响运行。
- 按下「不是这个」：校验运行属于该成员、仍在排队或运行中、且分析（reason）步骤尚未成功，置 `analysis_runs.cancel_requested = true`，消息改成「好的，这次先不核实了。可以在截图下面写一句你想核实的是哪个，再发一次。」。运行已结束或分析已完成则提示「已经核实完了」（卡片马上就到，不能说已停止）。
- 流水线在联网搜索前、分析前，以及最后写档案的事务内（持有运行行锁之后）各查一次 `cancel_requested`，为真则以 `CANCELLED` 结束，不建档案、不进收藏。推送对 `CANCELLED` 用同一句文案（消息已是这句时 Telegram 返回 not modified，视为成功）。
- `CANCELLED` 的运行不计入限额（认错的是模型）。

## 3. 图片说明（caption）

- `pilot-router` 读取图片（photo 和图片 document）的 `caption`，截到 1000 字，作为 `note`。
- `submitCapture` 接受可选 `note`：新投递写入 `captures.note`；重复投递时，在同一事务里用新说明覆盖。
- 试点 vision 提示词带上「用户发图时写的说明」，用于决定 `focus`。
- 有说明的投递在运行入队（或卡片复用）之后建一条待回答问题（见第 4 节，来源 `caption`），避免被上一次运行的状态误判。回答模型先判断说明是不是一个问题：不是（例如「第三个」「看看这个」）就静默跳过，是就回答。
- 重复投递的截图带了新说明：说明更新；若直接复用了已有卡片，同样建一条 `caption` 问题。

## 4. 回复追问

**入口。** 试点成员的文字消息带 `reply_to_message` 且不是命令时，按以下顺序找档案：

1. 被回复消息的按钮里有 `pd|<itemId>`（卡片）→ 该收藏。
2. 被回复消息是某条回答（`member_questions.answer_message_id`）→ 该问题的收藏。
3. 被回复消息是某条投递的回执（`captures.telegram_message_id`）→ 该投递当前的收藏。回执从未变成卡片（还在核实、选择消息、已停止、失败）时视为找不到。

都找不到就按普通文字投递处理（现状）。找到档案但成员的收藏已删除，回「找不到这条收藏，可能已经删掉了。」。

**处理。** 超过每日提问限额（`PILOT_DAILY_QUESTIONS`，默认 20，按上海日历日）回「今天的提问次数用完了，明天再来。」。否则建一条 `pending` 问题，回执「我查一下这份档案…」（回复用户的问题消息），记下回执消息 id。

**回答（worker 主循环新增 question tick）。** 每次领一条：`pending`，或 `waiting` 且其投递最新分析运行已 `done`。`waiting` 超过 24 小时、或投递最新运行以 `NEEDS_CHOICE` 之外的原因失败，直接 `skipped`。超时 5 分钟仍为 `running` 的可重领。

- 档案：通过收藏（`caption` 问题按投递解析当前收藏）读 `title`、`type`、`summary`、`summary_points`、`source_url`、`source_facts`、`card.public_card`。不读 owner 库、不读其他成员数据。
- 模型：DeepSeek，结构化输出 `{ is_question: boolean, answer: string(≤600) }`，60 秒超时，解析失败重试一次。
- 提示词要点：只依据档案回答；档案里没有就直说没有，并指出该去哪里查（如来源链接）；不编造；纯文本、中文、300 字以内。`caption` 问题先判断是不是问题。
- 结果：`answered`（写回答和 token 用量）、`skipped`（caption 不是问题）、`failed`。

**推送（pilot 推送新增一段，在卡片推送之后）。** 选 `answered` / `failed` 且未推送的问题；`caption` 问题要求其投递最新运行已推送（卡片先到）。`reply` 问题编辑回执为回答，失败回退为新消息；`caption` 问题发新消息并回复卡片。`failed` 显示「没能回答这个问题，请稍后再问。」。发出的消息 id 记到 `answer_message_id`。回答消息无按钮。

**提示用户。** 试点卡片末尾加一行「有问题可以直接回复这条消息问我。」；`/help` 和注册成功文案补一句「发图时可以写一句想核实哪个、想问什么」和回复提问的说明。

## 数据变更（迁移 020）

- `captures.note text`，`captures.subject_count smallint`。
- `analysis_runs.candidates jsonb`、`choice jsonb`、`cancel_requested boolean NOT NULL DEFAULT false`。
- `RUN_ERROR_CODES` 加 `NEEDS_CHOICE`、`CANCELLED`。
- 新表 `caphub_v2.member_questions`：`id`（`qst_`）、`member_id`、`capture_id`、`item_id`（可空）、`source`（`reply` / `caption`）、`question`、`state`（`waiting` / `pending` / `running` / `answered` / `skipped` / `failed`）、`answer`、`chat_id`、`ask_message_id`、`receipt_message_id`、`answer_message_id`、`input_tokens`、`output_tokens`、`created_at`、`started_at`、`answered_at`、`notified_at`。按成员与日期、按 `state` 建索引；授权给 `caphub_v2_app`。
- 配置 `PILOT_DAILY_QUESTIONS`（默认 20）。

## 测试

全部走现有单元测试方式（不连真实数据库和模型）：

- 路由：caption 读取；回复消息识别出 `pd|` 收藏；`pk|`、`px|` 编解码与 64 字节上限。
- 流水线：≥2 候选且无 focus → `NEEDS_CHOICE` 并写入候选；focus 有效 → 以该项为目标（锚点、搜索词、提示词）；带 choice → 复用 vision 输出、不再调用 vision；`cancel_requested` → `CANCELLED`；识别后调用 `onIdentified`；`matchExact` 跳过多主体投递。
- 机器人：选择按钮的各种校验和新运行字段；「都不是」；取消按钮；回复提问的三种查找、限额、删除的收藏。
- 推送：选择消息和按钮；`CANCELLED` 文案；回答推送的顺序（caption 等卡片先到）、编辑与回退。
- question tick：领取条件、超时重领、`waiting` 过期、模型输出三种结果。
- 限额：`NEEDS_CHOICE` 计、`choice` 不计、`CANCELLED` 不计。

真实验证：临时 Neon branch 跑迁移；上线后用试点账号发一张多工具截图、一张带问题说明的截图、回复一张卡片提问。

## 留给实现的选择

- 按钮文字的截断、选择消息里是否附候选的线索。
- question tick 在主循环中的位置（放在普通分析之后、补充调研之前）。
- 回答消息是否带档案标题前缀。

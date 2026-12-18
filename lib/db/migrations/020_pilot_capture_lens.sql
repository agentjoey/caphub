-- AJ-1849–1852：试点投递借鉴 Lens——多候选选择、先回识别并可喊停、图片说明、回复追问。
-- 整个文件在 applyMigrations 的同一个事务里执行。

-- 用户发图时写的说明；识别出的并列对象个数（>1 的投递不参与跨成员的完全相同匹配）。
ALTER TABLE caphub_v2.captures
  ADD COLUMN note text,
  ADD COLUMN subject_count smallint;

-- candidates：以 NEEDS_CHOICE 结束时识别出的候选；choice：用户选定的候选；
-- cancel_requested：用户在分析前按了「不是这个」。
ALTER TABLE caphub_v2.analysis_runs
  ADD COLUMN candidates jsonb,
  ADD COLUMN choice jsonb,
  ADD COLUMN cancel_requested boolean NOT NULL DEFAULT false;

-- 试点成员针对某份档案的提问（回复卡片，或发图时写的说明）。
CREATE TABLE caphub_v2.member_questions (
  id text PRIMARY KEY,
  member_id text NOT NULL REFERENCES caphub_v2.members(id),
  capture_id text REFERENCES caphub_v2.captures(id) ON DELETE CASCADE,
  item_id text,
  source text NOT NULL CHECK (source IN ('reply','caption')),
  question text NOT NULL,
  state text NOT NULL CHECK (state IN ('waiting','pending','running','answered','skipped','failed')),
  answer text,
  chat_id text NOT NULL,
  ask_message_id text,
  receipt_message_id text,
  answer_message_id text,
  input_tokens integer,
  output_tokens integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  answered_at timestamptz,
  notified_at timestamptz,
  CHECK (source = 'caption' OR item_id IS NOT NULL),
  CHECK (source = 'reply' OR capture_id IS NOT NULL)
);
CREATE INDEX member_questions_member_day ON caphub_v2.member_questions(member_id, created_at);
CREATE INDEX member_questions_open ON caphub_v2.member_questions(state, created_at)
  WHERE state IN ('waiting','pending','running') OR notified_at IS NULL;
CREATE INDEX member_questions_answer_message ON caphub_v2.member_questions(chat_id, answer_message_id)
  WHERE answer_message_id IS NOT NULL;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'caphub_v2_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON caphub_v2.member_questions TO caphub_v2_app;
  END IF;
END $$;

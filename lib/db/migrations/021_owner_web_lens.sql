-- AJ-1853：owner 网页端——识别结果在网页显示，卡片详情页提问。
-- 整个文件在 applyMigrations 的同一个事务里执行。

-- 流水线识别出的对象名，网页「最近投递」显示「认出来是」。
ALTER TABLE caphub_v2.analysis_runs ADD COLUMN identified_label text;

-- 网页提问挂在 owner 卡上，没有 Telegram chat。
ALTER TABLE caphub_v2.member_questions
  ADD COLUMN capability_id text REFERENCES caphub_v2.capabilities(id) ON DELETE CASCADE,
  ALTER COLUMN chat_id DROP NOT NULL;

-- 020 的约束是匿名的，按 Postgres 默认名替换。
ALTER TABLE caphub_v2.member_questions
  DROP CONSTRAINT member_questions_source_check,
  DROP CONSTRAINT member_questions_check,
  DROP CONSTRAINT member_questions_check1;
ALTER TABLE caphub_v2.member_questions
  ADD CONSTRAINT member_questions_source_check CHECK (source IN ('reply','caption','web')),
  ADD CONSTRAINT member_questions_target_check CHECK (
    (source <> 'reply' OR item_id IS NOT NULL)
    AND (source <> 'caption' OR capture_id IS NOT NULL)
    AND (source <> 'web' OR capability_id IS NOT NULL)
  ),
  -- 只有 owner 的问题（网页提问、网页投递的说明）可以没有 chat。
  ADD CONSTRAINT member_questions_chat_check CHECK (chat_id IS NOT NULL OR member_id = 'mem_owner');

CREATE INDEX member_questions_capability ON caphub_v2.member_questions(capability_id, created_at)
  WHERE capability_id IS NOT NULL;

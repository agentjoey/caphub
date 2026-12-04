-- AJ-1636（A1-2）：投递匹配档案——匹配方式、验证事件唯一化、纠错记录、强制重跑。
-- 整个文件在 applyMigrations 的同一个事务里执行。

-- 收藏记录是怎么匹配到档案的，以及相似度（仅 vector 有值）。
ALTER TABLE caphub_v2.member_items
  ADD COLUMN match_method text NOT NULL DEFAULT 'new' CHECK (match_method IN ('exact','anchor','vector','new')),
  ADD COLUMN match_score real;

-- 验证事件每次投递一条；纠错时改写这一条。
-- 外键名按 017 里内联 REFERENCES 的 Postgres 默认命名（<表>_<列>_fkey）。
ALTER TABLE caphub_v2.verification_events
  ADD CONSTRAINT verification_events_capture_id_key UNIQUE (capture_id);
ALTER TABLE caphub_v2.verification_events DROP CONSTRAINT verification_events_capture_id_fkey;
ALTER TABLE caphub_v2.verification_events
  ADD CONSTRAINT verification_events_capture_id_fkey FOREIGN KEY (capture_id)
  REFERENCES caphub_v2.captures(id) ON DELETE CASCADE;
ALTER TABLE caphub_v2.verification_events DROP CONSTRAINT verification_events_entity_id_fkey;
ALTER TABLE caphub_v2.verification_events
  ADD CONSTRAINT verification_events_entity_id_fkey FOREIGN KEY (entity_id)
  REFERENCES caphub_v2.entities(id) ON DELETE CASCADE;

-- 纠错后强制重跑：跳过完全相同和向量匹配，并排除被否定的档案。
ALTER TABLE caphub_v2.analysis_runs
  ADD COLUMN force_new boolean NOT NULL DEFAULT false,
  ADD COLUMN reject_entity_id text;

-- 误匹配记录。rejected_entity_id 不加外键：档案可能已被清理。
CREATE TABLE caphub_v2.entity_mismatches (
  id bigserial PRIMARY KEY,
  member_id text NOT NULL REFERENCES caphub_v2.members(id),
  capture_id text NOT NULL REFERENCES caphub_v2.captures(id) ON DELETE CASCADE,
  rejected_entity_id text NOT NULL,
  method text NOT NULL,
  score real,
  resolved_entity_id text,
  at timestamptz NOT NULL DEFAULT now()
);

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'caphub_v2_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON caphub_v2.entity_mismatches TO caphub_v2_app;
    GRANT USAGE ON SEQUENCE caphub_v2.entity_mismatches_id_seq TO caphub_v2_app;
  END IF;
END $$;

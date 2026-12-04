-- AJ-1635（A1-1）：多成员试点的数据底座——账号、共享档案、成员收藏、验证事件。
-- 只加不改：现有 owner 流程的行为不变，旧数据全部归到 mem_owner。

-- 账号。telegram_user_id 可空（owner 行没有），非空时唯一。
CREATE TABLE caphub_v2.members (
  id text PRIMARY KEY,
  telegram_user_id text UNIQUE,
  display_name text,
  role text NOT NULL CHECK (role IN ('owner','pilot')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
  registered_at timestamptz NOT NULL DEFAULT now(),
  consent_at timestamptz
);

-- 必须先插入 owner 行，再给 captures 加带外键的 member_id：
-- 这样存量 captures 行回填 DEFAULT 'mem_owner' 时外键才成立。
INSERT INTO caphub_v2.members (id, telegram_user_id, display_name, role, status, registered_at, consent_at)
VALUES ('mem_owner', NULL, 'owner', 'owner', 'active', now(), now());

-- 去重改为按成员：同一内容不同成员各自可以投递。
-- 约束名来自 001 里 dedupe_key 列上内联的 UNIQUE（Postgres 默认命名 <表>_<列>_key）。
ALTER TABLE caphub_v2.captures
  ADD COLUMN member_id text NOT NULL DEFAULT 'mem_owner' REFERENCES caphub_v2.members(id);
ALTER TABLE caphub_v2.captures DROP CONSTRAINT captures_dedupe_key_key;
ALTER TABLE caphub_v2.captures ADD CONSTRAINT captures_member_dedupe_key UNIQUE (member_id, dedupe_key);

-- 共享档案：同一个对象（工具、模型、项目……）所有成员共用一份。
CREATE TABLE caphub_v2.entities (
  id text PRIMARY KEY,
  title text NOT NULL,
  type text NOT NULL,
  card jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary text,
  summary_points jsonb,
  playbook jsonb,
  prompts jsonb,
  source_url text,
  source_facts jsonb,
  embedding vector(768),
  facts_refreshed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX entities_embedding_hnsw ON caphub_v2.entities USING hnsw (embedding vector_cosine_ops);

-- 锚点（规范化的名称 / 链接）到档案的映射，用来把新投递归并到已有档案。
CREATE TABLE caphub_v2.entity_anchors (
  anchor text PRIMARY KEY,
  entity_id text NOT NULL REFERENCES caphub_v2.entities(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 成员收藏：一个成员对一个档案至多一条有效收藏（软删除后可重新收藏）。
CREATE TABLE caphub_v2.member_items (
  id text PRIMARY KEY,
  member_id text NOT NULL REFERENCES caphub_v2.members(id),
  entity_id text NOT NULL REFERENCES caphub_v2.entities(id),
  capture_id text NOT NULL UNIQUE REFERENCES caphub_v2.captures(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX member_items_member_entity_active
  ON caphub_v2.member_items (member_id, entity_id) WHERE deleted_at IS NULL;

-- 验证事件：成员再次投递同一档案时记一笔，用于判断档案的热度和新鲜度。
CREATE TABLE caphub_v2.verification_events (
  id bigserial PRIMARY KEY,
  member_id text NOT NULL REFERENCES caphub_v2.members(id),
  entity_id text NOT NULL REFERENCES caphub_v2.entities(id),
  capture_id text NOT NULL REFERENCES caphub_v2.captures(id),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX verification_events_entity_at ON caphub_v2.verification_events (entity_id, at);

-- owner 的 capability 可关联到档案；删除档案时默认 RESTRICT。
ALTER TABLE caphub_v2.capabilities ADD COLUMN entity_id text REFERENCES caphub_v2.entities(id);
CREATE INDEX capabilities_entity ON caphub_v2.capabilities (entity_id);

-- 新表需要显式授权（表级授权只对 001 时已存在的表生效）。app 角色在带外创建，
-- 部分环境里可能还不存在，所以与 004/005/006 一样加守卫。
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'caphub_v2_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      caphub_v2.members,
      caphub_v2.entities,
      caphub_v2.entity_anchors,
      caphub_v2.member_items,
      caphub_v2.verification_events
    TO caphub_v2_app;
    GRANT USAGE ON SEQUENCE caphub_v2.verification_events_id_seq TO caphub_v2_app;
  END IF;
END $$;

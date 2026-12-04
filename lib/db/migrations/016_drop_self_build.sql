-- AJ-1633：去掉"自研"概念。usage 仍是 integrate / reference 两值，只删自研进度（007 的
-- progress / progress_link / progress_at）和自研笔记（013 的 build_notes）。
-- 唯一一条 build note 已在删除前导出到 docs/archive/（见 commit ecc6b1d）。

-- 全文检索不再拼 build_notes。生成列表达式不能就地修改，只能 drop 后重建（会连带 drop 掉
-- capabilities_search 这个 GIN 索引，下面重建）——与 012、013、014 的做法一致。
-- 必须先 drop search：它依赖 build_notes 列和旧函数。
ALTER TABLE caphub_v2.capabilities DROP COLUMN search;
DROP FUNCTION caphub_v2.capability_search_text(text, text, text[], jsonb, jsonb, jsonb, jsonb);

-- 保持 IMMUTABLE：只对本函数自身参数做标准 SQL 强转与拼接，无目录查询，不依赖会话或 locale。
-- 与 014 的函数体相同，只去掉 build_notes。
CREATE FUNCTION caphub_v2.capability_search_text(title text, summary text, tags text[], playbook jsonb, summary_points jsonb, prompts jsonb) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT coalesce(title,'') || ' ' || coalesce(summary,'') || ' ' || coalesce(array_to_string(tags,' '),'') || ' ' || coalesce(playbook::text,'') || ' ' || coalesce(summary_points::text,'') || ' ' || coalesce(prompts::text,'') $$;

ALTER TABLE caphub_v2.capabilities ADD COLUMN search tsvector GENERATED ALWAYS AS (
  to_tsvector('simple'::regconfig, caphub_v2.capability_search_text(title, summary, tags, playbook, summary_points, prompts))
) STORED;
CREATE INDEX capabilities_search ON caphub_v2.capabilities USING gin(search);

-- 007 的部分索引建在 progress 上；drop 列会连带删掉它和列上的 CHECK，这里显式写出便于审阅。
-- progress 是 text + CHECK，没有 enum 类型要清理；没有视图或触发器引用这些列。
DROP INDEX caphub_v2.capabilities_progress_idx;
ALTER TABLE caphub_v2.capabilities
  DROP COLUMN progress,
  DROP COLUMN progress_link,
  DROP COLUMN progress_at,
  DROP COLUMN build_notes;

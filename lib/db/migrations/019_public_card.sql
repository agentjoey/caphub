-- AJ-1638（A1-4）：owner 卡保存对外的档案字段（public_card，含 ai_related），
-- 新建 / 同步档案时复制到 entities.card.public_card。旧卡为 NULL，不回填。
-- 整个文件在 applyMigrations 的同一个事务里执行。

ALTER TABLE caphub_v2.capabilities ADD COLUMN public_card jsonb;

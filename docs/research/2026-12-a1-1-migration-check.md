# A1-1 迁移与回填验证（AJ-1635）

日期：2026-12-04。环境：临时 Neon 分支 `tmp-aj-1635`，从生产分支 `br-shiny-mode-b3z6ezub` 复制，验证完已删除。

## 迁移 017

| 检查项 | 迁移前 | 迁移后 |
|---|---|---|
| 保留卡片（`verdict='keep'` 且未删除） | 171 | 171 |
| 全部卡片 | 204 | 204 |
| 投递记录 | 204 | 204 |
| 投递记录的 `member_id` | 不存在 | 全部为 `mem_owner` |
| 应用角色 `caphub_v2_app` 对新表的写权限 | — | 有（以 `member_items` 的 INSERT 实测） |

保留卡片按类型分布，迁移前后一致：experience 18、model 10、other 1、plugin 5、prompt 35、skill 41、tool 61。

## 回填（`scripts/backfill-entities.ts`）

dry-run 时人工核对了所有多卡分组，发现 1 处误合：两张不同的抖音页面卡，只因为都带有平台首页锚点 `url:douyin.com` 就被并到一起。修复是不再使用不带路径的平台首页锚点（`15bd2c1`）。修复后重新回填，结果如下：

- 档案 187 份。没有关联到档案的卡片为 0，没有对应任何卡片的档案也为 0。
- 每份档案都有 embedding。
- 锚点 210 个。53 份档案没有锚点，都是提示词、经验这类没有外部地址的内容，各自单独成档。
- 再跑一次 dry-run，待处理卡片数为 0，说明脚本可以重复执行。

以下几处归并与数据本身有关，按现有规则予以接受：

- Laya 模型卡和讲它的 YouTube 视频卡被并在一起，因为视频卡也带了 Laya 的 repo 地址。
- 「花叔 Motion」卡的 `repo_url` 填的是另一个项目的地址，因此被并进了那个项目的档案。
- 两条 Midjourney 提示词之间有 `superseded_by` 关系，按规则并为同一份档案。

## 未做的检查

没有在 localhost 上打开 owner 网页做肉眼检查。理由是这次没有修改 owner 的任何读取路径：
- `capabilities` 表只新增了 `entity_id` 一列；
- owner 相关代码只有两处改动：投递去重按成员区分（owner 默认就是 `mem_owner`），以及 worker 启动时同步 owner 的 Telegram id。

保留卡片数量和类型分布与迁移前一致，作为替代证据。

## 生产上线顺序

以下每一步执行前都要先由 Owner 确认：

1. 在生产库执行迁移 017；
2. 运行 `npx tsx scripts/backfill-entities.ts`，先 dry-run，确认后再加 `--apply`；
3. 合并 PR；
4. 自动部署完成后，确认 worker 启动日志正常。

## 生产执行记录（2026-12-04）

Owner 确认后执行。数据库只有一个分支 `br-shiny-mode-b3z6ezub`，Owner 认定按 staging 处理。

1. 迁移 017：执行后保留卡片 171、投递记录 204，全部归 `mem_owner`，应用角色可写新表。
2. 回填：用临时角色 `tmp_backfill_aj1635`（只读，另加 `capabilities.entity_id` 的 UPDATE 和 `entities`、`entity_anchors` 的 INSERT/UPDATE）运行，用完已删除。
   - dry-run：187 组，其中 16 个多卡组，与临时分支一致。
   - `--apply` 后：档案 187，未关联卡片 0，空档案 0，缺 embedding 0。保留卡片 171、投递记录 204 不变。
   - 锚点 207 个，55 份档案无锚点。比上文的 210 / 53 少，是因为上文写于最后两轮锚点修复（`bd83618`）之前。多出的 2 份无锚点档案来自新规则：带 `?lang=` 的帮助页、GitHub 组织主页。另有 3 份是抖音首页或平台子域。

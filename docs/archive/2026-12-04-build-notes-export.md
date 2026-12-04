# 自研数据导出（2026-12-04，AJ-1633）

删除 `caphub_v2.capabilities.progress` 与 `build_notes` 两列之前，从生产库导出的全部非默认数据。
导出时：204 张卡中只有这 1 张的 `progress` 不是 `todo`，也只有它有构建笔记。

| 字段 | 值 |
|---|---|
| id | `cab_538970b8c6742e47` |
| title | Munder Difflin：本地多 agent 办公编排框架 |
| usage | reference |
| progress | building |

构建笔记（`build_notes`）：

```json
[
  {
    "at": "2026-09-20T23:38:27.529Z",
    "by": "claude",
    "text": "自研实现为 Pactify：对标 Munder Difflin 的本地多 agent 编排，prototype 已可跑通。"
  }
]
```

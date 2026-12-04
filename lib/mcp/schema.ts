import { PAGE_SIZE } from "../library/queries";

/**
 * JSON Schemas for the four MCP tools, published verbatim to clients via `tools/list`.
 * Descriptions are written for the calling agent, not for humans: they say when to reach
 * for the tool. Property shapes must match what `tools.ts`'s functions actually accept.
 */
export const TOOL_DEFS = [
  {
    name: "search_capabilities",
    description:
      "用自然语言在 Joey 的能力库里找相关能力（技能 / 工具 / 模型 / 提示词 / 经验）。开始做一个新功能、选型、或者怀疑'这事是不是已经有现成方案'时先查这里。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "自然语言描述，例如'网页滚动动效'" },
        limit: { type: "integer", minimum: 1, maximum: PAGE_SIZE, default: 10 },
        type: { type: "string", enum: ["skill", "experience", "plugin", "prompt", "tool", "model", "other"] },
        tags: { type: "array", items: { type: "string" } },
        usage: { type: "string", enum: ["integrate", "reference"] }
      },
      required: ["query"]
    }
  },
  {
    name: "get_capability",
    description:
      "按编号（如 SKL-0031 或 #31）取一张卡片的完整详情，包括 playbook、来源事实、开放问题、深度分析、提示词原文（prompts，promptUnresolved 为没能定位的条数）和面向普通用户的说明卡（publicCard，可能为 null）。已经从搜索里拿到编号、要看具体怎么用之前调用这个。",
    inputSchema: {
      type: "object",
      properties: {
        serial: { type: "string", description: "卡片编号，例如 SKL-0031 或 #31" }
      },
      required: ["serial"]
    }
  },
  {
    name: "list_recent",
    description: "列出最近新增的、已保留且生效中的卡片。想看看库里最近多了什么时用这个。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: PAGE_SIZE, default: 10 }
      }
    }
  },
  {
    name: "get_stats",
    description: "取库的整体统计（按类型计数、标签数、待处理数）。想要一个总览数字而不是列表时用这个。",
    inputSchema: {
      type: "object",
      properties: {}
    }
  }
] as const;

export type ToolName = (typeof TOOL_DEFS)[number]["name"];

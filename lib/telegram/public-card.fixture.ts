import type { StoredPublicCard } from "../analysis/card";

// Test fixture shared by the Telegram public-card tests.
export const PUBLIC_CARD: StoredPublicCard = {
  hook: "让 AI 自己写周报",
  does: [
    { trigger: "每周五下午", result: "自动汇总本周工作" },
    { trigger: "贴入会议记录", result: "提炼待办" },
    { trigger: "说一句话", result: "生成邮件草稿" }
  ],
  verified: ["官方仓库有 1.2k 星", "README 给出了完整示例"],
  good_for: ["运营同学", "项目经理"],
  not_for: ["不想配置环境的人"],
  setup: "config",
  cautions: ["需要自备 API key"],
  usage: [
    { kind: "install", text: "npx skills add weekly", basis: "source" },
    { kind: "prompt", text: "帮我写本周周报", basis: "inferred" },
    { kind: "step", text: "把结果粘贴到文档", basis: "inferred" }
  ]
};

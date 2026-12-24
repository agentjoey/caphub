import { describe, expect, it } from "vitest";
import { joinClauses } from "./join-clauses";

describe("joinClauses", () => {
  it("drops each clause's closing punctuation before the separator", () => {
    expect(joinClauses(["写网页、想让界面更专业的人。", "需要快速整理页面的人。"], "；")).toBe("写网页、想让界面更专业的人；需要快速整理页面的人");
    expect(joinClauses(["Solo devs.", "Small teams;"], "; ")).toBe("Solo devs; Small teams");
  });

  it("leaves unpunctuated clauses and inner punctuation alone", () => {
    expect(joinClauses(["用 Node.js 的人", "跑 v1.5 的团队"], "；")).toBe("用 Node.js 的人；跑 v1.5 的团队");
  });

  it("adds no separator around a single or an empty clause", () => {
    expect(joinClauses(["个人开发者。"], "；")).toBe("个人开发者");
    expect(joinClauses(["个人开发者", "。"], "；")).toBe("个人开发者");
  });
});

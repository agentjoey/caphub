// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { StoredPublicCard } from "../../lib/analysis/card";
import { PublicCard } from "./public-card";

afterEach(cleanup);

const card: StoredPublicCard = {
  hook: "一句话讲清这个工具",
  does: [
    { trigger: "写周报", result: "自动汇总" },
    { trigger: "查 PR", result: "列出待审" },
    { trigger: "跑测试", result: "给出失败原因" }
  ],
  verified: ["README 有示例", "最近一周有提交"],
  good_for: ["个人开发者"],
  not_for: ["团队协作"],
  setup: "ready",
  cautions: [],
  usage: [
    { kind: "install", text: "npx foo init", basis: "source" },
    { kind: "step", text: "在项目里运行一次", basis: "inferred" }
  ]
};

describe("PublicCard", () => {
  it("renders nothing without a card", () => {
    const { container } = render(<PublicCard card={null} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders hook, does, verified, fit, setup cost in order", () => {
    const { container } = render(<PublicCard card={card} />);
    const text = container.textContent ?? "";
    for (const s of ["一句话讲清这个工具", "能帮你干什么", "写周报", "自动汇总", "查 PR", "跑测试", "验证结论", "README 有示例", "适合", "个人开发者", "不适合", "团队协作", "上手成本", "装上即用", "用法"]) {
      expect(text).toContain(s);
    }
    expect(text.indexOf("能帮你干什么")).toBeLessThan(text.indexOf("验证结论"));
    expect(text.indexOf("验证结论")).toBeLessThan(text.indexOf("上手成本"));
    expect(text.indexOf("上手成本")).toBeLessThan(text.indexOf("用法"));
  });

  it("uses English labels for the en locale", () => {
    render(<PublicCard card={card} locale="en" />);
    expect(screen.getByText("What it does for you")).toBeTruthy();
    expect(screen.getByText("Ready to use")).toBeTruthy();
    expect(screen.getByText("From source", { exact: true })).toBeTruthy();
  });

  it("joins good_for / not_for with the locale separator", () => {
    const multi = { ...card, good_for: ["a。", "b。"], not_for: ["c", "d"] };
    const { unmount } = render(<PublicCard card={multi} />);
    expect(screen.getByText("a；b")).toBeTruthy();
    unmount();
    render(<PublicCard card={multi} locale="en" />);
    expect(screen.getByText("a; b")).toBeTruthy();
    expect(screen.getByText("c; d")).toBeTruthy();
  });

  it("shows 要配置 for config setups", () => {
    render(<PublicCard card={{ ...card, setup: "config" }} />);
    expect(screen.getByText("要配置")).toBeTruthy();
  });

  it("shows 注意 only when there are cautions", () => {
    const { rerender } = render(<PublicCard card={card} />);
    expect(screen.queryByText("注意")).toBeNull();
    rerender(<PublicCard card={{ ...card, cautions: ["需要 API key"] }} />);
    expect(screen.getByText("注意")).toBeTruthy();
    expect(screen.getByText("需要 API key")).toBeTruthy();
  });

  it("tags each usage item 原文 or 推断 and monospaces install/prompt text", () => {
    render(<PublicCard card={{ ...card, usage: [...card.usage, { kind: "prompt", text: "帮我跑一遍", basis: "source" }] }} />);
    expect(screen.getAllByText("原文")).toHaveLength(2);
    expect(screen.getAllByText("推断")).toHaveLength(1);
    expect(screen.getByText("npx foo init").tagName).toBe("CODE");
    expect(screen.getByText("帮我跑一遍").tagName).toBe("CODE");
    expect(screen.getByText("在项目里运行一次").tagName).not.toBe("CODE");
  });

  it("omits the 用法 section when usage is empty", () => {
    render(<PublicCard card={{ ...card, usage: [] }} />);
    expect(screen.queryByText("用法")).toBeNull();
  });

  it("renders model text as text, not markup", () => {
    const { container } = render(<PublicCard card={{ ...card, hook: "<script>alert(1)</script>" }} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
  });
});

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>
}));

import { CapabilityCard, wantsWide } from "./capability-card";

afterEach(cleanup);

const row = {
  id: "cab_1", captureId: "cap_1", title: "Scrapling 自适应爬虫框架", type: "skill", summary: "一个会自己适应页面结构变化的 Python 爬虫库。",
  summaryPoints: [], signals: [], suggestedVerdict: "keep", suggestedReason: "", confidence: 0.9, verdict: "keep", verdictBy: "auto",
  usage: "integrate", tags: ["web-scraping", "python", "crawler", "automation"], serial: 12, scenarios: [], score: 4, scoreReason: "成熟",
  status: "active", hasDeepAnalysis: false, createdAt: "2026-09-19T00:00:00.000Z", updatedAt: "2026-09-19T00:00:00.000Z",
  capture: { kind: "image", objectKey: "sha256/ab/" + "a".repeat(64), thumbKey: null, text: null, url: null }
} as const;

describe("CapabilityCard", () => {
  it("is one link to the capability, with its title, serial, summary lead and score", () => {
    const { container } = render(<CapabilityCard row={row as never} locale="zh" relativeTime="2 天前" />);
    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toBe("/library/cab_1");
    expect(screen.getByText("Scrapling 自适应爬虫框架")).toBeTruthy();
    expect(container.querySelector(".cap-card__serial")?.textContent).toBe("SKL-0012");
    expect(container.querySelector(".cap-card__kind")?.textContent).toBe("技能 · 直接整合");
    expect(screen.getByText("一个会自己适应页面结构变化的 Python 爬虫库。")).toBeTruthy();
    expect(screen.getByText("4/5")).toBeTruthy();
    // Three quiet tags, then +1.
    expect(screen.getByText("+1")).toBeTruthy();
  });

  const publicCard = {
    hook: "抓网页不怕改版", does: [{ trigger: "给它一个网址", result: "拿回结构化数据" }, { trigger: "页面改版", result: "自动重新定位元素" }],
    verified: ["开源"], good_for: ["爬虫"], not_for: ["零代码"], setup: "ready", cautions: [], usage: []
  };
  const summaryPoints = ["定位", "用法", "限制", "接入"].map((label) => ({ label, text: `${label}说明` }));

  it("leads with the public card's one-line hook when there is one", () => {
    render(<CapabilityCard row={{ ...row, publicCard } as never} locale="zh" relativeTime="2 天前" />);
    expect(screen.getByText("抓网页不怕改版")).toBeTruthy();
    expect(screen.queryByText(row.summary)).toBeNull();
  });

  it("shows what it does on a wide card only, falling back to the first three summary points", () => {
    const { container, rerender } = render(<CapabilityCard row={{ ...row, publicCard, summaryPoints } as never} locale="zh" relativeTime="2 天前" wide />);
    const labels = () => [...container.querySelectorAll(".cap-card__point-label")].map((el) => el.textContent);
    expect(labels()).toEqual(["给它一个网址", "页面改版"]);
    rerender(<CapabilityCard row={{ ...row, summaryPoints } as never} locale="zh" relativeTime="2 天前" wide />);
    expect(labels()).toEqual(["定位", "用法", "限制"]);
    rerender(<CapabilityCard row={{ ...row, summaryPoints } as never} locale="zh" relativeTime="2 天前" />);
    expect(labels()).toEqual([]);
  });

  it("asks for a wide cell only for a live 5/5 card with points", () => {
    const top = { ...row, score: 5, summaryPoints };
    expect(wantsWide(top as never)).toBe(true);
    expect(wantsWide({ ...top, score: 4 } as never)).toBe(false);
    expect(wantsWide({ ...top, summaryPoints: [] } as never)).toBe(false);
    expect(wantsWide({ ...top, status: "deprecated" } as never)).toBe(false);
  });

  it("says why a search result matched", () => {
    render(<CapabilityCard row={{ ...row, matchedBy: ["title", "semantic"] } as never} locale="zh" relativeTime="2 天前" />);
    expect(screen.getByText("命中").parentElement?.textContent).toBe("命中标题语义");
  });

  it("shows no match line outside a search", () => {
    render(<CapabilityCard row={row as never} locale="zh" relativeTime="2 天前" />);
    expect(screen.queryByText("命中")).toBeNull();
  });

  it("mutes a retired card", () => {
    const { container } = render(<CapabilityCard row={{ ...row, status: "deprecated" } as never} locale="zh" relativeTime="2 天前" />);
    expect(container.querySelector(".cap-card")?.hasAttribute("data-muted")).toBe(true);
  });

  it("shows no screenshot or media strip, whatever the capture kind", () => {
    const { container } = render(<CapabilityCard row={row as never} locale="zh" relativeTime="2 天前" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".cap-card__media")).toBeNull();
  });
});

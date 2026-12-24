// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const rerunAction = vi.fn();
const chooseCandidateAction = vi.fn();
const stopRunAction = vi.fn();

vi.mock("../actions", () => ({
  rerunAction: (...args: unknown[]) => rerunAction(...(args as [])),
  chooseCandidateAction: (...args: unknown[]) => chooseCandidateAction(...(args as [])),
  stopRunAction: (...args: unknown[]) => stopRunAction(...(args as []))
}));

import { RecentRow } from "./recent-row";
import type { RecentCapture } from "../../lib/captures/captures";

const base: RecentCapture = {
  id: "cap_1", kind: "image", source: "web", createdAt: "2026-09-19T00:00:00.000Z", runState: "failed",
  capabilityId: null, errorCode: "TIMEOUT", objectKey: "sha256/ab/" + "a".repeat(64), thumbKey: null, text: null, url: null,
  title: null, verdict: null, deleted: false, okSteps: [],
  runId: "run_1", identifiedLabel: null, candidates: null, cancelRequested: false
};

beforeEach(() => { rerunAction.mockReset(); chooseCandidateAction.mockReset(); stopRunAction.mockReset(); });
afterEach(cleanup);

describe("RecentRow", () => {
  it("shows a fallback error message when rerunAction throws", async () => {
    rerunAction.mockRejectedValueOnce(new Error("network down"));
    render(<RecentRow item={base} relativeTime="1 分钟前" />);
    fireEvent.click(screen.getByRole("button", { name: "重跑" }));
    await waitFor(() => expect(screen.getByText("重跑失败，请稍后再试。")).toBeTruthy());
  });

  it("does not link to the library when the capability is soft-deleted", () => {
    const item: RecentCapture = { ...base, runState: "done", errorCode: null, capabilityId: "cab_1", deleted: true };
    render(<RecentRow item={item} relativeTime="1 分钟前" />);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("links to the library when a capability exists and is not deleted", () => {
    const item: RecentCapture = { ...base, runState: "done", errorCode: null, capabilityId: "cab_1", deleted: false, title: "Scrapling" };
    const { container } = render(<RecentRow item={item} relativeTime="1 分钟前" />);
    // The title is the link (it covers the row through CSS); there is no separate 查看 button.
    expect(screen.getByRole("link", { name: "Scrapling" }).getAttribute("href")).toBe("/library/cab_1");
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(container.querySelector(".list-row[data-linked]")).toBeTruthy();
  });

  it("drops the default 已建卡 badge on a finished row but keeps the verdict", () => {
    const item: RecentCapture = { ...base, runState: "done", errorCode: null, capabilityId: "cab_1", verdict: "keep" };
    render(<RecentRow item={item} relativeTime="1 分钟前" />);
    expect(screen.queryByText("已建卡")).toBeNull();
    expect(screen.getByText("保留")).toBeTruthy();
  });

  it("keeps the run-state badge while the run is still going", () => {
    const item: RecentCapture = { ...base, runState: "queued", errorCode: null };
    render(<RecentRow item={item} relativeTime="1 分钟前" />);
    expect(screen.getByText("排队中")).toBeTruthy();
  });

  it("links to the review anchor instead of the library detail page when the card is pending", () => {
    const item: RecentCapture = { ...base, runState: "done", errorCode: null, capabilityId: "cab_1", verdict: "pending", deleted: false };
    render(<RecentRow item={item} relativeTime="1 分钟前" />);
    expect(screen.getByRole("link").getAttribute("href")).toBe("/review#cab_1");
  });

  it("shows a 已删除 badge instead of the verdict badge when soft-deleted", () => {
    const item: RecentCapture = { ...base, runState: "done", errorCode: null, capabilityId: "cab_1", verdict: "keep", deleted: true };
    render(<RecentRow item={item} relativeTime="1 分钟前" />);
    expect(screen.getByText("已删除")).toBeTruthy();
    expect(screen.queryByText("保留")).toBeNull();
  });

  it("shows where a running analysis is: finished stages, the current one, and the rest", () => {
    const item: RecentCapture = { ...base, runState: "running", errorCode: null, okSteps: ["vision"] };
    const { container } = render(<RecentRow item={item} relativeTime="刚刚" />);
    const list = screen.getByRole("list", { name: "分析中：第 2 步，共 4 步，搜索" });
    const states = Array.from(list.querySelectorAll("li")).map((li) => `${li.textContent}:${li.getAttribute("data-state")}`);
    expect(states).toEqual(["看图:done", "搜索:current", "分析:todo", "裁决:todo"]);
    expect(container.querySelector(".live-dot")).toBeTruthy();
  });

  it("marks a queued capture as live but shows no stages yet", () => {
    const item: RecentCapture = { ...base, runState: "queued", errorCode: null };
    const { container } = render(<RecentRow item={item} relativeTime="刚刚" />);
    expect(container.querySelector(".stages")).toBeNull();
    expect(container.querySelector(".live-dot")).toBeTruthy();
  });

  it("flags a row that just finished so it can flash once, then clears the flag", () => {
    vi.useFakeTimers();
    try {
      const running: RecentCapture = { ...base, runState: "running", errorCode: null, okSteps: ["vision", "search"] };
      const { container, rerender } = render(<RecentRow item={running} relativeTime="刚刚" />);
      const row = () => container.querySelector(".list-row")!;
      expect(row().hasAttribute("data-arrived")).toBe(false);
      rerender(<RecentRow item={{ ...running, runState: "done", okSteps: [], capabilityId: "cab_1", verdict: "keep" }} relativeTime="刚刚" />);
      expect(row().hasAttribute("data-arrived")).toBe(true);
      act(() => { vi.advanceTimersByTime(1700); });
      expect(row().hasAttribute("data-arrived")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not flash a row that was already done when the page first rendered", () => {
    const item: RecentCapture = { ...base, runState: "done", errorCode: null, capabilityId: "cab_1", verdict: "keep" };
    const { container } = render(<RecentRow item={item} relativeTime="刚刚" />);
    expect(container.querySelector(".list-row")!.hasAttribute("data-arrived")).toBe(false);
  });

  describe("identified, choice, stop (AJ-1853)", () => {
    const running: RecentCapture = { ...base, runState: "running", errorCode: null, okSteps: ["vision"], identifiedLabel: "Gamma" };

    it("a running analysis shows what it identified and offers 不是这个 until the reason step is done", async () => {
      stopRunAction.mockResolvedValueOnce({ ok: true, updatedAt: "x" });
      const { rerender } = render(<RecentRow item={running} relativeTime="刚刚" />);
      expect(screen.getByText("认出来是")).toBeTruthy();
      expect(screen.getByText("Gamma")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "不是这个" }));
      await waitFor(() => expect(stopRunAction).toHaveBeenCalledWith("run_1"));
      rerender(<RecentRow item={{ ...running, cancelRequested: true }} relativeTime="刚刚" />);
      expect(screen.getByRole("button", { name: "停止中" })).toHaveProperty("disabled", true);
      rerender(<RecentRow item={{ ...running, okSteps: ["vision", "search", "reason"] }} relativeTime="刚刚" />);
      expect(screen.queryByRole("button", { name: "不是这个" })).toBeNull();
    });

    it("a Telegram screenshot or a text capture never shows the label or the stop button", () => {
      render(<RecentRow item={{ ...running, source: "telegram" }} relativeTime="刚刚" />);
      expect(screen.queryByText("认出来是")).toBeNull();
      expect(screen.queryByRole("button", { name: "不是这个" })).toBeNull();
      cleanup();
      render(<RecentRow item={{ ...running, kind: "text" }} relativeTime="刚刚" />);
      expect(screen.queryByRole("button", { name: "不是这个" })).toBeNull();
    });

    it("no label yet: no kicker, no stop button", () => {
      render(<RecentRow item={{ ...running, identifiedLabel: null }} relativeTime="刚刚" />);
      expect(screen.queryByText("认出来是")).toBeNull();
      expect(screen.queryByRole("button", { name: "不是这个" })).toBeNull();
    });

    it("NEEDS_CHOICE shows one button per candidate plus 都不是, and chooses by index", async () => {
      chooseCandidateAction.mockResolvedValue({ ok: true, updatedAt: "x" });
      const item: RecentCapture = {
        ...base, errorCode: "NEEDS_CHOICE",
        candidates: [{ name: "Gamma", hint: "gamma.app" }, { name: "Suno", hint: "" }, { bad: true }]
      };
      render(<RecentRow item={item} relativeTime="刚刚" />);
      expect(screen.getByText("等你选")).toBeTruthy();
      expect(screen.getByText("图里有好几个，选一个核实：")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Gamma" }).getAttribute("title")).toBe("gamma.app");
      expect(screen.queryByText("失败")).toBeNull();
      expect(screen.queryByRole("button", { name: "重跑" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Suno" }));
      await waitFor(() => expect(chooseCandidateAction).toHaveBeenCalledWith("run_1", 1));
      fireEvent.click(screen.getByRole("button", { name: "都不是" }));
      await waitFor(() => expect(chooseCandidateAction).toHaveBeenCalledWith("run_1", "none"));
    });

    it("a rejected choice shows the action's message", async () => {
      chooseCandidateAction.mockResolvedValueOnce({ ok: false, reason: "CONFLICT", message: "这一条已经处理过了，刷新看看" });
      render(<RecentRow item={{ ...base, errorCode: "NEEDS_CHOICE", candidates: [{ name: "A", hint: "" }, { name: "B", hint: "" }] }} relativeTime="刚刚" />);
      fireEvent.click(screen.getByRole("button", { name: "A" }));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("这一条已经处理过了，刷新看看"));
    });

    it("CANCELLED shows 已停止 with the hint and 重跑, keeping the identified name", () => {
      render(<RecentRow item={{ ...base, errorCode: "CANCELLED", identifiedLabel: "Kling 2.0" }} relativeTime="刚刚" />);
      expect(screen.getByText("已停止")).toBeTruthy();
      expect(screen.getByText("Kling 2.0")).toBeTruthy();
      expect(screen.getByText("在说明里写清楚想核实哪个，再投一次；或者重跑。")).toBeTruthy();
      expect(screen.getByRole("button", { name: "重跑" })).toBeTruthy();
    });
  });
});

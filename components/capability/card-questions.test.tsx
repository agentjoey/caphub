// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const askCardAction = vi.fn();
const deleteQuestionAction = vi.fn();
vi.mock("../../app/actions", () => ({
  askCardAction: (...args: unknown[]) => askCardAction(...args),
  deleteQuestionAction: (...args: unknown[]) => deleteQuestionAction(...args)
}));

import { CardQuestions } from "./card-questions";

const q = (over: Record<string, unknown>) => ({
  id: "qst_1", source: "web", question: "能导出 PPT 吗？", state: "answered", answer: "能，导出 PPTX。",
  createdAt: "2026-12-18T06:00:00Z", answeredAt: "2026-12-18T06:01:00Z", answeredAtLabel: "2026-12-18 14:01", ...over
}) as never;

beforeEach(() => { askCardAction.mockReset(); deleteQuestionAction.mockReset(); });
afterEach(cleanup);

describe("CardQuestions (AJ-1853)", () => {
  it("asks with the trimmed question and clears the box on success", async () => {
    askCardAction.mockResolvedValueOnce({ ok: true, updatedAt: "x" });
    render(<CardQuestions capabilityId="cab_1" questions={[]} />);
    const input = screen.getByLabelText("问题") as HTMLInputElement;
    expect(screen.getByRole("button", { name: "提问" })).toHaveProperty("disabled", true);
    fireEvent.change(input, { target: { value: "  怎么装？ " } });
    fireEvent.click(screen.getByRole("button", { name: "提问" }));
    await waitFor(() => expect(askCardAction).toHaveBeenCalledWith("cab_1", "怎么装？"));
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("keeps the question and shows the message when asking fails", async () => {
    askCardAction.mockResolvedValueOnce({ ok: false, reason: "NOT_FOUND", message: "卡片不存在或已删除" });
    render(<CardQuestions capabilityId="cab_1" questions={[]} />);
    fireEvent.change(screen.getByLabelText("问题"), { target: { value: "怎么装" } });
    fireEvent.click(screen.getByRole("button", { name: "提问" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("卡片不存在或已删除"));
    expect((screen.getByLabelText("问题") as HTMLInputElement).value).toBe("怎么装");
  });

  it("lists answers, a waiting one, a failed one and a note's question; deletes by id", async () => {
    deleteQuestionAction.mockResolvedValueOnce({ ok: true, updatedAt: "x" });
    render(<CardQuestions capabilityId="cab_1" questions={[
      q({ id: "qst_w", state: "pending", answer: null, answeredAt: null, answeredAtLabel: null, question: "和 X 比呢？" }),
      q({}),
      q({ id: "qst_f", state: "failed", answer: null }),
      q({ id: "qst_c", source: "caption", question: "第三个能免费用吗", answer: "有免费额度。" })
    ]} />);
    expect(screen.getByText("正在查…")).toBeTruthy();
    expect(screen.getByText("能，导出 PPTX。")).toBeTruthy();
    expect(screen.getByText("没能回答这个问题，可以再问一次。")).toBeTruthy();
    expect(screen.getByText("投递时问的")).toBeTruthy();
    // No delete on the waiting one.
    expect(screen.getAllByRole("button", { name: /^删除/ })).toHaveLength(3);
    fireEvent.click(screen.getAllByRole("button", { name: /^删除/ })[0]);
    await waitFor(() => expect(deleteQuestionAction).toHaveBeenCalledWith("qst_1"));
    expect(screen.getByRole("button", { name: "删除：第三个能免费用吗" })).toBeTruthy();
  });
});

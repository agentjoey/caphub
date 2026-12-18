/**
 * Button classes for the keep / discard pair. Amber marks the one thing to look at, so the primary
 * button is whichever verdict the analysis suggested — a card suggested for discard must not
 * present 保留 as the obvious next step (unslop review #3, AJ-1855). The order of the two buttons
 * and their shortcuts never change; only the emphasis moves.
 */
export function decisionClass(button: "keep" | "discard", suggested: "keep" | "discard" | null | undefined): string {
  if (button === (suggested ?? "keep")) return "btn btn--primary";
  return button === "discard" ? "btn btn--danger" : "btn";
}

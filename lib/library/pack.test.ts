import { describe, expect, it } from "vitest";
import { LIBRARY_COLUMNS, packWide } from "./pack";

/** Column counts per row, reading the cards in order. */
function rows(wide: boolean[]): number[] {
  const out: number[] = [];
  let used = 0;
  for (const w of wide) {
    used += w ? 2 : 1;
    if (used >= LIBRARY_COLUMNS) { out.push(used); used = 0; }
  }
  return used ? [...out, used] : out;
}

describe("packWide", () => {
  it("gives a wide card two columns when the row has them", () => {
    expect(packWide([true, false])).toEqual([true, false]);
    expect(packWide([false, true])).toEqual([false, true]);
  });

  it("narrows a card that only has one column left rather than leaving a hole", () => {
    expect(packWide([true, true])).toEqual([true, false]);
    expect(packWide([false, false, true])).toEqual([false, false, false]);
  });

  it("fills every row but the last, whatever the mix", () => {
    for (let mask = 0; mask < 1 << 9; mask++) {
      const wants = Array.from({ length: 9 }, (_, i) => Boolean(mask & (1 << i)));
      const filled = rows(packWide(wants));
      expect(filled.slice(0, -1).every((n) => n === LIBRARY_COLUMNS)).toBe(true);
      expect(filled.at(-1)).toBeLessThanOrEqual(LIBRARY_COLUMNS);
    }
  });

  it("returns nothing for an empty page", () => {
    expect(packWide([])).toEqual([]);
  });
});

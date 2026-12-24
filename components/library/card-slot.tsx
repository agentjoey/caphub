import { ViewTransition, type CSSProperties, type ReactNode } from "react";

/**
 * One cell of the library grid, and where its motion lives (AJ-1919). A card that is new to the
 * page rises in once, staggered by `index` (`cap-in` in globals.css; keyed list items that stay
 * mounted do not replay it). A card that survives a type or filter change slides to its new cell
 * through the `cap-move` view transition. Both are off under reduced motion, and without
 * `ViewTransition` (see SharedTitle) the cell is a plain list item.
 */
export function CardSlot({ index, wide, children }: { index: number; wide: boolean; children: ReactNode }) {
  const cell = (
    <li data-wide={wide ? "" : undefined} style={{ "--i": index } as CSSProperties}>{children}</li>
  );
  if (!ViewTransition) return cell;
  return <ViewTransition default="none" update="cap-move">{cell}</ViewTransition>;
}

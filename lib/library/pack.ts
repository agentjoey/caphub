/** Desktop columns in the library grid; `.cap-grid` in app/globals.css draws the same number. */
export const LIBRARY_COLUMNS = 3;

/**
 * Which cards take two columns on the desktop library grid. A card that `wants` the room gets it
 * whenever its row still has two columns free, and takes one otherwise, so every row fills
 * exactly and no card is pulled out of order to plug a hole: what you see, the DOM and the Tab
 * order stay the same sequence. Only the page's last row can end short.
 */
export function packWide(wants: boolean[], columns = LIBRARY_COLUMNS): boolean[] {
  let used = 0;
  return wants.map((want) => {
    const wide = want && columns - used >= 2;
    used = (used + (wide ? 2 : 1)) % columns;
    return wide;
  });
}

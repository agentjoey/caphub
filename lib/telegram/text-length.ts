const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Length of an HTML-parse-mode message as Telegram counts it: after entity parsing (tags are
 * stripped, `&amp;` etc. decoded) and in UTF-16 code units, so an emoji outside the BMP counts 2.
 */
export function telegramTextLength(html: string): number {
  const text = html
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (whole, dec, hex, name) => {
      if (name) return ENTITIES[name] ?? whole;
      const code = dec ? Number(dec) : parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
  return text.length;
}

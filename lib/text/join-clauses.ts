/**
 * Joins model-written clauses into one line. Some arrive as full sentences, so each loses its
 * closing punctuation first; otherwise the separator lands right after a full stop ("…的人。；需要…").
 */
export function joinClauses(items: string[], separator: string): string {
  return items.map((item) => item.trim().replace(/[。．.；;，,、]+$/u, "")).filter(Boolean).join(separator);
}

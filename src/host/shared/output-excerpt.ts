// UTF-8 character-boundary output excerpt helper (2048 bytes hard cap).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

export const MAX_OUTPUT_EXCERPT_BYTES = 2048;

export function truncateUtf8Excerpt(
  text: string,
  maxBytes = MAX_OUTPUT_EXCERPT_BYTES,
): string {
  if (typeof text !== "string" || maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let byteCount = 0;
  let endIndex = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (byteCount + chBytes > maxBytes) {
      break;
    }
    byteCount += chBytes;
    endIndex += ch.length;
  }
  return text.slice(0, endIndex);
}

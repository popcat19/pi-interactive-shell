// Purpose: Preserve graphic shell text while neutralizing terminal controls and bounding retained text.
export function sanitizeShellText(text: string, allowNewlines = true): string {
  return text.replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\u200c\u200d]/gu, character =>
    character === "\r" ? "" : character === "\n" && allowNewlines ? "\n" : " ",
  );
}

export function boundedShellTail(text: string, maxLength: number): string {
  const start = Math.max(0, text.length - maxLength);
  const first = text.charCodeAt(start);
  return text.slice(start + Number(first >= 0xdc00 && first <= 0xdfff));
}

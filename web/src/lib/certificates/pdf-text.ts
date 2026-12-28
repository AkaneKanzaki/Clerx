export type PdfTextItem = { str: string; transform: number[]; width: number; height: number; hasEOL?: boolean };

// PDF text content is positioned glyph runs. Preserve runs within words, and mark
// actual column gaps as tabs so table imports do not merge adjacent participants.
export function pdfPageLines(items: PdfTextItem[]): string[] {
  const lines: { y: number; height: number; items: PdfTextItem[] }[] = [];
  for (const item of items) {
    if (!item.str.trim()) continue;
    const y = item.transform[5];
    const height = Math.abs(item.height) || Math.hypot(item.transform[2], item.transform[3]) || 10;
    const previous = lines[lines.length - 1];
    let line = previous && Math.abs(previous.y - y) <= Math.min(previous.height, height) * 0.25 ? previous : undefined;
    if (!line) line = lines.find(candidate => Math.abs(candidate.y - y) <= Math.min(candidate.height, height) * 0.25);
    if (!line) { line = { y, height, items: [] }; lines.push(line); }
    line.items.push(item);
    line.height = Math.max(line.height, height);
  }
  for (const line of lines) line.items.sort((a, b) => a.transform[4] - b.transform[4]);
  lines.sort((a, b) => b.y - a.y || a.items[0].transform[4] - b.items[0].transform[4]);
  return lines.map(line => {
    line.items.sort((a, b) => a.transform[4] - b.transform[4]);
    let text = '', right = 0;
    for (const item of line.items) {
      const gap = item.transform[4] - right;
      if (text && !/\s$/.test(text) && !/^\s/.test(item.str)) {
        if (gap > line.height * 1.5 && !/^[^:=]+[=:]/.test(text)) text += '\t';
        else if (gap > line.height * 0.12) text += ' ';
      }
      text += item.str;
      right = item.transform[4] + item.width;
    }
    return text;
  });
}

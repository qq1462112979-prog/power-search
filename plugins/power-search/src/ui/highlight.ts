import { MatchRange } from "../engine/types";

/**
 * 安全渲染带高亮区间的文本（纯 DOM API，杜绝 HTML 注入风险）
 */
export function renderHighlightedText(
  container: HTMLElement,
  text: string,
  ranges?: MatchRange[]
): void {
  container.empty();
  if (!ranges || ranges.length === 0) {
    container.setText(text);
    return;
  }

  let cursor = 0;
  for (const [start, end] of ranges) {
    const safeStart = Math.max(cursor, Math.min(start, text.length));
    const safeEnd = Math.max(safeStart, Math.min(end, text.length));
    if (safeStart > cursor) {
      container.appendText(text.slice(cursor, safeStart));
    }
    if (safeEnd > safeStart) {
      container.createSpan({
        cls: "ps-highlight",
        text: text.slice(safeStart, safeEnd),
      });
    }
    cursor = safeEnd;
  }

  if (cursor < text.length) {
    container.appendText(text.slice(cursor));
  }
}

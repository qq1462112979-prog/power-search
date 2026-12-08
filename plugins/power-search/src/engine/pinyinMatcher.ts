import { pinyin } from "pinyin-pro";
import { MatchRange, PreparedChar, PreparedText } from "./types";

const ZH_REGEX = /[\u4e00-\u9fff]/;

/**
 * 单字拼音全局缓存（支持多音字去重），将万字索引的转换成本降到常数级
 */
const charPinyinCache = new Map<string, string[]>();

function getCharPinyins(ch: string): string[] {
  const cached = charPinyinCache.get(ch);
  if (cached) return cached;

  const rawList = pinyin(ch, {
    toneType: "none",
    multiple: true,
    type: "array",
  });

  const unique = Array.from(
    new Set(
      rawList
        .map((item) => item.toLowerCase().trim())
        .filter((item) => item.length > 0)
    )
  );

  const result = unique.length > 0 ? unique : [ch.toLowerCase()];
  charPinyinCache.set(ch, result);
  return result;
}

/**
 * 为任意文本预计算拼音匹配结构（原字、小写、多音字表、首字母串）
 */
export function prepareText(text: string): PreparedText {
  const lower = text.toLowerCase();
  const chars: PreparedChar[] = [];
  let initials = "";

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const chLower = lower[i];
    if (ZH_REGEX.test(ch)) {
      const pinyins = getCharPinyins(ch);
      chars.push({ original: ch, lower: chLower, isZh: true, pinyins });
      initials += pinyins[0]?.[0] ?? chLower;
    } else {
      chars.push({ original: ch, lower: chLower, isZh: false, pinyins: [chLower] });
      initials += chLower;
    }
  }

  return { text, lower, chars, initials };
}

export interface TokenMatchResult {
  score: number;
  ranges: MatchRange[];
  matchType: "exact" | "prefix" | "substring" | "pinyin" | "subsequence";
}

/**
 * 合并相邻或重叠的高亮区间
 */
export function mergeRanges(ranges: MatchRange[]): MatchRange[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: MatchRange[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const last = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr[0] <= last[1]) {
      last[1] = Math.max(last[1], curr[1]);
    } else {
      merged.push([curr[0], curr[1]]);
    }
  }
  return merged;
}

/**
 * 判断汉字/字符在位置 idx 能否消费 query 从 qIdx 开始的片段
 * 支持：
 * 1) 原字符直接匹配
 * 2) 汉字全拼匹配（例如 "bi" 匹配 "笔"）
 * 3) 汉字首字母匹配（例如 "b" 匹配 "笔"）
 * 4) 当 query 剩余部分恰好是当前汉字拼音的前缀时（例如 "bij" 匹配 "笔记" 的 "记"）
 */
function matchPinyinFromIndex(
  prepared: PreparedText,
  startCharIdx: number,
  query: string
): { endCharIdx: number; fullPinyinHits: number } | null {
  const chars = prepared.chars;
  const qLen = query.length;
  const cLen = chars.length;

  // memoKey = charIdx * (qLen + 1) + qIdx -> 失败标记，避免多音字回溯退化
  const failed = new Set<number>();

  const dfs = (cIdx: number, qIdx: number, fullHits: number): { endCharIdx: number; fullPinyinHits: number } | null => {
    if (qIdx >= qLen) {
      return { endCharIdx: cIdx, fullPinyinHits: fullHits };
    }
    if (cIdx >= cLen) {
      return null;
    }

    const key = cIdx * (qLen + 1) + qIdx;
    if (failed.has(key)) return null;

    const item = chars[cIdx];
    const remaining = query.slice(qIdx);

    // 1. 直接字面匹配
    if (item.lower === remaining[0]) {
      const res = dfs(cIdx + 1, qIdx + 1, fullHits + 1);
      if (res) return res;
    }

    // 2. 中文拼音匹配（全拼优先 -> 末尾前缀 -> 首字母）
    if (item.isZh) {
      for (const py of item.pinyins) {
        if (remaining.startsWith(py)) {
          const res = dfs(cIdx + 1, qIdx + py.length, fullHits + 1);
          if (res) return res;
        }
      }

      // 若 query 剩余长度短于拼音且正好是其前缀（比如输入 "biji" 打到 "bij" 或 "guanj"）
      for (const py of item.pinyins) {
        if (remaining.length > 1 && py.startsWith(remaining)) {
          return { endCharIdx: cIdx + 1, fullPinyinHits: fullHits + 1 };
        }
      }

      // 首字母匹配
      for (const py of item.pinyins) {
        if (py[0] === remaining[0]) {
          const res = dfs(cIdx + 1, qIdx + 1, fullHits);
          if (res) return res;
        }
      }
    }

    failed.add(key);
    return null;
  };

  return dfs(startCharIdx, 0, 0);
}

/**
 * 字符子序列保底模糊匹配（支持跨字英文缩写如 "ps" -> "PowerSearch" 及跨字拼音首字母如 "bjk" -> "笔记工具库"）
 */
function matchSubsequence(prepared: PreparedText, query: string): TokenMatchResult | null {
  const chars = prepared.chars;
  const matchedIndices: number[] = [];
  let qIdx = 0;

  for (let cIdx = 0; cIdx < chars.length && qIdx < query.length; cIdx++) {
    const ch = chars[cIdx];
    const targetChar = query[qIdx];
    const hitDirect = ch.lower === targetChar;
    const hitInitial = ch.isZh && ch.pinyins.some((py) => py[0] === targetChar);
    if (hitDirect || hitInitial) {
      matchedIndices.push(cIdx);
      qIdx++;
    }
  }

  if (qIdx < query.length) return null;

  const ranges = mergeRanges(matchedIndices.map((idx) => [idx, idx + 1] as MatchRange));
  const span = matchedIndices[matchedIndices.length - 1] - matchedIndices[0] + 1;
  const compactness = query.length / Math.max(span, 1);
  const startBonus = matchedIndices[0] === 0 ? 8 : 0;

  return {
    score: 28 + compactness * 24 + startBonus,
    ranges,
    matchType: "subsequence",
  };
}

/**
 * 针对单个关键词对预计算文本进行综合匹配（原文 -> 拼音/首字母/混拼 -> 模糊子序列）
 */
export function matchSingleToken(
  prepared: PreparedText,
  rawToken: string,
  enablePinyin = true
): TokenMatchResult | null {
  const query = rawToken.trim().toLowerCase();
  if (!query || !prepared.text) return null;

  // 1. 原文完全匹配 / 前缀匹配 / 连续子串匹配
  const directIdx = prepared.lower.indexOf(query);
  if (directIdx !== -1) {
    const isExact = prepared.lower === query;
    const isPrefix = directIdx === 0;
    const isBoundary =
      isPrefix || /[\s/_-【】\[\]()（）]/.test(prepared.lower[directIdx - 1] ?? "");

    let score = 78;
    let matchType: TokenMatchResult["matchType"] = "substring";
    if (isExact) {
      score = 120;
      matchType = "exact";
    } else if (isPrefix) {
      score = 105;
      matchType = "prefix";
    } else if (isBoundary) {
      score = 92;
    }

    // 较短目标词匹配更精准
    score += Math.min(10, (query.length / Math.max(prepared.text.length, 1)) * 10);
    return {
      score,
      ranges: [[directIdx, directIdx + query.length]],
      matchType,
    };
  }

  // 2. 中文全拼 / 首字母 / 混拼连续匹配
  if (enablePinyin) {
    let bestPinyin: { start: number; end: number; score: number } | null = null;
    for (let i = 0; i < prepared.chars.length; i++) {
      const hit = matchPinyinFromIndex(prepared, i, query);
      if (hit) {
        const isStart = i === 0;
        const isBoundary = isStart || /[\s/_-]/.test(prepared.lower[i - 1] ?? "");
        const matchedSpan = hit.endCharIdx - i;
        const fullRatio = hit.fullPinyinHits / Math.max(matchedSpan, 1);
        const candidateScore =
          68 + (isStart ? 18 : isBoundary ? 10 : 0) + fullRatio * 12;

        if (!bestPinyin || candidateScore > bestPinyin.score) {
          bestPinyin = { start: i, end: hit.endCharIdx, score: candidateScore };
          if (isStart && fullRatio >= 0.9) break;
        }
      }
    }

    if (bestPinyin) {
      return {
        score: bestPinyin.score,
        ranges: [[bestPinyin.start, bestPinyin.end]],
        matchType: "pinyin",
      };
    }
  }

  // 3. 模糊子序列保底匹配（单字符不再走无意义子序列）
  if (query.length >= 2) {
    return matchSubsequence(prepared, query);
  }

  return null;
}

/**
 * 在正文中查找匹配片段并提取带上下文的预览摘要与行号
 */
export function findContentSnippet(
  content: string,
  contentLower: string,
  terms: string[]
): { snippet: string; ranges: MatchRange[]; line: number } | null {
  if (!content || terms.length === 0) return null;

  let firstIdx = -1;
  let matchedTerm = "";

  for (const term of terms) {
    const idx = contentLower.indexOf(term.toLowerCase());
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
      matchedTerm = term;
    }
  }

  if (firstIdx === -1) return null;

  // 计算命中所在行号（0-based）
  let line = 0;
  for (let i = 0; i < firstIdx; i++) {
    if (content[i] === "\n") line++;
  }

  const radiusBefore = 36;
  const radiusAfter = 84;
  const start = Math.max(0, firstIdx - radiusBefore);
  const end = Math.min(content.length, firstIdx + matchedTerm.length + radiusAfter);

  const prefixEllipsis = start > 0 ? "…" : "";
  const suffixEllipsis = end < content.length ? "…" : "";
  const rawSlice = content.slice(start, end).replace(/\r?\n+/g, " ");
  const snippet = `${prefixEllipsis}${rawSlice}${suffixEllipsis}`;
  const snippetLower = snippet.toLowerCase();

  const ranges: MatchRange[] = [];
  for (const term of terms) {
    const q = term.toLowerCase();
    if (!q) continue;
    let pos = 0;
    while (pos < snippetLower.length) {
      const idx = snippetLower.indexOf(q, pos);
      if (idx === -1) break;
      ranges.push([idx, idx + q.length]);
      pos = idx + q.length;
    }
  }

  return {
    snippet,
    ranges: mergeRanges(ranges),
    line,
  };
}

/**
 * 按行提取文件内多处正文命中上下文片段（供独立全局搜索页按文件分组展示）
 */
export function findContentSnippets(
  content: string,
  terms: string[],
  lineOffset = 0,
  maxSnippets = 25
): { snippets: { snippet: string; ranges: MatchRange[]; line: number }[]; totalMatches: number } {
  if (!content || terms.length === 0) {
    return { snippets: [], totalMatches: 0 };
  }

  const lowerTerms = Array.from(
    new Set(terms.map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0))
  );
  if (lowerTerms.length === 0) {
    return { snippets: [], totalMatches: 0 };
  }

  const lines = content.split(/\r?\n/);
  const snippets: { snippet: string; ranges: MatchRange[]; line: number }[] = [];
  let totalMatches = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine) continue;
    const lineLower = rawLine.toLowerCase();

    let firstHit = -1;
    let firstTermLen = 0;
    for (const q of lowerTerms) {
      const idx = lineLower.indexOf(q);
      if (idx !== -1 && (firstHit === -1 || idx < firstHit)) {
        firstHit = idx;
        firstTermLen = q.length;
      }
    }

    if (firstHit === -1) continue;
    totalMatches++;

    if (snippets.length >= maxSnippets) continue;

    // 超长行截取命中的局部上下文，普通行保留完整文本（去掉首尾空白）
    let sliceStart = 0;
    let sliceEnd = rawLine.length;
    const maxLen = 180;
    if (rawLine.length > maxLen) {
      sliceStart = Math.max(0, firstHit - 48);
      sliceEnd = Math.min(rawLine.length, firstHit + firstTermLen + 110);
    }

    const prefix = sliceStart > 0 ? "…" : "";
    const suffix = sliceEnd < rawLine.length ? "…" : "";
    const core = rawLine.slice(sliceStart, sliceEnd).trim();
    const snippet = `${prefix}${core}${suffix}`;
    const snippetLower = snippet.toLowerCase();

    const ranges: MatchRange[] = [];
    for (const q of lowerTerms) {
      let pos = 0;
      while (pos < snippetLower.length) {
        const idx = snippetLower.indexOf(q, pos);
        if (idx === -1) break;
        ranges.push([idx, idx + q.length]);
        pos = idx + q.length;
      }
    }

    snippets.push({
      snippet,
      ranges: mergeRanges(ranges),
      line: i + lineOffset,
    });
  }

  return { snippets, totalMatches };
}

import { FilterChip, FilterKind, ParsedQuery } from "./types";

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function quoteIfNeeded(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/[\s\]"']/.test(trimmed)) {
    return `"${trimmed.replace(/"/g, '\\"')}"`;
  }
  return trimmed;
}

/**
 * 解析包含原生 Obsidian 搜索语法的查询字符串：
 * - 属性语法：[key]、[key:value]、[key:"multi word"]、-[key:value]
 * - 标签语法：tag:#foo、tag:foo、-tag:#foo、#foo、-#foo
 * - 路径/文件/正文：path:xxx、file:xxx、content:xxx（均支持引号与前导 - 排除）
 * - 自由多词与短语：foo "bar baz" -exclude
 */
export function parseSearchQuery(rawQuery: string): ParsedQuery {
  const terms: string[] = [];
  const excludedTerms: string[] = [];
  const chips: FilterChip[] = [];

  const len = rawQuery.length;
  let i = 0;
  let chipSeq = 0;

  while (i < len) {
    // 跳过空白
    while (i < len && /\s/.test(rawQuery[i])) i++;
    if (i >= len) break;

    const tokenStart = i;
    let negated = false;
    if (rawQuery[i] === "-" && i + 1 < len && !/\s/.test(rawQuery[i + 1])) {
      negated = true;
      i++;
    }

    // 1. 解析属性标识码 [key] 或 [key:value]
    if (rawQuery[i] === "[") {
      let j = i + 1;
      let inQuote: string | null = null;
      while (j < len) {
        const ch = rawQuery[j];
        if (inQuote) {
          if (ch === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (ch === inQuote) inQuote = null;
        } else {
          if (ch === '"' || ch === "'") {
            inQuote = ch;
          } else if (ch === "]") {
            break;
          }
        }
        j++;
      }

      if (j < len && rawQuery[j] === "]") {
        const inside = rawQuery.slice(i + 1, j).trim();
        const tokenEnd = j + 1;
        const raw = rawQuery.slice(tokenStart, tokenEnd);

        if (inside.length > 0) {
          const colonIdx = inside.indexOf(":");
          const key = stripWrappingQuotes(
            colonIdx === -1 ? inside : inside.slice(0, colonIdx)
          );
          const val = colonIdx === -1 ? "" : stripWrappingQuotes(inside.slice(colonIdx + 1));

          if (key) {
            chips.push({
              id: `chip-${chipSeq++}`,
              kind: "property",
              key,
              value: val,
              negated,
              raw,
              start: tokenStart,
              end: tokenEnd,
            });
          }
        }
        i = tokenEnd;
        continue;
      }
    }

    // 2. 读取常规 token（允许操作符后紧跟引号字符串，例如 path:"My Folder"）
    let j = i;
    let inQuote: string | null = null;
    while (j < len) {
      const ch = rawQuery[j];
      if (inQuote) {
        if (ch === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (ch === inQuote) {
          inQuote = null;
        }
        j++;
      } else {
        if (ch === '"' || ch === "'") {
          inQuote = ch;
          j++;
        } else if (/\s/.test(ch)) {
          break;
        } else {
          j++;
        }
      }
    }

    const body = rawQuery.slice(i, j);
    const raw = rawQuery.slice(tokenStart, j);
    const tokenEnd = j;
    i = tokenEnd;

    if (!body) continue;

    // 3. 操作符语法：path: / file: / tag: / content: / ext:
    const opMatch = /^(path|file|tag|content|ext):(.*)$/i.exec(body);
    if (opMatch) {
      const kind = opMatch[1].toLowerCase() as Exclude<FilterKind, "property">;
      let value = stripWrappingQuotes(opMatch[2]);
      if (kind === "tag") {
        value = value.replace(/^#+/, "");
      } else if (kind === "ext") {
        value = value.replace(/^\.+/, "").toLowerCase();
      }
      if (value) {
        chips.push({
          id: `chip-${chipSeq++}`,
          kind,
          value,
          negated,
          raw,
          start: tokenStart,
          end: tokenEnd,
        });
      }
      continue;
    }

    // 4. 快捷标签语法：#插件 或 -#归档
    if (body.startsWith("#") && body.length > 1) {
      const tagValue = body.replace(/^#+/, "").trim();
      if (tagValue) {
        chips.push({
          id: `chip-${chipSeq++}`,
          kind: "tag",
          value: tagValue,
          negated,
          raw,
          start: tokenStart,
          end: tokenEnd,
        });
        continue;
      }
    }

    // 5. 普通自由关键词 / 排除词
    const cleanWord = stripWrappingQuotes(body);
    if (!cleanWord) continue;
    if (negated) {
      excludedTerms.push(cleanWord);
    } else {
      terms.push(cleanWord);
    }
  }

  return { raw: rawQuery, terms, excludedTerms, chips };
}

/**
 * 将结构化筛选条件格式化为标准原生搜索语法片段
 */
export function formatFilterToken(input: {
  kind: FilterKind;
  key?: string;
  value: string;
  negated?: boolean;
}): string {
  const prefix = input.negated ? "-" : "";
  if (input.kind === "property") {
    const key = (input.key ?? "").trim();
    if (!key) return "";
    const val = input.value.trim();
    return val ? `${prefix}[${key}:${quoteIfNeeded(val)}]` : `${prefix}[${key}]`;
  }

  const val = input.value.trim();
  if (!val) return "";

  if (input.kind === "tag") {
    const cleanTag = val.replace(/^#+/, "");
    return `${prefix}tag:#${cleanTag}`;
  }

  if (input.kind === "ext") {
    const cleanExt = val.replace(/^\.+/, "").toLowerCase();
    return `${prefix}ext:${cleanExt}`;
  }

  return `${prefix}${input.kind}:${quoteIfNeeded(val)}`;
}

/**
 * 向查询字符串中追加一个可视化筛选条件（避免重复添加相同筛选）
 */
export function appendFilterToQuery(
  rawQuery: string,
  filter: { kind: FilterKind; key?: string; value: string; negated?: boolean }
): string {
  const token = formatFilterToken(filter);
  if (!token) return rawQuery;

  const parsed = parseSearchQuery(rawQuery);
  const exists = parsed.chips.some(
    (c) =>
      c.kind === filter.kind &&
      (c.key ?? "").toLowerCase() === (filter.key ?? "").toLowerCase() &&
      c.value.toLowerCase() === filter.value.replace(/^#+/, "").trim().toLowerCase() &&
      c.negated === Boolean(filter.negated)
  );
  if (exists) return rawQuery;

  const trimmed = rawQuery.trim();
  return trimmed ? `${trimmed} ${token} ` : `${token} `;
}

/**
 * 从查询字符串中精确删除指定的可视化筛选芯片，保留其余手打语法与关键词
 */
export function removeChipFromQuery(rawQuery: string, chip: FilterChip): string {
  const before = rawQuery.slice(0, chip.start);
  const after = rawQuery.slice(chip.end);
  const merged = `${before} ${after}`.replace(/\s{2,}/g, " ").trim();
  return merged;
}

/**
 * 切换某个筛选芯片的正向/排除（-）状态
 */
export function toggleChipNegationInQuery(rawQuery: string, chip: FilterChip): string {
  const replacement = formatFilterToken({
    kind: chip.kind,
    key: chip.key,
    value: chip.value,
    negated: !chip.negated,
  });
  const before = rawQuery.slice(0, chip.start);
  const after = rawQuery.slice(chip.end);
  return `${before}${replacement}${after}`.replace(/\s{2,}/g, " ");
}

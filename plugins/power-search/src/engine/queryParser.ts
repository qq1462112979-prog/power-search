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
 * 拆分单个筛选芯片中的同类多值（OR 语义）：
 * - ext 支持 `|` 与 `,`（如 ext:md,pdf 或 ext:md|pdf）
 * - tag 支持 `|` 并自动去除每个子值的前导 `#`（如 tag:#底盘|#车身）
 * - 其余字段支持 `|`（如 [type:概念|规范]、path:"00 收件箱|20 项目"、link:核心|总纲）
 */
export function splitFilterValues(value: string, kind: FilterKind): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];

  const splitter = kind === "ext" ? /[|,]/ : /\|/;
  return trimmed
    .split(splitter)
    .map((part) => {
      let item = stripWrappingQuotes(part);
      if (kind === "tag") {
        item = item.replace(/^#+/, "").trim();
      } else if (kind === "ext") {
        item = item.replace(/^\.+/, "").trim().toLowerCase();
      }
      return item;
    })
    .filter(Boolean);
}

/**
 * 解析包含原生 Obsidian 搜索语法的查询字符串：
 * - 属性语法：[key]、[key:value]、[key:v1|v2]、[key:"multi word"]、-[key]、-[key:value]
 * - 标签语法：tag:#foo、tag:#foo|#bar、-tag:#foo、#foo、-#foo
 * - 路径/文件/正文/类型/时间/引用：path: / file: / content: / ext: / mtime: / link:（均支持引号、多值 | 与前导 - 排除）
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

    // 3. 操作符语法：path: / file: / tag: / content: / ext: / mtime: / link:
    const opMatch = /^(path|file|tag|content|ext|mtime|link):(.*)$/i.exec(body);
    if (opMatch) {
      const kind = opMatch[1].toLowerCase() as Exclude<FilterKind, "property">;
      let value = stripWrappingQuotes(opMatch[2]);
      if (kind === "tag") {
        value = splitFilterValues(value, "tag").join("|");
      } else if (kind === "ext") {
        value = splitFilterValues(value, "ext").join("|");
      } else if (kind === "mtime") {
        value = value.trim();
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

    // 4. 快捷标签语法：#插件、#底盘|#车身 或 -#归档
    if (body.startsWith("#") && body.length > 1) {
      const tagValues = splitFilterValues(body, "tag");
      if (tagValues.length > 0) {
        chips.push({
          id: `chip-${chipSeq++}`,
          kind: "tag",
          value: tagValues.join("|"),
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
    const cleanTags = splitFilterValues(val, "tag");
    if (cleanTags.length === 0) return "";
    const joined = cleanTags.map((t) => `#${t}`).join("|");
    return `${prefix}tag:${quoteIfNeeded(joined)}`;
  }

  if (input.kind === "ext") {
    const cleanExts = splitFilterValues(val, "ext");
    if (cleanExts.length === 0) return "";
    return `${prefix}ext:${cleanExts.join("|")}`;
  }

  return `${prefix}${input.kind}:${quoteIfNeeded(val)}`;
}

/**
 * 向查询字符串中追加一个可视化筛选条件：
 * - 避免重复添加完全相同的筛选
 * - 对正向且互斥性较强的同类筛选（同 key 属性、ext、path），自动合并为 `|` 同类多值 OR（如 `[type:概念|规范]`、`ext:md|pdf`）
 * - 对同向 mtime: 筛选自动替换旧值，避免时间范围互相冲突
 */
export function appendFilterToQuery(
  rawQuery: string,
  filter: { kind: FilterKind; key?: string; value: string; negated?: boolean }
): string {
  const token = formatFilterToken(filter);
  if (!token) return rawQuery;

  const parsed = parseSearchQuery(rawQuery);
  const negated = Boolean(filter.negated);
  const incomingValues = splitFilterValues(filter.value, filter.kind);
  const incomingKeyLower = (filter.key ?? "").toLowerCase();

  // 1. 若已存在完全相同的筛选芯片，直接跳过
  const exactExists = parsed.chips.some(
    (c) =>
      c.kind === filter.kind &&
      (c.key ?? "").toLowerCase() === incomingKeyLower &&
      c.value.toLowerCase() ===
        (filter.kind === "tag" || filter.kind === "ext"
          ? incomingValues.join("|").toLowerCase()
          : filter.value.trim().toLowerCase()) &&
      c.negated === negated
  );
  if (exactExists) return rawQuery;

  // 2. 同向 mtime: 直接替换为最新选择的修改时间范围
  if (filter.kind === "mtime") {
    const existingMtime = parsed.chips.find(
      (c) => c.kind === "mtime" && c.negated === negated
    );
    if (existingMtime) {
      const next =
        rawQuery.slice(0, existingMtime.start) + token + rawQuery.slice(existingMtime.end);
      return next.replace(/\s{2,}/g, " ").trim() + " ";
    }
  }

  // 3. 同向同类多值合并：ext / path / 同名非空 property（支持正向 A|B 与负向 -A|B，符合德摩根律）
  const canMergeMulti =
    incomingValues.length > 0 &&
    (filter.kind === "ext" || filter.kind === "path" || filter.kind === "property");

  if (canMergeMulti) {
    const targetChip = parsed.chips.find(
      (c) =>
        c.negated === negated &&
        c.kind === filter.kind &&
        (c.key ?? "").toLowerCase() === incomingKeyLower &&
        c.value.trim().length > 0
    );
    if (targetChip) {
      const existingValues = splitFilterValues(targetChip.value, targetChip.kind);
      const existingLowerSet = new Set(existingValues.map((v) => v.toLowerCase()));
      const merged = [...existingValues];
      let added = false;
      for (const v of incomingValues) {
        if (!existingLowerSet.has(v.toLowerCase())) {
          merged.push(v);
          existingLowerSet.add(v.toLowerCase());
          added = true;
        }
      }
      if (!added) return rawQuery;

      const mergedToken = formatFilterToken({
        kind: targetChip.kind,
        key: targetChip.key,
        value: merged.join("|"),
        negated,
      });
      const next =
        rawQuery.slice(0, targetChip.start) + mergedToken + rawQuery.slice(targetChip.end);
      return next.replace(/\s{2,}/g, " ").trim() + " ";
    }
  }

  const trimmed = rawQuery.trim();
  return trimmed ? `${trimmed} ${token} ` : `${token} `;
}

/**
 * 检查指定筛选子值是否已在当前查询的同向芯片中激活（兼容多值 `|` 芯片与属性空值判断）
 */
export function hasFilterValueInQuery(
  rawQuery: string,
  filter: { kind: FilterKind; key?: string; value: string; negated?: boolean }
): boolean {
  const parsed = parseSearchQuery(rawQuery);
  const negated = Boolean(filter.negated);
  const targetKeyLower = (filter.key ?? "").toLowerCase();
  const targetVals = splitFilterValues(filter.value, filter.kind).map((v) => v.toLowerCase());

  return parsed.chips.some((chip) => {
    if (chip.kind !== filter.kind || chip.negated !== negated) return false;
    if ((chip.key ?? "").toLowerCase() !== targetKeyLower) return false;

    const chipVals = splitFilterValues(chip.value, chip.kind).map((v) => v.toLowerCase());
    if (targetVals.length === 0) {
      return chipVals.length === 0;
    }
    return targetVals.every((tv) => chipVals.includes(tv));
  });
}

/**
 * 在查询中切换指定筛选子值的选中状态（供下拉菜单连续多选 / 取消勾选使用）：
 * - 若已激活：从单个芯片或多值 `|` 芯片中精准移除该子值（只剩 0 项时移除整颗芯片）
 * - 若未激活：调用 appendFilterToQuery 追加或同向合并
 */
export function toggleFilterValueInQuery(
  rawQuery: string,
  filter: { kind: FilterKind; key?: string; value: string; negated?: boolean }
): string {
  const parsed = parseSearchQuery(rawQuery);
  const negated = Boolean(filter.negated);
  const targetKeyLower = (filter.key ?? "").toLowerCase();
  const targetVals = splitFilterValues(filter.value, filter.kind).map((v) => v.toLowerCase());

  const matchedChip = parsed.chips.find((chip) => {
    if (chip.kind !== filter.kind || chip.negated !== negated) return false;
    if ((chip.key ?? "").toLowerCase() !== targetKeyLower) return false;

    const chipVals = splitFilterValues(chip.value, chip.kind).map((v) => v.toLowerCase());
    if (targetVals.length === 0) {
      return chipVals.length === 0;
    }
    return targetVals.every((tv) => chipVals.includes(tv));
  });

  if (!matchedChip) {
    return appendFilterToQuery(rawQuery, filter);
  }

  // 存在性芯片（如 [type]）或仅含单个值：直接移除整颗芯片
  const existingVals = splitFilterValues(matchedChip.value, matchedChip.kind);
  if (targetVals.length === 0 || existingVals.length <= 1) {
    return removeChipFromQuery(rawQuery, matchedChip);
  }

  const remaining = existingVals.filter((v) => !targetVals.includes(v.toLowerCase()));
  if (remaining.length === 0) {
    return removeChipFromQuery(rawQuery, matchedChip);
  }

  const nextToken = formatFilterToken({
    kind: matchedChip.kind,
    key: matchedChip.key,
    value: remaining.join("|"),
    negated: matchedChip.negated,
  });
  const next =
    rawQuery.slice(0, matchedChip.start) + nextToken + rawQuery.slice(matchedChip.end);
  return next.replace(/\s{2,}/g, " ").trim() + " ";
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

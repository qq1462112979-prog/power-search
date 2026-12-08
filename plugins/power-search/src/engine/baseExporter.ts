import { parseSearchQuery, splitFilterValues } from "./queryParser";
import { FilterChip, FilterLogicMode, SearchGroupMode, SearchSortMode } from "./types";

export interface BaseExportInput {
  rawQuery: string;
  filterLogic?: FilterLogicMode;
  sortMode?: SearchSortMode;
  groupMode?: SearchGroupMode;
  viewName?: string;
  /** 可选基准时间（主要用于单元测试固定日期） */
  now?: number;
}

export interface BaseExportResult {
  yaml: string;
  /** 已成功翻译为 Bases 规则的条件数量 */
  translatedCount: number;
  /** 无法精确映射到 .base 元数据视图的条件提示（如正文全文词 / 拼音模糊词） */
  warnings: string[];
  /** 建议的默认文件名（不含 .base 后缀） */
  suggestedFileName: string;
}

type BaseFilterNode =
  | string
  | { and: BaseFilterNode[] }
  | { or: BaseFilterNode[] }
  | { not: BaseFilterNode[] };

function escapeDoubleQuoted(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * 格式化 Bases 属性引用：
 * - 常规中英文标识符（字母/数字/下划线/中文）直接输出（与 Obsidian 原生生成的 .base 保持一致）
 * - 含空格、连字符或特殊符号时使用 note["..."] 安全访问
 */
function formatBasePropRef(key: string): string {
  const trimmed = key.trim();
  if (/^[\u4e00-\u9fa5A-Za-z_][\u4e00-\u9fa5A-Za-z0-9_]*$/.test(trimmed)) {
    return trimmed;
  }
  return `note["${escapeDoubleQuoted(trimmed)}"]`;
}

function formatLocalYmd(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function translateSingleMtimeExpr(expr: string, now: number): BaseFilterNode | null {
  const raw = expr.trim().toLowerCase();
  if (!raw) return null;

  if (raw === "today" || raw === "今天") {
    return `file.mtime >= date("${formatLocalYmd(now)}")`;
  }

  if (raw === "yesterday" || raw === "昨天") {
    const yesterdayTs = now - 86_400_000;
    return {
      and: [
        `file.mtime >= date("${formatLocalYmd(yesterdayTs)}")`,
        `file.mtime < date("${formatLocalYmd(now)}")`,
      ],
    };
  }

  const relMatch = /^(\d+)(h|d|w|m|y)$/.exec(raw);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unitMap: Record<string, string> = {
      h: "hours",
      d: "days",
      w: "weeks",
      m: "months",
      y: "years",
    };
    const unit = unitMap[relMatch[2]];
    return `file.mtime >= now() - "${amount} ${unit}"`;
  }

  if (raw.includes("..")) {
    const [leftRaw, rightRaw] = raw.split("..");
    const left = leftRaw?.trim();
    const right = rightRaw?.trim();
    const parts: BaseFilterNode[] = [];
    if (left && /^\d{4}-\d{1,2}-\d{1,2}$/.test(left)) {
      parts.push(`file.mtime >= date("${left}")`);
    }
    if (right && /^\d{4}-\d{1,2}-\d{1,2}$/.test(right)) {
      parts.push(`file.mtime <= date("${right} 23:59:59")`);
    }
    if (parts.length === 0) return null;
    return parts.length === 1 ? parts[0] : { and: parts };
  }

  const cmpMatch = /^(>=|<=|>|<)(\d{4}-\d{1,2}-\d{1,2})$/.exec(raw);
  if (cmpMatch) {
    const op = cmpMatch[1];
    const dateVal = cmpMatch[2];
    if (op === ">" || op === "<=") {
      return `file.mtime ${op} date("${dateVal} 23:59:59")`;
    }
    return `file.mtime ${op} date("${dateVal}")`;
  }

  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(raw)) {
    return {
      and: [
        `file.mtime >= date("${raw}")`,
        `file.mtime <= date("${raw} 23:59:59")`,
      ],
    };
  }

  return null;
}

function negateFilterNode(node: BaseFilterNode): BaseFilterNode {
  if (typeof node === "string") {
    // 简单等式直接翻转为不等式，函数调用加 ! 前缀（与 Obsidian 原生生成习惯一致）
    if (node.startsWith("!")) {
      return node.slice(1);
    }
    const eqMatch = /^file\.ext == "(.+)"$/.exec(node);
    if (eqMatch) {
      return `file.ext != "${eqMatch[1]}"`;
    }
    if (
      node.startsWith("file.inFolder(") ||
      node.startsWith("file.hasTag(") ||
      node.startsWith("file.hasLink(") ||
      node.includes(".contains(") ||
      node.endsWith(".isEmpty()")
    ) {
      return `!${node}`;
    }
    return { not: [node] };
  }
  return { not: [node] };
}

function translateChipToBaseNode(
  chip: FilterChip,
  now: number,
  warnings: string[]
): BaseFilterNode | null {
  const values = splitFilterValues(chip.value, chip.kind);

  if (chip.kind === "content") {
    warnings.push(`正文全文条件「${chip.raw}」无法直接由 .base 元数据过滤表达，已跳过。`);
    return null;
  }

  let positiveNode: BaseFilterNode | null = null;

  switch (chip.kind) {
    case "path": {
      const nodes = values.map((v) => `file.inFolder("${escapeDoubleQuoted(v)}")`);
      positiveNode = nodes.length === 1 ? nodes[0] : nodes.length > 1 ? { or: nodes } : null;
      break;
    }
    case "tag": {
      const nodes = values.map((v) => `file.hasTag("${escapeDoubleQuoted(v)}")`);
      positiveNode = nodes.length === 1 ? nodes[0] : nodes.length > 1 ? { or: nodes } : null;
      break;
    }
    case "ext": {
      const nodes = values.map((v) => `file.ext == "${escapeDoubleQuoted(v)}"`);
      positiveNode = nodes.length === 1 ? nodes[0] : nodes.length > 1 ? { or: nodes } : null;
      break;
    }
    case "file": {
      const nodes = values.map(
        (v) => `file.name.lower().contains("${escapeDoubleQuoted(v.toLowerCase())}")`
      );
      positiveNode = nodes.length === 1 ? nodes[0] : nodes.length > 1 ? { or: nodes } : null;
      break;
    }
    case "link": {
      const nodes = values.map((v) => `file.hasLink("${escapeDoubleQuoted(v)}")`);
      positiveNode = nodes.length === 1 ? nodes[0] : nodes.length > 1 ? { or: nodes } : null;
      break;
    }
    case "mtime": {
      const nodes = values
        .map((v) => translateSingleMtimeExpr(v, now))
        .filter((n): n is BaseFilterNode => n !== null);
      if (nodes.length === 0) {
        warnings.push(`无法识别的时间条件「${chip.raw}」，已跳过。`);
        return null;
      }
      positiveNode = nodes.length === 1 ? nodes[0] : { or: nodes };
      break;
    }
    case "property": {
      const key = (chip.key ?? "").trim();
      if (!key) return null;
      const ref = formatBasePropRef(key);
      if (values.length === 0) {
        // [prop] = 非空；-[prop] = 为空 / 缺失
        return chip.negated ? `${ref}.isEmpty()` : `!${ref}.isEmpty()`;
      }
      const nodes = values.map((v) => `${ref}.contains("${escapeDoubleQuoted(v)}")`);
      positiveNode = nodes.length === 1 ? nodes[0] : { or: nodes };
      break;
    }
  }

  if (!positiveNode) return null;
  return chip.negated ? negateFilterNode(positiveNode) : positiveNode;
}

/**
 * 序列化 YAML 标量字符串：
 * - 以 `!` 开头或含冒号/方括号/引号特殊语法的表达式加单引号（防止 YAML 解析冲突，严格对标 Obsidian 原生 .base）
 */
function formatYamlStringScalar(value: string): string {
  const needsSingleQuote =
    value.startsWith("!") ||
    value.startsWith("[") ||
    value.startsWith("{") ||
    value.startsWith("#") ||
    value.startsWith("-") ||
    value.includes(": ") ||
    value.endsWith(":") ||
    value.includes("'") ||
    /^\s|\s$/.test(value);

  if (!needsSingleQuote) {
    return value;
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function serializeFilterNode(node: BaseFilterNode, indent: number): string[] {
  const pad = " ".repeat(indent);
  if (typeof node === "string") {
    return [`${pad}- ${formatYamlStringScalar(node)}`];
  }

  const key = "and" in node ? "and" : "or" in node ? "or" : "not";
  const children = "and" in node ? node.and : "or" in node ? node.or : node.not;
  const lines = [`${pad}- ${key}:`];
  for (const child of children) {
    lines.push(...serializeFilterNode(child, indent + 4));
  }
  return lines;
}

function serializeRootFilter(node: BaseFilterNode): string[] {
  if (typeof node === "string") {
    return ["filters:", `  and:`, `    - ${formatYamlStringScalar(node)}`];
  }
  const key = "and" in node ? "and" : "or" in node ? "or" : "not";
  const children = "and" in node ? node.and : "or" in node ? node.or : node.not;
  const lines = ["filters:", `  ${key}:`];
  for (const child of children) {
    lines.push(...serializeFilterNode(child, 4));
  }
  return lines;
}

function sanitizeFileName(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

/**
 * 将 Power Search 当前查询、逻辑模式、排序与分组设置翻译为合法的 Obsidian Bases (.base) YAML
 */
export function exportQueryToBaseYaml(input: BaseExportInput): BaseExportResult {
  const now = input.now ?? Date.now();
  const filterLogic: FilterLogicMode = input.filterLogic ?? "and";
  const sortMode: SearchSortMode = input.sortMode ?? "relevance";
  const groupMode: SearchGroupMode = input.groupMode ?? "none";

  const parsed = parseSearchQuery(input.rawQuery ?? "");
  const warnings: string[] = [];

  const positiveNodes: BaseFilterNode[] = [];
  const negativeNodes: BaseFilterNode[] = [];
  const mentionedPropKeys: string[] = [];

  for (const chip of parsed.chips) {
    if (chip.kind === "property" && chip.key) {
      if (!mentionedPropKeys.includes(chip.key)) {
        mentionedPropKeys.push(chip.key);
      }
    }
    const translated = translateChipToBaseNode(chip, now, warnings);
    if (!translated) continue;
    if (chip.negated) {
      negativeNodes.push(translated);
    } else {
      positiveNodes.push(translated);
    }
  }

  // 自由关键词与排除词：Bases 无法检索正文与拼音，这里提示用户（可由用户按需自行补 file.name.contains）
  if (parsed.terms.length > 0) {
    warnings.push(
      `自由检索词（${parsed.terms.join(" / ")}）涉及正文与拼音模糊匹配，.base 仅面向元数据视图，未自动转换。`
    );
  }
  if (parsed.excludedTerms.length > 0) {
    warnings.push(
      `自由排除词（${parsed.excludedTerms.map((t) => `-${t}`).join(" / ")}）未自动转换。`
    );
  }

  const translatedCount = positiveNodes.length + negativeNodes.length;

  // 组装顶层 filters 树（保留：正向芯片按 AND/OR，负向排除芯片始终全局 AND）
  let rootFilter: BaseFilterNode | null = null;
  if (positiveNodes.length > 0 && negativeNodes.length > 0) {
    if (filterLogic === "or" && positiveNodes.length > 1) {
      rootFilter = { and: [{ or: positiveNodes }, ...negativeNodes] };
    } else {
      rootFilter = { and: [...positiveNodes, ...negativeNodes] };
    }
  } else if (positiveNodes.length > 0) {
    if (filterLogic === "or" && positiveNodes.length > 1) {
      rootFilter = { or: positiveNodes };
    } else {
      rootFilter = { and: positiveNodes };
    }
  } else if (negativeNodes.length > 0) {
    rootFilter = { and: negativeNodes };
  }

  const lines: string[] = [];
  if (rootFilter) {
    lines.push(...serializeRootFilter(rootFilter));
  }

  // 推导建议文件名与视图名
  const rawViewName = input.viewName?.trim();
  const suggestedBase =
    rawViewName ||
    sanitizeFileName(
      parsed.chips
        .filter((c) => !c.negated)
        .slice(0, 2)
        .map((c) => (c.kind === "property" ? `${c.key}-${c.value || "非空"}` : c.value))
        .join(" ") ||
        "检索视图"
    ) ||
    "检索视图";

  const viewName = rawViewName || suggestedBase;

  // 推导展示列（order）：file.name + 涉及的属性 + groupBy 属性 + 常用列
  const orderCols: string[] = ["file.name"];
  const pushCol = (col: string) => {
    if (!orderCols.includes(col)) orderCols.push(col);
  };
  for (const propKey of mentionedPropKeys) {
    pushCol(propKey);
  }
  if (groupMode.startsWith("property:")) {
    const groupProp = groupMode.slice("property:".length).trim();
    if (groupProp) pushCol(groupProp);
  }
  pushCol("file.folder");
  pushCol("tags");
  pushCol("file.ext");
  pushCol("file.mtime");

  // 映射排序（sort）
  let sortProp = "file.mtime";
  let sortDir: "ASC" | "DESC" = "DESC";
  switch (sortMode) {
    case "mtime-desc":
      sortProp = "file.mtime";
      sortDir = "DESC";
      break;
    case "mtime-asc":
      sortProp = "file.mtime";
      sortDir = "ASC";
      break;
    case "name-asc":
      sortProp = "file.name";
      sortDir = "ASC";
      break;
    case "name-desc":
      sortProp = "file.name";
      sortDir = "DESC";
      break;
    default:
      sortProp = "file.mtime";
      sortDir = "DESC";
      break;
  }

  // 映射分组（groupBy）
  let groupByProp: string | null = null;
  if (groupMode === "folder") {
    groupByProp = "file.folder";
  } else if (groupMode === "ext") {
    groupByProp = "file.ext";
  } else if (groupMode.startsWith("property:")) {
    const prop = groupMode.slice("property:".length).trim();
    if (prop) groupByProp = prop;
  }

  lines.push("views:");
  lines.push("  - type: table");
  lines.push(`    name: ${formatYamlStringScalar(viewName)}`);
  if (groupByProp) {
    lines.push("    groupBy:");
    lines.push(`      property: ${formatYamlStringScalar(groupByProp)}`);
    lines.push("      direction: ASC");
  }
  lines.push("    order:");
  for (const col of orderCols) {
    lines.push(`      - ${formatYamlStringScalar(col)}`);
  }
  lines.push("    sort:");
  lines.push(`      - property: ${sortProp}`);
  lines.push(`        direction: ${sortDir}`);

  return {
    yaml: lines.join("\n") + "\n",
    translatedCount,
    warnings,
    suggestedFileName: suggestedBase,
  };
}

import type { App, CachedMetadata, TAbstractFile, TFile } from "obsidian";
import {
  findContentSnippets,
  matchSingleToken,
  mergeRanges,
  prepareText,
  TokenMatchResult,
} from "./pinyinMatcher";
import { parseSearchQuery, splitFilterValues } from "./queryParser";
import {
  ContentSnippetMatch,
  FacetCatalog,
  FilterChip,
  FilterLogicMode,
  IndexedDocument,
  MatchRange,
  SearchMatchDetail,
  SearchMode,
  SearchSortMode,
} from "./types";

export interface FrecencyEntry {
  count: number;
  lastOpened: number;
}

export interface SearchOptions {
  mode: SearchMode;
  enablePinyin?: boolean;
  includeContent?: boolean;
  limit?: number;
  sortMode?: SearchSortMode;
  filterLogic?: FilterLogicMode;
  frecencyMap?: Record<string, FrecencyEntry>;
}

export interface DynamicFacetOptions {
  rawQuery: string;
  filterLogic?: FilterLogicMode;
  enablePinyin?: boolean;
  /** 当前打开的筛选维度，用于自排除分面统计（Exclude-Self），保证同类多值连续点选不互锁 */
  activeKind?: FilterChip["kind"];
  /** 在属性浮层选定具体属性名查看常用值时传入，用于排除该属性自身的值约束 */
  activePropertyKey?: string;
}

const FRONTMATTER_REGEX = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
const NATURAL_COLLATOR = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

/**
 * 扁平化 Frontmatter 属性值（兼容字符串、数字、布尔、数组、日期等）
 */
function flattenPropertyValue(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) {
    return raw.flatMap((entry) => flattenPropertyValue(entry));
  }
  if (typeof raw === "object") {
    return [JSON.stringify(raw)];
  }
  const str = String(raw).trim();
  return str ? [str] : [];
}

function extractFolder(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

/**
 * 统计关键词在正文中的出现次数（上限 50 次，兼顾精度与毫秒级性能）
 */
function countOccurrences(haystackLower: string, needleLower: string, cap = 50): number {
  if (!needleLower || !haystackLower) return 0;
  let count = 0;
  let pos = 0;
  const step = needleLower.length;
  while (count < cap) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx === -1) break;
    count++;
    pos = idx + step;
  }
  return count;
}

/**
 * 严格分档的文件名打分：
 * 精确 > 前缀 > 连续子串 > 拼音 > 离散子序列（子序列刻意压低，避免越级反超 H1 标题或高频正文）
 */
function scoreBasenameHit(hit: TokenMatchResult): number {
  switch (hit.matchType) {
    case "exact":
      return 420;
    case "prefix":
      return 350 + Math.max(0, hit.score - 105);
    case "substring":
      return 285 + Math.max(0, hit.score - 78);
    case "pinyin":
      return 215 + Math.max(0, hit.score - 68);
    case "subsequence":
      return 55 + Math.max(0, hit.score - 28);
  }
}

function scoreHeadingHit(hit: TokenMatchResult, level: number): number {
  const levelMul = level <= 1 ? 1.12 : level === 2 ? 1.04 : level === 3 ? 0.96 : 0.9;
  if (hit.matchType === "subsequence") {
    return 42 * levelMul;
  }
  if (hit.matchType === "pinyin") {
    return (125 + Math.max(0, hit.score - 68) * 0.5) * levelMul;
  }
  return (165 + Math.max(0, hit.score - 78) * 0.6) * levelMul;
}

function scoreFolderHit(hit: TokenMatchResult, mode: SearchMode): number {
  if (mode === "global") {
    // 全局搜索下大幅降低目录路径权重，避免搜大目录名时把无关笔记顶到前面
    if (hit.matchType === "subsequence") return 20;
    if (hit.matchType === "pinyin") return 38 + Math.max(0, hit.score - 68) * 0.25;
    return 48 + Math.max(0, hit.score - 78) * 0.35;
  }
  // 快速切换中目录路径作为多词联合定位辅助（如 "obs ssyh"）
  if (hit.matchType === "subsequence") return 35;
  if (hit.matchType === "pinyin") return 95 + Math.max(0, hit.score - 68) * 0.4;
  return 115 + Math.max(0, hit.score - 78) * 0.5;
}

/**
 * 轻量 BM25 正文打分：结合词频对数饱和与文档长度归一化
 */
function scoreContentBM25(
  contentLower: string,
  termLower: string,
  avgDocLen: number
): number {
  const tf = countOccurrences(contentLower, termLower, 50);
  if (tf <= 0) return 0;

  const k1 = 1.4;
  const b = 0.55;
  const docLen = Math.max(120, contentLower.length);
  const norm = 1 - b + b * (docLen / Math.max(300, avgDocLen));
  const bm25 = (tf * (k1 + 1)) / (tf + k1 * norm);
  return 80 + bm25 * 48;
}

/**
 * 文件类型（后缀）温和加权：
 * 让知识笔记主体（.md / .canvas / .base）在同名条件下自然优先于图片/压缩包等附件，
 * 且在用户显式筛选 ext:png 时因结果同类而不产生干扰。
 */
function getExtensionBonus(ext: string): number {
  switch (ext) {
    case "md":
      return 18;
    case "canvas":
    case "base":
      return 10;
    case "pdf":
      return 4;
    default:
      return 0;
  }
}

function computeFrecencyBonus(
  entry: FrecencyEntry | undefined,
  now: number,
  maxBonus: number
): number {
  if (!entry || entry.count <= 0) return 0;
  const ageDays = Math.max(0, (now - entry.lastOpened) / (1000 * 60 * 60 * 24));
  const timeDecay = 1 / (1 + ageDays / 14);
  return Math.min(maxBonus, Math.log2(entry.count + 1) * (maxBonus * 0.28) * timeDecay);
}

/**
 * 解析本地日期字符串 YYYY-MM-DD（避免 new Date(iso) 在非 UTC 时区的偏移问题）
 */
function parseLocalDateBounds(dateStr: string): { start: number; end: number } | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(dateStr.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const startDate = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (
    startDate.getFullYear() !== year ||
    startDate.getMonth() !== month - 1 ||
    startDate.getDate() !== day
  ) {
    return null;
  }
  const endDate = new Date(year, month - 1, day, 23, 59, 59, 999);
  return { start: startDate.getTime(), end: endDate.getTime() };
}

/**
 * 评估单个修改时间表达式（mtime:）：
 * - today / yesterday
 * - 相对时长：24h / 7d / 2w / 3m / 1y（均表示“最近 N 时间内修改”）
 * - 比较运算：>2026-01-01 / >=2026-01-01 / <2026-12-01 / <=2026-12-01
 * - 闭区间：2026-01-01..2026-12-31
 * - 单日精确：2026-12-08
 */
export function matchesMtimeExpression(docMtime: number, expr: string, now: number): boolean {
  if (!docMtime || docMtime <= 0) return false;
  const raw = expr.trim().toLowerCase();
  if (!raw) return false;

  const nowDate = new Date(now);
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
    0,
    0,
    0,
    0
  ).getTime();

  if (raw === "today" || raw === "今天") {
    return docMtime >= startOfToday;
  }

  if (raw === "yesterday" || raw === "昨天") {
    const startOfYesterday = startOfToday - 86_400_000;
    return docMtime >= startOfYesterday && docMtime < startOfToday;
  }

  // 相对时长：Nh / Nd / Nw / Nm / Ny
  const relMatch = /^(\d+)(h|d|w|m|y)$/.exec(raw);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = relMatch[2];
    const unitMs =
      unit === "h"
        ? 3_600_000
        : unit === "d"
        ? 86_400_000
        : unit === "w"
        ? 7 * 86_400_000
        : unit === "m"
        ? 30 * 86_400_000
        : 365 * 86_400_000;
    return docMtime >= now - amount * unitMs;
  }

  // 日期区间：YYYY-MM-DD..YYYY-MM-DD（允许省略一侧）
  if (raw.includes("..")) {
    const [leftRaw, rightRaw] = raw.split("..");
    const leftBounds = leftRaw?.trim() ? parseLocalDateBounds(leftRaw) : null;
    const rightBounds = rightRaw?.trim() ? parseLocalDateBounds(rightRaw) : null;
    if (!leftBounds && !rightBounds) return false;
    if (leftBounds && docMtime < leftBounds.start) return false;
    if (rightBounds && docMtime > rightBounds.end) return false;
    return true;
  }

  // 比较运算符：>= / <= / > / <
  const cmpMatch = /^(>=|<=|>|<)(.+)$/.exec(raw);
  if (cmpMatch) {
    const op = cmpMatch[1];
    const bounds = parseLocalDateBounds(cmpMatch[2]);
    if (!bounds) return false;
    switch (op) {
      case ">=":
        return docMtime >= bounds.start;
      case ">":
        return docMtime > bounds.end;
      case "<=":
        return docMtime <= bounds.end;
      case "<":
        return docMtime < bounds.start;
    }
  }

  // 单日精确匹配 YYYY-MM-DD
  const exactDay = parseLocalDateBounds(raw);
  if (exactDay) {
    return docMtime >= exactDay.start && docMtime <= exactDay.end;
  }

  return false;
}

function stripLinkExtension(target: string): string {
  return target.replace(/\.[^./]+$/, "");
}

function extractLinkBasename(target: string): string {
  const withoutSubpath = target.split("#")[0].split("^")[0].trim();
  const slashIdx = withoutSubpath.lastIndexOf("/");
  const filePart = slashIdx === -1 ? withoutSubpath : withoutSubpath.slice(slashIdx + 1);
  return stripLinkExtension(filePart);
}

/**
 * 统一检索引擎内核：
 * - 单一数据源同时服务：独立全局搜索页、极简快速切换弹窗、编辑器 [[ 双链模糊补全
 * - 支持分层相关性 + 轻量 BM25 正文打分 + 多词同行邻近奖励 + 入链权重 + 近期访问 Frecency + 多维度显式排序
 */
export class UnifiedSearchIndex {
  private app: App;
  private docs = new Map<string, IndexedDocument>();
  private backlinkCounts = new Map<string, number>();
  private outgoingLinksMap = new Map<string, string[]>();
  private avgDocLen = 1200;
  private isIndexing = false;
  private ready = false;
  private maxContentLength: number;

  constructor(app: App, maxContentLength = 120_000) {
    this.app = app;
    this.maxContentLength = maxContentLength;
  }

  get documentCount(): number {
    return this.docs.size;
  }

  get isReady(): boolean {
    return this.ready;
  }

  /**
   * 首次全量构建索引（支持 Markdown 正文缓存、入链计数与非 Markdown 附件元数据索引）
   */
  async buildFullIndex(): Promise<void> {
    if (this.isIndexing) return;
    this.isIndexing = true;
    try {
      this.recomputeBacklinkCounts();
      const files = this.app.vault.getFiles();
      const nextMap = new Map<string, IndexedDocument>();

      // 分批并发读取，避免一次性阻塞 Obsidian 主线程
      const batchSize = 40;
      for (let i = 0; i < files.length; i += batchSize) {
        const batch = files.slice(i, i + batchSize);
        const indexedBatch = await Promise.all(batch.map((file) => this.indexSingleFile(file)));
        for (const doc of indexedBatch) {
          nextMap.set(doc.path, doc);
        }
      }

      this.docs = nextMap;
      this.recomputeAvgDocLen();
      this.ready = true;
    } finally {
      this.isIndexing = false;
    }
  }

  async updateFile(file: TFile): Promise<void> {
    this.recomputeBacklinkCounts();
    const doc = await this.indexSingleFile(file);
    this.docs.set(doc.path, doc);
    this.recomputeAvgDocLen();
  }

  removeFile(path: string): void {
    this.docs.delete(path);
    this.recomputeAvgDocLen();
  }

  async renameFile(file: TAbstractFile, oldPath: string): Promise<void> {
    this.docs.delete(oldPath);
    if ("extension" in file && typeof (file as TFile).extension === "string") {
      await this.updateFile(file as TFile);
    }
  }

  getDocument(path: string): IndexedDocument | undefined {
    return this.docs.get(path);
  }

  /**
   * 从 Obsidian 原生 metadataCache 同步汇总入链计数（backlinks）与正链引用列表（outgoingLinks）
   */
  refreshBacklinkCounts(): void {
    this.recomputeBacklinkCounts();
    for (const doc of this.docs.values()) {
      doc.backlinkCount = this.backlinkCounts.get(doc.path) ?? 0;
      doc.outgoingLinks = this.outgoingLinksMap.get(doc.path) ?? [];
    }
  }

  private recomputeBacklinkCounts(): void {
    const counts = new Map<string, number>();
    const outgoing = new Map<string, Set<string>>();
    const meta = this.app.metadataCache as unknown as {
      resolvedLinks?: Record<string, Record<string, number>>;
      unresolvedLinks?: Record<string, Record<string, number>>;
    };

    if (meta?.resolvedLinks) {
      for (const [sourcePath, targets] of Object.entries(meta.resolvedLinks)) {
        if (!targets) continue;
        let outSet = outgoing.get(sourcePath);
        for (const targetPath of Object.keys(targets)) {
          counts.set(targetPath, (counts.get(targetPath) ?? 0) + 1);
          if (!outSet) {
            outSet = new Set<string>();
            outgoing.set(sourcePath, outSet);
          }
          outSet.add(targetPath);
        }
      }
    }

    if (meta?.unresolvedLinks) {
      for (const [sourcePath, targets] of Object.entries(meta.unresolvedLinks)) {
        if (!targets) continue;
        let outSet = outgoing.get(sourcePath);
        for (const targetName of Object.keys(targets)) {
          if (!outSet) {
            outSet = new Set<string>();
            outgoing.set(sourcePath, outSet);
          }
          outSet.add(targetName);
        }
      }
    }

    this.backlinkCounts = counts;
    this.outgoingLinksMap = new Map<string, string[]>();
    for (const [sourcePath, set] of outgoing.entries()) {
      this.outgoingLinksMap.set(sourcePath, Array.from(set));
    }
  }

  private recomputeAvgDocLen(): void {
    let totalLen = 0;
    let mdCount = 0;
    for (const doc of this.docs.values()) {
      if (doc.extension === "md" && doc.content.length > 0) {
        totalLen += doc.content.length;
        mdCount++;
      }
    }
    this.avgDocLen = mdCount > 0 ? Math.max(300, Math.round(totalLen / mdCount)) : 1200;
  }

  private async indexSingleFile(file: TFile): Promise<IndexedDocument> {
    const cache: CachedMetadata | null = this.app.metadataCache.getFileCache(file);
    const folder = extractFolder(file.path);

    // 1. 提取 Frontmatter 属性、aliases 与标签
    const properties: Record<string, string[]> = {};
    const aliases: string[] = [];
    const tagSet = new Set<string>();

    if (cache?.frontmatter) {
      for (const [key, rawVal] of Object.entries(cache.frontmatter)) {
        if (key === "position") continue;
        const values = flattenPropertyValue(rawVal);
        if (values.length > 0) {
          properties[key] = values;
        }
        const lowerKey = key.toLowerCase();
        if (lowerKey === "alias" || lowerKey === "aliases") {
          for (const val of values) aliases.push(val);
        }
        if (lowerKey === "tag" || lowerKey === "tags") {
          for (const val of values) {
            val
              .split(/[,\s]+/)
              .map((t) => t.replace(/^#+/, "").trim())
              .filter(Boolean)
              .forEach((t) => tagSet.add(t));
          }
        }
      }
    }

    if (cache?.tags) {
      for (const tagCache of cache.tags) {
        const clean = tagCache.tag.replace(/^#+/, "").trim();
        if (clean) tagSet.add(clean);
      }
    }

    // 2. 提取带层级的标题（H1~H6）
    const headingEntries = (cache?.headings ?? [])
      .filter((h) => Boolean(h.heading))
      .map((h) => ({
        text: h.heading,
        level: h.level ?? 2,
        prepared: prepareText(h.heading),
      }));
    const headings = headingEntries.map((h) => h.text);

    // 3. 读取 Markdown 正文（跳过超长二进制或非文本附件）
    let content = "";
    let contentLineOffset = 0;
    if (file.extension.toLowerCase() === "md") {
      try {
        const raw = await this.app.vault.cachedRead(file);
        const fmMatch = FRONTMATTER_REGEX.exec(raw);
        let body = raw;
        if (fmMatch) {
          const fmPrefix = fmMatch[0];
          for (let i = 0; i < fmPrefix.length; i++) {
            if (fmPrefix[i] === "\n") contentLineOffset++;
          }
          body = raw.slice(fmPrefix.length);
        }
        content = body.length > this.maxContentLength ? body.slice(0, this.maxContentLength) : body;
      } catch {
        content = "";
        contentLineOffset = 0;
      }
    }

    // 4. 合并正链引用集合：优先复用 resolvedLinks/unresolvedLinks，并对 cache.links/embeds 做规范化去重
    // 避免同一目标同时以“完整路径.md”与“短链名”两条形式重复出现
    const outgoingLinkSet = new Set<string>(this.outgoingLinksMap.get(file.path) ?? []);
    const resolvedBaseLowerSet = new Set<string>();
    for (const existing of outgoingLinkSet) {
      const b = extractLinkBasename(existing).toLowerCase();
      if (b) resolvedBaseLowerSet.add(b);
    }

    const metaWithResolver = this.app.metadataCache as unknown as {
      getFirstLinkpathDest?: (linkpath: string, sourcePath: string) => TFile | null;
    };
    const addRawLink = (rawLink: string | undefined) => {
      if (!rawLink) return;
      const cleanRaw = rawLink.split("#")[0].split("^")[0].trim();
      if (!cleanRaw) return;
      const resolvedDest = metaWithResolver.getFirstLinkpathDest?.(cleanRaw, file.path);
      if (resolvedDest?.path) {
        outgoingLinkSet.add(resolvedDest.path);
        resolvedBaseLowerSet.add(resolvedDest.basename.toLowerCase());
        return;
      }
      const rawBaseLower = extractLinkBasename(cleanRaw).toLowerCase();
      if (rawBaseLower && resolvedBaseLowerSet.has(rawBaseLower)) {
        return;
      }
      outgoingLinkSet.add(cleanRaw);
      if (rawBaseLower) resolvedBaseLowerSet.add(rawBaseLower);
    };

    if (cache?.links) {
      for (const l of cache.links) addRawLink(l.link);
    }
    if (cache?.embeds) {
      for (const e of cache.embeds) addRawLink(e.link);
    }

    return {
      path: file.path,
      basename: file.basename,
      folder,
      extension: file.extension.toLowerCase(),
      mtime: file.stat?.mtime ?? 0,
      aliases,
      tags: Array.from(tagSet),
      headings,
      headingEntries,
      backlinkCount: this.backlinkCounts.get(file.path) ?? 0,
      outgoingLinks: Array.from(outgoingLinkSet),
      properties,
      content,
      contentLower: content.toLowerCase(),
      contentLineOffset,
      preparedBasename: prepareText(file.basename),
      preparedFolder: prepareText(folder),
      preparedAliases: aliases.map((a) => prepareText(a)),
      preparedHeadings: headingEntries.map((h) => h.prepared),
    };
  }

  /**
   * 评估结构化筛选芯片（path / file / tag / content / [property:value] / ext / mtime / link）
   * - 单个芯片内支持同类多值 OR（`|`，ext 同时支持 `,`），命中任一候选值即成立
   * - 排除态（negated）遵循德摩根律：!(v1 || v2)，即“既不是 v1 也不是 v2”
   */
  private matchesChip(
    doc: IndexedDocument,
    chip: FilterChip,
    enablePinyin: boolean,
    now: number
  ): boolean {
    const candidates = splitFilterValues(chip.value, chip.kind);
    let matched = false;

    switch (chip.kind) {
      case "path": {
        matched = candidates.some((val) => {
          const valLower = val.toLowerCase();
          return (
            doc.path.toLowerCase().includes(valLower) ||
            matchSingleToken(doc.preparedFolder, val, enablePinyin) !== null
          );
        });
        break;
      }
      case "file": {
        matched = candidates.some(
          (val) => matchSingleToken(doc.preparedBasename, val, enablePinyin) !== null
        );
        break;
      }
      case "tag": {
        matched = candidates.some((val) => {
          const valLower = val.toLowerCase();
          return doc.tags.some(
            (t) =>
              t.toLowerCase() === valLower ||
              t.toLowerCase().startsWith(`${valLower}/`) ||
              t.toLowerCase().includes(valLower)
          );
        });
        break;
      }
      case "content": {
        matched = candidates.some((val) => doc.contentLower.includes(val.toLowerCase()));
        break;
      }
      case "ext": {
        matched = candidates.includes(doc.extension);
        break;
      }
      case "mtime": {
        matched = candidates.some((val) => matchesMtimeExpression(doc.mtime, val, now));
        break;
      }
      case "link": {
        matched = candidates.some((val) => {
          const valLower = val.toLowerCase();
          return doc.outgoingLinks.some((target) => {
            const targetLower = target.toLowerCase();
            if (targetLower.includes(valLower)) return true;
            const targetBase = extractLinkBasename(target);
            if (!targetBase) return false;
            if (targetBase.toLowerCase().includes(valLower)) return true;
            return enablePinyin
              ? matchSingleToken(prepareText(targetBase), val, true) !== null
              : false;
          });
        });
        break;
      }
      case "property": {
        const targetKeyLower = (chip.key ?? "").toLowerCase();
        for (const [k, vals] of Object.entries(doc.properties)) {
          if (k.toLowerCase() === targetKeyLower) {
            if (candidates.length === 0) {
              // [prop] 检查存在且非空；-[prop] 则精准筛出缺失或留空的文档
              matched = vals.length > 0;
            } else {
              matched = candidates.some((val) => {
                const valLower = val.toLowerCase();
                return vals.some((v) => v.toLowerCase().includes(valLower));
              });
            }
            if (matched) break;
          }
        }
        break;
      }
    }

    return chip.negated ? !matched : matched;
  }

  /**
   * 统一检索入口：同时支撑独立全局搜索页、极简快速切换与 [[ 双链补全
   */
  search(rawQuery: string, options: SearchOptions): SearchMatchDetail[] {
    const enablePinyin = options.enablePinyin ?? true;
    const includeContent = options.includeContent ?? options.mode === "global";
    const limit = options.limit ?? 60;
    const sortMode: SearchSortMode = options.sortMode ?? "relevance";
    const filterLogic: FilterLogicMode = options.filterLogic ?? "and";
    const frecencyMap = options.frecencyMap;
    const now = Date.now();

    const parsed = parseSearchQuery(rawQuery);
    const hasCriteria =
      parsed.terms.length > 0 || parsed.excludedTerms.length > 0 || parsed.chips.length > 0;

    // 空输入时：快速切换优先按 Frecency（近期常开）+ 最近修改排序
    if (!hasCriteria) {
      return Array.from(this.docs.values())
        .map((doc) => {
          const frecency = computeFrecencyBonus(frecencyMap?.[doc.path], now, 80);
          const ageDays = Math.max(0, (now - doc.mtime) / (1000 * 60 * 60 * 24));
          const recency = Math.max(0, 20 - Math.log2(ageDays + 1) * 2.5);
          return {
            doc,
            score: frecency + recency + getExtensionBonus(doc.extension) * 0.5,
            matchedFields: new Set<SearchMatchDetail["matchedFields"] extends Set<infer T> ? T : never>(),
            basenameRanges: [],
            folderRanges: [],
            snippets: [],
            totalContentMatches: 0,
          };
        })
        .sort(
          (a, b) =>
            b.score - a.score ||
            b.doc.mtime - a.doc.mtime ||
            NATURAL_COLLATOR.compare(a.doc.basename, b.doc.basename)
        )
        .slice(0, limit);
    }

    const positiveChips = parsed.chips.filter((c) => !c.negated);
    const negativeChips = parsed.chips.filter((c) => c.negated);
    const results: SearchMatchDetail[] = [];

    for (const doc of this.docs.values()) {
      // 1. 先过负向排除芯片（排除条件始终全局 AND 生效）
      let passedNegative = true;
      for (const chip of negativeChips) {
        if (!this.matchesChip(doc, chip, enablePinyin, now)) {
          passedNegative = false;
          break;
        }
      }
      if (!passedNegative) continue;

      // 2. 再过正向筛选芯片（支持 AND 全部满足 / OR 任一满足）
      const matchedPositiveChips: FilterChip[] = [];
      if (positiveChips.length > 0) {
        if (filterLogic === "or") {
          for (const chip of positiveChips) {
            if (this.matchesChip(doc, chip, enablePinyin, now)) {
              matchedPositiveChips.push(chip);
            }
          }
          if (matchedPositiveChips.length === 0) continue;
        } else {
          let passedAll = true;
          for (const chip of positiveChips) {
            if (!this.matchesChip(doc, chip, enablePinyin, now)) {
              passedAll = false;
              break;
            }
            matchedPositiveChips.push(chip);
          }
          if (!passedAll) continue;
        }
      }

      // 3. 过排除词（任一命中即排除）
      let excluded = false;
      for (const ex of parsed.excludedTerms) {
        const exLower = ex.toLowerCase();
        if (
          doc.path.toLowerCase().includes(exLower) ||
          (includeContent && doc.contentLower.includes(exLower)) ||
          doc.tags.some((t) => t.toLowerCase().includes(exLower))
        ) {
          excluded = true;
          break;
        }
      }
      if (excluded) continue;

      // 4. 多词空格乱序分层打分（OR 模式下命中更多筛选条件的文档自然靠前）
      let totalScore =
        filterLogic === "or" && positiveChips.length > 1
          ? matchedPositiveChips.length * 18
          : 0;
      const matchedFields: SearchMatchDetail["matchedFields"] = new Set();
      const basenameRanges: MatchRange[] = [];
      const folderRanges: MatchRange[] = [];
      let matchedAlias: SearchMatchDetail["matchedAlias"];
      let matchedHeading: SearchMatchDetail["matchedHeading"];
      const contentMatchedTerms: string[] = [];

      for (const chip of matchedPositiveChips) {
        if (chip.kind === "content") {
          for (const v of splitFilterValues(chip.value, "content")) {
            if (doc.contentLower.includes(v.toLowerCase())) {
              contentMatchedTerms.push(v);
            }
          }
          matchedFields.add("content");
        } else if (chip.kind === "tag") {
          matchedFields.add("tag");
        } else if (chip.kind === "property") {
          matchedFields.add("property");
        }
      }

      let allTermsMatched = true;

      for (const term of parsed.terms) {
        let bestTermScore = 0;
        const termLower = term.toLowerCase();

        // 3.1 文件名（严格分档）
        const nameHit = matchSingleToken(doc.preparedBasename, term, enablePinyin);
        if (nameHit) {
          const weighted = scoreBasenameHit(nameHit);
          if (weighted > bestTermScore) bestTermScore = weighted;
          basenameRanges.push(...nameHit.ranges);
          matchedFields.add("basename");
        }

        // 3.2 别名 aliases（文件名权重 0.9x）
        for (const aliasPrepared of doc.preparedAliases) {
          const aliasHit = matchSingleToken(aliasPrepared, term, enablePinyin);
          if (aliasHit) {
            const weighted = scoreBasenameHit(aliasHit) * 0.9;
            if (weighted > bestTermScore) bestTermScore = weighted;
            if (!matchedAlias) {
              matchedAlias = { text: aliasPrepared.text, ranges: aliasHit.ranges };
            }
            matchedFields.add("alias");
            break;
          }
        }

        // 3.3 目录路径（全局模式大幅降权，避免目录名泛滥）
        if (doc.folder) {
          const folderHit = matchSingleToken(doc.preparedFolder, term, enablePinyin);
          if (folderHit) {
            const weighted = scoreFolderHit(folderHit, options.mode);
            if (weighted > bestTermScore) bestTermScore = weighted;
            folderRanges.push(...folderHit.ranges);
            matchedFields.add("folder");
          }
        }

        // 3.4 全局模式专属字段：H1~H6 标题、标签、BM25 正文
        if (options.mode === "global") {
          let bestHeadingScore = 0;
          let bestHeadingMatch: { text: string; ranges: MatchRange[] } | undefined;
          for (const hEntry of doc.headingEntries) {
            const hHit = matchSingleToken(hEntry.prepared, term, enablePinyin);
            if (hHit) {
              const weighted = scoreHeadingHit(hHit, hEntry.level);
              if (weighted > bestHeadingScore) {
                bestHeadingScore = weighted;
                bestHeadingMatch = { text: hEntry.text, ranges: hHit.ranges };
              }
            }
          }
          if (bestHeadingScore > 0) {
            if (bestHeadingScore > bestTermScore) bestTermScore = bestHeadingScore;
            if (!matchedHeading && bestHeadingMatch) {
              matchedHeading = bestHeadingMatch;
            }
            matchedFields.add("heading");
          }

          // 标签匹配（精确 > 前缀嵌套 > 子串）
          let bestTagScore = 0;
          for (const tag of doc.tags) {
            const tl = tag.toLowerCase();
            if (tl === termLower) {
              bestTagScore = Math.max(bestTagScore, 140);
            } else if (tl.startsWith(`${termLower}/`)) {
              bestTagScore = Math.max(bestTagScore, 118);
            } else if (tl.includes(termLower)) {
              bestTagScore = Math.max(bestTagScore, 95);
            }
          }
          if (bestTagScore > 0) {
            if (bestTagScore > bestTermScore) bestTermScore = bestTagScore;
            matchedFields.add("tag");
          }

          // 正文全文轻量 BM25 打分（词频饱和 + 文档长度归一化）
          if (includeContent && doc.contentLower.includes(termLower)) {
            const contentScore = scoreContentBM25(doc.contentLower, termLower, this.avgDocLen);
            if (contentScore > bestTermScore) bestTermScore = contentScore;
            contentMatchedTerms.push(term);
            matchedFields.add("content");
          }
        }

        if (bestTermScore <= 0) {
          allTermsMatched = false;
          break;
        }
        totalScore += bestTermScore;
      }

      if (!allTermsMatched) continue;

      // 4. 提取正文多处命中上下文片段 + 计算多词同行邻近奖励
      let snippets: ContentSnippetMatch[] = [];
      let totalContentMatches = 0;
      let proximityBonus = 0;

      if (contentMatchedTerms.length > 0 && doc.content) {
        const extracted = findContentSnippets(
          doc.content,
          contentMatchedTerms,
          doc.contentLineOffset,
          25
        );
        snippets = extracted.snippets;
        totalContentMatches = extracted.totalMatches;

        // 多词同行邻近奖励：多个不同搜索词出现在同一行时显著加分
        const uniqueContentTerms = Array.from(
          new Set(contentMatchedTerms.map((t) => t.toLowerCase()))
        );
        if (uniqueContentTerms.length >= 2) {
          const hasCoOccurrence = snippets.some((snip) => {
            const lower = snip.snippet.toLowerCase();
            let hitsOnLine = 0;
            for (const q of uniqueContentTerms) {
              if (lower.includes(q)) hitsOnLine++;
            }
            return hitsOnLine >= 2;
          });
          if (hasCoOccurrence) {
            proximityBonus = 35;
          }
        }
      }

      // 5. 综合结构加权：文件类型 + 双链入链热度 + 近期修改 + Frecency 访问热度
      const ageDays = Math.max(0, (now - doc.mtime) / (1000 * 60 * 60 * 24));
      const recencyBonus = Math.max(0, 12 - Math.log2(ageDays + 1) * 2);
      const extBonus = getExtensionBonus(doc.extension);
      const backlinkBonus = Math.min(28, Math.log2(doc.backlinkCount + 1) * 7);
      const frecencyBonus = computeFrecencyBonus(
        frecencyMap?.[doc.path],
        now,
        options.mode === "switcher" ? 80 : 18
      );

      const finalScore =
        totalScore + proximityBonus + extBonus + backlinkBonus + recencyBonus + frecencyBonus;

      const firstSnippet = snippets[0];
      results.push({
        doc,
        score: finalScore,
        matchedFields,
        basenameRanges: mergeRanges(basenameRanges),
        folderRanges: mergeRanges(folderRanges),
        matchedAlias,
        matchedHeading,
        snippet: firstSnippet?.snippet,
        snippetRanges: firstSnippet?.ranges,
        matchedLine: firstSnippet?.line,
        snippets,
        totalContentMatches,
      });
    }

    // 6. 按所选排序维度排序（结合中文自然编号序兜底）
    results.sort((a, b) => {
      switch (sortMode) {
        case "mtime-desc":
          return (
            b.doc.mtime - a.doc.mtime ||
            NATURAL_COLLATOR.compare(a.doc.basename, b.doc.basename)
          );
        case "mtime-asc":
          return (
            a.doc.mtime - b.doc.mtime ||
            NATURAL_COLLATOR.compare(a.doc.basename, b.doc.basename)
          );
        case "name-asc":
          return NATURAL_COLLATOR.compare(a.doc.basename, b.doc.basename);
        case "name-desc":
          return NATURAL_COLLATOR.compare(b.doc.basename, a.doc.basename);
        case "matches-desc":
          return (
            b.totalContentMatches - a.totalContentMatches ||
            b.score - a.score ||
            NATURAL_COLLATOR.compare(a.doc.basename, b.doc.basename)
          );
        case "relevance":
        default: {
          // 当查询不含自由关键词（纯筛选模式如 tag:#底盘）时，相关性同档优先按最近修改 + 自然序
          if (parsed.terms.length === 0) {
            return (
              b.doc.mtime - a.doc.mtime ||
              NATURAL_COLLATOR.compare(a.doc.basename, b.doc.basename)
            );
          }
          const scoreDiff = b.score - a.score;
          if (Math.abs(scoreDiff) > 0.001) return scoreDiff;
          return (
            b.doc.mtime - a.doc.mtime ||
            NATURAL_COLLATOR.compare(a.doc.basename, b.doc.basename)
          );
        }
      }
    });

    return results.slice(0, limit);
  }

  /**
   * 专为 [[ 双链补全提供的轻量查询（复用同一套拼音+多词乱序+别名/路径打分）
   */
  searchForWikiLink(
    query: string,
    enablePinyin = true,
    limit = 30,
    frecencyMap?: Record<string, FrecencyEntry>
  ): SearchMatchDetail[] {
    return this.search(query, {
      mode: "switcher",
      enablePinyin,
      includeContent: false,
      limit,
      frecencyMap,
    });
  }

  /**
   * 汇总全库目录、标签、Frontmatter 属性、文件类型与引用目标（静态全库口径）
   */
  getFacetCatalog(): FacetCatalog {
    return this.buildFacetCatalogFromDocs(Array.from(this.docs.values()), false);
  }

  /**
   * 动态分面统计（Exclude-Self 自排除分面策略）：
   * - 根据当前已加入的筛选条件与自由关键词实时收窄各筛选菜单的选项与计数
   * - 对于支持同类多值连续点选的当前维度（ext / path / 指定属性 key 的常用值），
   *   自动排除该维度自身的芯片约束，避免点选一项后其它候选计数归零或无法取消勾选
   * - 在 OR 芯片模式下放开正向芯片，仅按自由词与排除项约束，确保仍可选入新并集分支
   */
  getDynamicFacetCatalog(options: DynamicFacetOptions): FacetCatalog {
    const raw = (options.rawQuery ?? "").trim();
    if (!raw) {
      return this.getFacetCatalog();
    }

    const enablePinyin = options.enablePinyin ?? true;
    const filterLogic: FilterLogicMode = options.filterLogic ?? "and";
    const activeKind = options.activeKind;
    const activePropLower = (options.activePropertyKey ?? "").trim().toLowerCase();
    const now = Date.now();

    const parsed = parseSearchQuery(raw);
    const isSelfDimensionChip = (c: FilterChip): boolean => {
      if (activeKind === "ext" && c.kind === "ext") return true;
      if (activeKind === "path" && c.kind === "path") return true;
      if (
        activeKind === "property" &&
        activePropLower &&
        c.kind === "property" &&
        (c.key ?? "").toLowerCase() === activePropLower &&
        c.value.trim().length > 0
      ) {
        return true;
      }
      return false;
    };

    const negativeChips = parsed.chips.filter((c) => c.negated && !isSelfDimensionChip(c));
    const positiveChips = parsed.chips.filter((c) => {
      if (c.negated) return false;
      if (filterLogic === "or") return false;
      if (isSelfDimensionChip(c)) return false;
      return true;
    });

    const hasFilter =
      parsed.terms.length > 0 ||
      parsed.excludedTerms.length > 0 ||
      negativeChips.length > 0 ||
      positiveChips.length > 0;

    if (!hasFilter) {
      return this.getFacetCatalog();
    }

    const subsetDocs: IndexedDocument[] = [];
    for (const doc of this.docs.values()) {
      let ok = true;
      for (const chip of negativeChips) {
        if (!this.matchesChip(doc, chip, enablePinyin, now)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      for (const chip of positiveChips) {
        if (!this.matchesChip(doc, chip, enablePinyin, now)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      let excluded = false;
      for (const ex of parsed.excludedTerms) {
        const exLower = ex.toLowerCase();
        if (
          doc.path.toLowerCase().includes(exLower) ||
          doc.contentLower.includes(exLower) ||
          doc.tags.some((t) => t.toLowerCase().includes(exLower))
        ) {
          excluded = true;
          break;
        }
      }
      if (excluded) continue;

      if (parsed.terms.length > 0 && !this.matchesAllFreeTerms(doc, parsed.terms, enablePinyin)) {
        continue;
      }

      subsetDocs.push(doc);
    }

    return this.buildFacetCatalogFromDocs(subsetDocs, true);
  }

  private matchesAllFreeTerms(
    doc: IndexedDocument,
    terms: string[],
    enablePinyin: boolean
  ): boolean {
    for (const term of terms) {
      const termLower = term.toLowerCase();
      if (matchSingleToken(doc.preparedBasename, term, enablePinyin) !== null) continue;
      if (doc.preparedAliases.some((a) => matchSingleToken(a, term, enablePinyin) !== null)) {
        continue;
      }
      if (doc.folder && matchSingleToken(doc.preparedFolder, term, enablePinyin) !== null) {
        continue;
      }
      if (doc.headingEntries.some((h) => matchSingleToken(h.prepared, term, enablePinyin) !== null)) {
        continue;
      }
      if (doc.tags.some((t) => t.toLowerCase().includes(termLower))) continue;
      if (doc.contentLower.includes(termLower)) continue;
      return false;
    }
    return true;
  }

  private buildFacetCatalogFromDocs(
    docs: IndexedDocument[],
    isSubset: boolean
  ): FacetCatalog {
    const folderCounts = new Map<string, number>();
    const tagCounts = new Map<string, number>();
    const propMap = new Map<string, { count: number; valueCounts: Map<string, number> }>();
    const extCounts = new Map<string, number>();
    const subsetLinkTargetCounts = new Map<string, number>();

    for (const doc of docs) {
      if (doc.folder) {
        const parts = doc.folder.split("/");
        let acc = "";
        for (const p of parts) {
          acc = acc ? `${acc}/${p}` : p;
          folderCounts.set(acc, (folderCounts.get(acc) ?? 0) + 1);
        }
      }

      for (const tag of doc.tags) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }

      for (const [key, vals] of Object.entries(doc.properties)) {
        const entry = propMap.get(key) ?? { count: 0, valueCounts: new Map<string, number>() };
        entry.count += 1;
        const seenInDoc = new Set<string>();
        for (const v of vals) {
          if (v.length <= 48 && !seenInDoc.has(v)) {
            seenInDoc.add(v);
            entry.valueCounts.set(v, (entry.valueCounts.get(v) ?? 0) + 1);
          }
        }
        propMap.set(key, entry);
      }

      if (doc.extension) {
        extCounts.set(doc.extension, (extCounts.get(doc.extension) ?? 0) + 1);
      }

      if (isSubset && doc.outgoingLinks.length > 0) {
        // 单篇文档内按不带路径的目标名（小写）去重，避免同一引用重复计数
        const seenTargetNamesInDoc = new Set<string>();
        for (const target of doc.outgoingLinks) {
          const knownDoc = this.docs.get(target);
          const basename = (knownDoc ? knownDoc.basename : extractLinkBasename(target) || target).trim();
          const key = basename.toLowerCase();
          if (!key || seenTargetNamesInDoc.has(key)) continue;
          seenTargetNamesInDoc.add(key);
          subsetLinkTargetCounts.set(basename, (subsetLinkTargetCounts.get(basename) ?? 0) + 1);
        }
      }
    }

    const folderEntries = Array.from(folderCounts.entries())
      .map(([folder, count]) => ({ folder, count }))
      .sort((a, b) => NATURAL_COLLATOR.compare(a.folder, b.folder));
    const folders = folderEntries.map((item) => item.folder);

    const tags = Array.from(tagCounts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || NATURAL_COLLATOR.compare(a.tag, b.tag));

    const properties = Array.from(propMap.entries())
      .map(([key, info]) => {
        const sortedVals = Array.from(info.valueCounts.entries())
          .sort((a, b) => b[1] - a[1] || NATURAL_COLLATOR.compare(a[0], b[0]))
          .slice(0, 40);
        const valueCounts: Record<string, number> = {};
        for (const [val, cnt] of sortedVals) {
          valueCounts[val] = cnt;
        }
        return {
          key,
          count: info.count,
          values: sortedVals.map(([val]) => val),
          valueCounts,
        };
      })
      .sort((a, b) => b.count - a.count || NATURAL_COLLATOR.compare(a.key, b.key));

    const extensions = Array.from(extCounts.entries())
      .map(([ext, count]) => ({ ext, count }))
      .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext));

    let linkTargets: { path: string; basename: string; backlinkCount: number }[];
    if (isSubset) {
      const targetMap = new Map<string, { path: string; basename: string; backlinkCount: number }>();
      for (const [basename, count] of subsetLinkTargetCounts.entries()) {
        const key = basename.toLowerCase();
        const existing = targetMap.get(key);
        if (existing) {
          existing.backlinkCount += count;
        } else {
          targetMap.set(key, { path: basename, basename, backlinkCount: count });
        }
      }
      linkTargets = Array.from(targetMap.values()).sort(
        (a, b) =>
          b.backlinkCount - a.backlinkCount || NATURAL_COLLATOR.compare(a.basename, b.basename)
      );
    } else {
      // 全库模式下同样按不带路径的 basename 合并去重，只保留干净参考形式
      const targetMap = new Map<string, { path: string; basename: string; backlinkCount: number }>();
      for (const doc of this.docs.values()) {
        if (doc.extension !== "md" && doc.backlinkCount <= 0) continue;
        const key = doc.basename.toLowerCase();
        const existing = targetMap.get(key);
        if (existing) {
          existing.backlinkCount += doc.backlinkCount;
        } else {
          targetMap.set(key, {
            path: doc.path,
            basename: doc.basename,
            backlinkCount: doc.backlinkCount,
          });
        }
      }
      linkTargets = Array.from(targetMap.values()).sort(
        (a, b) =>
          b.backlinkCount - a.backlinkCount || NATURAL_COLLATOR.compare(a.basename, b.basename)
      );
    }

    return {
      folders,
      folderEntries,
      tags,
      properties,
      extensions,
      linkTargets,
      totalDocs: docs.length,
    };
  }
}

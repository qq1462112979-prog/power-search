import type { App, CachedMetadata, TAbstractFile, TFile } from "obsidian";
import {
  findContentSnippets,
  matchSingleToken,
  mergeRanges,
  prepareText,
  TokenMatchResult,
} from "./pinyinMatcher";
import { parseSearchQuery } from "./queryParser";
import {
  ContentSnippetMatch,
  FacetCatalog,
  FilterChip,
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
  frecencyMap?: Record<string, FrecencyEntry>;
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
 * 统一检索引擎内核：
 * - 单一数据源同时服务：独立全局搜索页、极简快速切换弹窗、编辑器 [[ 双链模糊补全
 * - 支持分层相关性 + 轻量 BM25 正文打分 + 多词同行邻近奖励 + 入链权重 + 近期访问 Frecency + 多维度显式排序
 */
export class UnifiedSearchIndex {
  private app: App;
  private docs = new Map<string, IndexedDocument>();
  private backlinkCounts = new Map<string, number>();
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
   * 从 Obsidian 原生 metadataCache.resolvedLinks 汇总每篇笔记的被引用次数（入链数）
   */
  refreshBacklinkCounts(): void {
    this.recomputeBacklinkCounts();
    for (const doc of this.docs.values()) {
      doc.backlinkCount = this.backlinkCounts.get(doc.path) ?? 0;
    }
  }

  private recomputeBacklinkCounts(): void {
    const counts = new Map<string, number>();
    const resolvedLinks = (
      this.app.metadataCache as unknown as {
        resolvedLinks?: Record<string, Record<string, number>>;
      }
    )?.resolvedLinks;

    if (resolvedLinks) {
      for (const targets of Object.values(resolvedLinks)) {
        if (!targets) continue;
        for (const targetPath of Object.keys(targets)) {
          counts.set(targetPath, (counts.get(targetPath) ?? 0) + 1);
        }
      }
    }
    this.backlinkCounts = counts;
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
   * 评估结构化筛选芯片（path / file / tag / content / [property:value] / ext）是否满足条件
   */
  private matchesChip(doc: IndexedDocument, chip: FilterChip, enablePinyin: boolean): boolean {
    const valLower = chip.value.toLowerCase();
    let matched = false;

    switch (chip.kind) {
      case "path": {
        matched =
          doc.path.toLowerCase().includes(valLower) ||
          matchSingleToken(doc.preparedFolder, chip.value, enablePinyin) !== null;
        break;
      }
      case "file": {
        matched = matchSingleToken(doc.preparedBasename, chip.value, enablePinyin) !== null;
        break;
      }
      case "tag": {
        matched = doc.tags.some(
          (t) =>
            t.toLowerCase() === valLower ||
            t.toLowerCase().startsWith(`${valLower}/`) ||
            t.toLowerCase().includes(valLower)
        );
        break;
      }
      case "content": {
        matched = doc.contentLower.includes(valLower);
        break;
      }
      case "ext": {
        const candidates = valLower
          .split(",")
          .map((s) => s.replace(/^\.+/, "").trim())
          .filter(Boolean);
        matched = candidates.includes(doc.extension);
        break;
      }
      case "property": {
        const targetKeyLower = (chip.key ?? "").toLowerCase();
        for (const [k, vals] of Object.entries(doc.properties)) {
          if (k.toLowerCase() === targetKeyLower) {
            if (!valLower) {
              matched = vals.length > 0;
            } else {
              matched = vals.some((v) => v.toLowerCase().includes(valLower));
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

    const results: SearchMatchDetail[] = [];

    for (const doc of this.docs.values()) {
      // 1. 先过结构化筛选芯片（必须全部满足）
      let passedChips = true;
      for (const chip of parsed.chips) {
        if (!this.matchesChip(doc, chip, enablePinyin)) {
          passedChips = false;
          break;
        }
      }
      if (!passedChips) continue;

      // 2. 过排除词（任一命中即排除）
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

      // 3. 多词空格乱序分层打分
      let totalScore = 0;
      const matchedFields: SearchMatchDetail["matchedFields"] = new Set();
      const basenameRanges: MatchRange[] = [];
      const folderRanges: MatchRange[] = [];
      let matchedAlias: SearchMatchDetail["matchedAlias"];
      let matchedHeading: SearchMatchDetail["matchedHeading"];
      const contentMatchedTerms: string[] = [];

      for (const chip of parsed.chips) {
        if (!chip.negated && chip.kind === "content") {
          contentMatchedTerms.push(chip.value);
          matchedFields.add("content");
        } else if (!chip.negated && chip.kind === "tag") {
          matchedFields.add("tag");
        } else if (!chip.negated && chip.kind === "property") {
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
   * 汇总全库目录、标签、Frontmatter 属性与文件类型（后缀），供可视化筛选栏点选
   */
  getFacetCatalog(): FacetCatalog {
    const folderSet = new Set<string>();
    const tagCounts = new Map<string, number>();
    const propMap = new Map<string, { count: number; values: Set<string> }>();
    const extCounts = new Map<string, number>();

    for (const doc of this.docs.values()) {
      if (doc.folder) {
        const parts = doc.folder.split("/");
        let acc = "";
        for (const p of parts) {
          acc = acc ? `${acc}/${p}` : p;
          folderSet.add(acc);
        }
      }

      for (const tag of doc.tags) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }

      for (const [key, vals] of Object.entries(doc.properties)) {
        const entry = propMap.get(key) ?? { count: 0, values: new Set<string>() };
        entry.count += 1;
        for (const v of vals) {
          if (v.length <= 48 && entry.values.size < 30) {
            entry.values.add(v);
          }
        }
        propMap.set(key, entry);
      }

      if (doc.extension) {
        extCounts.set(doc.extension, (extCounts.get(doc.extension) ?? 0) + 1);
      }
    }

    const folders = Array.from(folderSet).sort((a, b) => NATURAL_COLLATOR.compare(a, b));
    const tags = Array.from(tagCounts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || NATURAL_COLLATOR.compare(a.tag, b.tag));
    const properties = Array.from(propMap.entries())
      .map(([key, info]) => ({
        key,
        count: info.count,
        values: Array.from(info.values).sort((a, b) => NATURAL_COLLATOR.compare(a, b)),
      }))
      .sort((a, b) => b.count - a.count || NATURAL_COLLATOR.compare(a.key, b.key));
    const extensions = Array.from(extCounts.entries())
      .map(([ext, count]) => ({ ext, count }))
      .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext));

    return { folders, tags, properties, extensions };
  }
}

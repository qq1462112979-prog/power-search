import type { App, CachedMetadata, TAbstractFile, TFile } from "obsidian";
import { findContentSnippet, matchSingleToken, mergeRanges, prepareText } from "./pinyinMatcher";
import { parseSearchQuery } from "./queryParser";
import {
  FacetCatalog,
  FilterChip,
  IndexedDocument,
  MatchRange,
  SearchMatchDetail,
  SearchMode,
} from "./types";

export interface SearchOptions {
  mode: SearchMode;
  enablePinyin?: boolean;
  includeContent?: boolean;
  limit?: number;
}

const FRONTMATTER_REGEX = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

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
 * 统一检索引擎内核：
 * - 单一数据源同时服务：弹窗式全局搜索、快速切换（Quick Switcher）、编辑器 [[ 双链模糊补全
 * - 支持增量同步 Vault 变更、Frontmatter 属性、标签、标题、别名与正文全文
 */
export class UnifiedSearchIndex {
  private app: App;
  private docs = new Map<string, IndexedDocument>();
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
   * 首次全量构建索引（支持 Markdown 正文缓存与非 Markdown 附件元数据索引）
   */
  async buildFullIndex(): Promise<void> {
    if (this.isIndexing) return;
    this.isIndexing = true;
    try {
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
      this.ready = true;
    } finally {
      this.isIndexing = false;
    }
  }

  async updateFile(file: TFile): Promise<void> {
    const doc = await this.indexSingleFile(file);
    this.docs.set(doc.path, doc);
  }

  removeFile(path: string): void {
    this.docs.delete(path);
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

    // 2. 提取标题
    const headings = (cache?.headings ?? []).map((h) => h.heading).filter(Boolean);

    // 3. 读取 Markdown 正文（跳过超长二进制或非文本附件）
    let content = "";
    if (file.extension.toLowerCase() === "md") {
      try {
        const raw = await this.app.vault.cachedRead(file);
        const body = raw.replace(FRONTMATTER_REGEX, "");
        content = body.length > this.maxContentLength ? body.slice(0, this.maxContentLength) : body;
      } catch {
        content = "";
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
      properties,
      content,
      contentLower: content.toLowerCase(),
      preparedBasename: prepareText(file.basename),
      preparedFolder: prepareText(folder),
      preparedAliases: aliases.map((a) => prepareText(a)),
      preparedHeadings: headings.map((h) => prepareText(h)),
    };
  }

  /**
   * 评估结构化筛选芯片（path / file / tag / content / [property:value]）是否满足条件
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
          (t) => t.toLowerCase() === valLower || t.toLowerCase().startsWith(`${valLower}/`) || t.toLowerCase().includes(valLower)
        );
        break;
      }
      case "content": {
        matched = doc.contentLower.includes(valLower);
        break;
      }
      case "property": {
        const targetKeyLower = (chip.key ?? "").toLowerCase();
        for (const [k, vals] of Object.entries(doc.properties)) {
          if (k.toLowerCase() === targetKeyLower) {
            if (!valLower) {
              // 仅检查属性存在，如 [status]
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
   * 统一检索入口：同时支撑弹窗全局搜索、快速切换与 [[ 补全
   */
  search(rawQuery: string, options: SearchOptions): SearchMatchDetail[] {
    const enablePinyin = options.enablePinyin ?? true;
    const includeContent = options.includeContent ?? options.mode === "global";
    const limit = options.limit ?? 60;

    const parsed = parseSearchQuery(rawQuery);
    const hasCriteria =
      parsed.terms.length > 0 || parsed.excludedTerms.length > 0 || parsed.chips.length > 0;

    // 空输入时返回最近修改的笔记（快速切换友好）
    if (!hasCriteria) {
      return Array.from(this.docs.values())
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, limit)
        .map((doc) => ({
          doc,
          score: doc.mtime / 1e12,
          matchedFields: new Set(),
          basenameRanges: [],
          folderRanges: [],
        }));
    }

    const now = Date.now();
    const results: SearchMatchDetail[] = [];

    for (const doc of this.docs.values()) {
      // 1. 先过结构化筛选芯片（全部 AND）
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

      // 3. 多词空格乱序匹配：每个正向词必须在文件名/别名/路径/标题/标签/正文至少命中一处
      let totalScore = 0;
      const matchedFields: SearchMatchDetail["matchedFields"] = new Set();
      const basenameRanges: MatchRange[] = [];
      const folderRanges: MatchRange[] = [];
      let matchedAlias: SearchMatchDetail["matchedAlias"];
      let matchedHeading: SearchMatchDetail["matchedHeading"];
      const contentMatchedTerms: string[] = [];

      // 来自 content: 芯片的词也纳入摘要提取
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

        // 3.1 文件名（最高权重）
        const nameHit = matchSingleToken(doc.preparedBasename, term, enablePinyin);
        if (nameHit) {
          const weighted = nameHit.score * (options.mode === "switcher" ? 3.2 : 2.6);
          if (weighted > bestTermScore) bestTermScore = weighted;
          basenameRanges.push(...nameHit.ranges);
          matchedFields.add("basename");
        }

        // 3.2 别名 aliases（次高权重）
        for (const aliasPrepared of doc.preparedAliases) {
          const aliasHit = matchSingleToken(aliasPrepared, term, enablePinyin);
          if (aliasHit) {
            const weighted = aliasHit.score * (options.mode === "switcher" ? 2.8 : 2.2);
            if (weighted > bestTermScore) bestTermScore = weighted;
            if (!matchedAlias) {
              matchedAlias = { text: aliasPrepared.text, ranges: aliasHit.ranges };
            }
            matchedFields.add("alias");
            break;
          }
        }

        // 3.3 目录路径（支持多词乱序：如 "项目 笔记" 同时命中路径和文件名）
        if (doc.folder) {
          const folderHit = matchSingleToken(doc.preparedFolder, term, enablePinyin);
          if (folderHit) {
            const weighted = folderHit.score * 1.4;
            if (weighted > bestTermScore) bestTermScore = weighted;
            folderRanges.push(...folderHit.ranges);
            matchedFields.add("folder");
          }
        }

        // 3.4 标题 Headings
        for (const headingPrepared of doc.preparedHeadings) {
          const hHit = matchSingleToken(headingPrepared, term, enablePinyin);
          if (hHit) {
            const weighted = hHit.score * 1.6;
            if (weighted > bestTermScore) bestTermScore = weighted;
            if (!matchedHeading) {
              matchedHeading = { text: headingPrepared.text, ranges: hHit.ranges };
            }
            matchedFields.add("heading");
            break;
          }
        }

        // 3.5 标签匹配
        const termLower = term.toLowerCase();
        if (doc.tags.some((t) => t.toLowerCase().includes(termLower))) {
          const weighted = 125;
          if (weighted > bestTermScore) bestTermScore = weighted;
          matchedFields.add("tag");
        }

        // 3.6 正文全文匹配
        if (includeContent && doc.contentLower.includes(termLower)) {
          const weighted = 90;
          if (weighted > bestTermScore) bestTermScore = weighted;
          contentMatchedTerms.push(term);
          matchedFields.add("content");
        }

        if (bestTermScore <= 0) {
          allTermsMatched = false;
          break;
        }
        totalScore += bestTermScore;
      }

      if (!allTermsMatched) continue;

      // 4. 仅筛选芯片无关键词时给基础分，并加入轻微的最近修改加权
      const ageDays = Math.max(0, (now - doc.mtime) / (1000 * 60 * 60 * 24));
      const recencyBonus = Math.max(0, 14 - Math.log2(ageDays + 1) * 2.5);
      const mdBonus = doc.extension === "md" ? 6 : 0;
      const finalScore = totalScore + recencyBonus + mdBonus;

      // 5. 提取正文命中摘要
      let snippet: string | undefined;
      let snippetRanges: MatchRange[] | undefined;
      let matchedLine: number | undefined;
      if (contentMatchedTerms.length > 0 && doc.content) {
        const snippetInfo = findContentSnippet(doc.content, doc.contentLower, contentMatchedTerms);
        if (snippetInfo) {
          snippet = snippetInfo.snippet;
          snippetRanges = snippetInfo.ranges;
          matchedLine = snippetInfo.line;
        }
      }

      results.push({
        doc,
        score: finalScore,
        matchedFields,
        basenameRanges: mergeRanges(basenameRanges),
        folderRanges: mergeRanges(folderRanges),
        matchedAlias,
        matchedHeading,
        snippet,
        snippetRanges,
        matchedLine,
      });
    }

    results.sort((a, b) => b.score - a.score || b.doc.mtime - a.doc.mtime);
    return results.slice(0, limit);
  }

  /**
   * 专为 [[ 双链补全提供的轻量查询（复用同一套拼音+多词乱序+别名/路径打分）
   */
  searchForWikiLink(query: string, enablePinyin = true, limit = 30): SearchMatchDetail[] {
    return this.search(query, {
      mode: "switcher",
      enablePinyin,
      includeContent: false,
      limit,
    });
  }

  /**
   * 汇总全库目录、标签与 Frontmatter 属性元数据，供可视化筛选栏做点选菜单
   */
  getFacetCatalog(): FacetCatalog {
    const folderSet = new Set<string>();
    const tagCounts = new Map<string, number>();
    const propMap = new Map<string, { count: number; values: Set<string> }>();

    for (const doc of this.docs.values()) {
      if (doc.folder) {
        // 同时收集每一级祖先目录，方便筛选大目录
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
    }

    const folders = Array.from(folderSet).sort((a, b) => a.localeCompare(b));
    const tags = Array.from(tagCounts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
    const properties = Array.from(propMap.entries())
      .map(([key, info]) => ({
        key,
        count: info.count,
        values: Array.from(info.values).sort((a, b) => a.localeCompare(b)),
      }))
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

    return { folders, tags, properties };
  }
}

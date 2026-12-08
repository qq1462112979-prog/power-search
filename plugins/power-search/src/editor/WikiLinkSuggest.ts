import {
  App,
  Editor,
  EditorPosition,
  EditorSuggest,
  EditorSuggestContext,
  EditorSuggestTriggerInfo,
  TFile,
} from "obsidian";
import { matchSingleToken, prepareText } from "../engine/pinyinMatcher";
import { UnifiedSearchIndex } from "../engine/searchIndex";
import { MatchRange } from "../engine/types";
import type PowerSearchPlugin from "../main";
import { renderHighlightedText } from "../ui/highlight";

export type WikiSuggestion =
  | {
      kind: "file";
      file: TFile;
      basename: string;
      folder: string;
      alias?: string;
      basenameRanges: MatchRange[];
      folderRanges: MatchRange[];
      aliasRanges?: MatchRange[];
    }
  | {
      kind: "heading";
      file: TFile;
      heading: string;
      level: number;
      ranges: MatchRange[];
      isCurrentFile: boolean;
    }
  | {
      kind: "alias";
      file: TFile;
      targetText: string;
      alias: string;
      ranges: MatchRange[];
    };

/**
 * 统一 [[ 双链模糊补全器：
 * - 直接复用 UnifiedSearchIndex（支持中文拼音/首字母、多词乱序、别名与路径模糊匹配）
 * - 支持 [[文件名#标题 同样使用拼音模糊匹配
 * - 支持 [[文件名|别名 补全显示文本
 * - 遇到 ^ 块引用时自动放行给 Obsidian 原生补全
 */
export class UnifiedWikiLinkSuggest extends EditorSuggest<WikiSuggestion> {
  private plugin: PowerSearchPlugin;
  private index: UnifiedSearchIndex;

  constructor(app: App, plugin: PowerSearchPlugin, index: UnifiedSearchIndex) {
    super(app);
    this.plugin = plugin;
    this.index = index;
    this.setInstructions([
      { command: "拼音 / 空格分词", purpose: "模糊检索笔记与别名" },
      { command: "输入 #", purpose: "模糊链接到标题" },
      { command: "输入 |", purpose: "设置显示别名" },
      { command: "输入 ^", purpose: "切换原生块引用" },
    ]);
  }

  onTrigger(
    cursor: EditorPosition,
    editor: Editor,
    _file: TFile | null
  ): EditorSuggestTriggerInfo | null {
    if (!this.plugin.settings.enableWikiLinkFuzzySuggest) {
      return null;
    }

    const linePrefix = editor.getLine(cursor.line).slice(0, cursor.ch);
    const openIdx = linePrefix.lastIndexOf("[[");
    if (openIdx === -1) return null;

    const closeIdx = linePrefix.lastIndexOf("]]");
    if (closeIdx > openIdx) return null;

    const innerQuery = linePrefix.slice(openIdx + 2);

    // 遇到块引用符号 ^ 时放行给 Obsidian 原生 EditorSuggest
    if (innerQuery.includes("^")) {
      return null;
    }

    return {
      start: { line: cursor.line, ch: openIdx + 2 },
      end: { line: cursor.line, ch: cursor.ch },
      query: innerQuery,
    };
  }

  getSuggestions(context: EditorSuggestContext): WikiSuggestion[] {
    const raw = context.query;
    const enablePinyin = this.plugin.settings.enablePinyinFuzzy;

    // 1. [[笔记名|别名 补全
    const pipeIdx = raw.indexOf("|");
    if (pipeIdx !== -1) {
      const targetPart = raw.slice(0, pipeIdx).trim();
      const aliasQuery = raw.slice(pipeIdx + 1).trim();
      const targetFile = this.resolveTargetFile(targetPart, context.file);
      if (!targetFile) return [];

      const doc = this.index.getDocument(targetFile.path);
      const aliases = doc?.aliases ?? [];
      const suggestions: WikiSuggestion[] = [];

      for (const alias of aliases) {
        if (!aliasQuery) {
          suggestions.push({
            kind: "alias",
            file: targetFile,
            targetText: targetPart,
            alias,
            ranges: [],
          });
        } else {
          const hit = matchSingleToken(prepareText(alias), aliasQuery, enablePinyin);
          if (hit) {
            suggestions.push({
              kind: "alias",
              file: targetFile,
              targetText: targetPart,
              alias,
              ranges: hit.ranges,
            });
          }
        }
      }
      return suggestions;
    }

    // 2. [[笔记名#标题 或 [[#本文件标题 模糊补全
    const hashIdx = raw.indexOf("#");
    if (hashIdx !== -1) {
      const targetPart = raw.slice(0, hashIdx).trim();
      const headingQuery = raw.slice(hashIdx + 1).trim();
      const isCurrentFile = targetPart.length === 0;
      const targetFile = isCurrentFile
        ? context.file
        : this.resolveTargetFile(targetPart, context.file);

      if (!targetFile) return [];

      const headings = this.app.metadataCache.getFileCache(targetFile)?.headings ?? [];
      const matchedHeadings: { item: WikiSuggestion; score: number }[] = [];

      for (const h of headings) {
        if (!headingQuery) {
          matchedHeadings.push({
            score: 1,
            item: {
              kind: "heading",
              file: targetFile,
              heading: h.heading,
              level: h.level,
              ranges: [],
              isCurrentFile,
            },
          });
        } else {
          const hit = matchSingleToken(prepareText(h.heading), headingQuery, enablePinyin);
          if (hit) {
            matchedHeadings.push({
              score: hit.score,
              item: {
                kind: "heading",
                file: targetFile,
                heading: h.heading,
                level: h.level,
                ranges: hit.ranges,
                isCurrentFile,
              },
            });
          }
        }
      }

      matchedHeadings.sort((a, b) => b.score - a.score);
      return matchedHeadings.slice(0, 25).map((entry) => entry.item);
    }

    // 3. 常规 [[ 笔记模糊检索（复用同一个统一检索引擎！）
    const matches = this.index.searchForWikiLink(
      raw,
      enablePinyin,
      25,
      this.plugin.settings.recentOpens
    );
    const results: WikiSuggestion[] = [];

    for (const match of matches) {
      const file = this.app.vault.getAbstractFileByPath(match.doc.path);
      if (!(file instanceof TFile)) continue;

      results.push({
        kind: "file",
        file,
        basename: match.doc.basename,
        folder: match.doc.folder,
        alias: match.matchedAlias?.text,
        basenameRanges: match.basenameRanges,
        folderRanges: match.folderRanges,
        aliasRanges: match.matchedAlias?.ranges,
      });
    }

    return results;
  }

  renderSuggestion(item: WikiSuggestion, el: HTMLElement): void {
    el.addClass("ps-wikilink-suggestion");

    if (item.kind === "file") {
      const titleRow = el.createDiv({ cls: "ps-wl-title-row" });
      const titleEl = titleRow.createSpan({ cls: "ps-wl-title" });
      renderHighlightedText(titleEl, item.basename, item.basenameRanges);

      if (item.alias) {
        const aliasBadge = titleRow.createSpan({ cls: "ps-wl-alias" });
        aliasBadge.appendText("别名: ");
        const inner = aliasBadge.createSpan();
        renderHighlightedText(inner, item.alias, item.aliasRanges);
      }

      if (item.folder) {
        const pathEl = el.createDiv({ cls: "ps-wl-path" });
        renderHighlightedText(pathEl, item.folder, item.folderRanges);
      }
      return;
    }

    if (item.kind === "heading") {
      const titleRow = el.createDiv({ cls: "ps-wl-title-row" });
      titleRow.createSpan({ cls: "ps-wl-heading-level", text: `H${item.level}` });
      const titleEl = titleRow.createSpan({ cls: "ps-wl-title" });
      renderHighlightedText(titleEl, item.heading, item.ranges);
      el.createDiv({
        cls: "ps-wl-path",
        text: item.isCurrentFile ? "当前笔记标题" : item.file.path,
      });
      return;
    }

    // alias
    const titleRow = el.createDiv({ cls: "ps-wl-title-row" });
    titleRow.createSpan({ cls: "ps-wl-heading-level", text: "别名" });
    const titleEl = titleRow.createSpan({ cls: "ps-wl-title" });
    renderHighlightedText(titleEl, item.alias, item.ranges);
    el.createDiv({ cls: "ps-wl-path", text: item.file.path });
  }

  selectSuggestion(item: WikiSuggestion, _evt: MouseEvent | KeyboardEvent): void {
    if (!this.context) return;

    const { editor, start, end, file: sourceFile } = this.context;
    const lineText = editor.getLine(end.line);
    const hasAutoClose = lineText.slice(end.ch, end.ch + 2) === "]]";

    // 替换区间涵盖 [[ 直到已有 ]]（或光标处）
    const replaceStart: EditorPosition = { line: start.line, ch: Math.max(0, start.ch - 2) };
    const replaceEnd: EditorPosition = {
      line: end.line,
      ch: hasAutoClose ? end.ch + 2 : end.ch,
    };

    const sourcePath = sourceFile?.path ?? "";
    let replacement = "";

    if (item.kind === "file") {
      replacement = this.app.fileManager.generateMarkdownLink(
        item.file,
        sourcePath,
        undefined,
        item.alias
      );
    } else if (item.kind === "heading") {
      if (item.isCurrentFile) {
        replacement = `[[#${item.heading}]]`;
      } else {
        replacement = this.app.fileManager.generateMarkdownLink(
          item.file,
          sourcePath,
          `#${item.heading}`
        );
      }
    } else {
      replacement = `[[${item.targetText}|${item.alias}]]`;
    }

    editor.replaceRange(replacement, replaceStart, replaceEnd);
    const nextCursor: EditorPosition = {
      line: replaceStart.line,
      ch: replaceStart.ch + replacement.length,
    };
    editor.setCursor(nextCursor);
    this.close();
  }

  private resolveTargetFile(linkpath: string, sourceFile: TFile | null): TFile | null {
    if (!linkpath) return null;
    const resolved = this.app.metadataCache.getFirstLinkpathDest(linkpath, sourceFile?.path ?? "");
    if (resolved) return resolved;

    const direct = this.app.vault.getAbstractFileByPath(
      linkpath.endsWith(".md") ? linkpath : `${linkpath}.md`
    );
    return direct instanceof TFile ? direct : null;
  }
}

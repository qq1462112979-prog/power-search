import { ItemView, setIcon, ViewStateResult, WorkspaceLeaf } from "obsidian";
import { parseSearchQuery } from "../engine/queryParser";
import { UnifiedSearchIndex } from "../engine/searchIndex";
import { SearchMatchDetail } from "../engine/types";
import type PowerSearchPlugin from "../main";
import { VisualFilterBar } from "./FilterBar";
import { renderHighlightedText } from "./highlight";
import { openVaultFile, resolveOpenModeFromEvent } from "./openHelper";

export const GLOBAL_SEARCH_VIEW_TYPE = "power-search-view";

interface GlobalSearchViewState {
  query?: string;
}

const DEFAULT_SNIPPETS_PER_FILE = 3;

/**
 * 独立宽屏「全局搜索」标签页视图（ItemView）：
 * - 极简扁平、类 Obsidian 原生宽屏单栏排布（max-width: 820px 居中）
 * - 搜索输入框永久固定在顶部第一行，绝不随筛选条件或结果数量变化而跳动
 * - 按文件分组展示多处正文命中上下文片段（带行号），支持折叠/展开
 * - 默认当前标签页跳转（支持浏览器/Obsidian 后退键无损回到原搜索状态），
 *   Ctrl+点击 / 鼠标中键 / Ctrl+Enter 新标签页打开，Alt+点击 / Alt+Enter 右侧分屏
 */
export class GlobalSearchView extends ItemView {
  // 声明为标准可导航视图：确保原地跳转时复用当前标签页，并在标签页头部启用原生前进/后退历史栈
  navigation = true;

  private plugin: PowerSearchPlugin;
  private index: UnifiedSearchIndex;

  private inputEl!: HTMLInputElement;
  private clearBtnEl!: HTMLElement;
  private countBadgeEl!: HTMLElement;
  private filterBar!: VisualFilterBar;
  private bodyEl!: HTMLElement;
  private resultsWrapEl!: HTMLElement;

  private currentQuery = "";
  private results: SearchMatchDetail[] = [];
  private selectedIndex = 0;
  /** 记录用户手动展开/折叠覆盖状态（每次新查询重置），key 为文件路径 */
  private manualExpandOverrides = new Map<string, boolean>();
  private expandedAllSnippets = new Set<string>();
  private searchTimer: number | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: PowerSearchPlugin, index: UnifiedSearchIndex) {
    super(leaf);
    this.plugin = plugin;
    this.index = index;
  }

  getViewType(): string {
    return GLOBAL_SEARCH_VIEW_TYPE;
  }

  getDisplayText(): string {
    const q = this.currentQuery.trim();
    return q ? `搜索：${q.length > 18 ? `${q.slice(0, 18)}…` : q}` : "全局搜索";
  }

  getIcon(): string {
    return "search";
  }

  getState(): Record<string, unknown> {
    return { query: this.currentQuery };
  }

  async setState(state: GlobalSearchViewState, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    if (typeof state?.query === "string") {
      this.currentQuery = state.query;
      if (this.inputEl) {
        this.inputEl.value = state.query;
        this.updateClearButton();
        this.filterBar?.syncFromQuery(state.query);
        this.executeSearch();
      }
    }
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("ps-search-page");

    // 1. 顶部固定锚定区域（输入框永远在第一行，不随下方内容增减而跳动）
    const headerOuter = contentEl.createDiv({ cls: "ps-page-header" });
    const headerInner = headerOuter.createDiv({ cls: "ps-page-container" });

    const inputRow = headerInner.createDiv({ cls: "ps-page-input-row" });
    const searchIcon = inputRow.createSpan({ cls: "ps-page-input-icon" });
    setIcon(searchIcon, "search");

    this.inputEl = inputRow.createEl("input", {
      cls: "ps-page-input",
      attr: {
        type: "text",
        spellcheck: "false",
        placeholder: "搜索全库正文、标题、属性 [key:val]、tag:#标签、path:目录（支持拼音/多词乱序）…",
      },
    });
    this.inputEl.value = this.currentQuery;

    this.countBadgeEl = inputRow.createSpan({ cls: "ps-page-count" });

    this.clearBtnEl = inputRow.createSpan({
      cls: "ps-input-clear-icon clickable-icon is-hidden",
      attr: { role: "button", tabindex: "-1", "aria-label": "清空搜索" },
    });
    setIcon(this.clearBtnEl, "x");
    this.clearBtnEl.addEventListener("mousedown", (evt) => {
      evt.preventDefault();
      this.setQuery("", true);
    });

    // 极简扁平可视化筛选条（紧贴输入框下方，下拉面板浮动定位绝不抖动）
    this.filterBar = new VisualFilterBar(headerInner, {
      getQuery: () => this.inputEl.value,
      setQuery: (nextQuery, focusInput = true) => this.setQuery(nextQuery, focusInput),
      getCatalog: () => this.index.getFacetCatalog(),
      getSortMode: () => this.plugin.settings.globalSearchSortMode,
      onChangeSortMode: (mode) => {
        this.plugin.settings.globalSearchSortMode = mode;
        void this.plugin.saveSettingsQuiet();
        this.executeSearch();
      },
      getHistory: () => this.plugin.settings.searchHistory,
      onSelectHistory: (q) => {
        this.setQuery(q, true);
        void this.plugin.recordSearchHistory(q);
      },
      onRemoveHistory: (q) => {
        void this.plugin.removeSearchHistoryItem(q).then(() => {
          if (!this.currentQuery.trim()) this.renderEmptyWelcome();
        });
      },
      onClearHistory: () => {
        void this.plugin.clearSearchHistory().then(() => {
          if (!this.currentQuery.trim()) this.renderEmptyWelcome();
        });
      },
    });

    // 2. 独立滚动结果区
    this.bodyEl = contentEl.createDiv({ cls: "ps-page-body" });
    this.resultsWrapEl = this.bodyEl.createDiv({ cls: "ps-page-container ps-page-results" });

    // 3. 事件监听
    this.inputEl.addEventListener("input", () => {
      this.currentQuery = this.inputEl.value;
      this.updateClearButton();
      this.filterBar.syncFromQuery(this.currentQuery);
      this.scheduleSearch();
    });
    this.inputEl.addEventListener("keydown", (evt) => this.handleInputKeydown(evt));

    this.updateClearButton();
    this.filterBar.syncFromQuery(this.currentQuery);
    this.executeSearch();

    // 聚焦搜索框（若从新标签页展开则带平滑入场动效）
    contentEl.addClass("ps-page-enter");
    requestAnimationFrame(() => {
      this.focusSearchInput(Boolean(this.currentQuery));
    });
  }

  async onClose(): Promise<void> {
    if (this.searchTimer !== null) {
      window.clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.filterBar?.destroy();
    this.contentEl.empty();
  }

  /**
   * 外部调用：设置查询并聚焦输入框（例如 Ctrl+Shift+F 带入选中词）
   */
  setQuery(nextQuery: string, focusInput = true): void {
    this.currentQuery = nextQuery;
    if (this.inputEl) {
      this.inputEl.value = nextQuery;
      this.updateClearButton();
      this.filterBar?.syncFromQuery(nextQuery);
      this.executeSearch();
      if (focusInput) {
        this.inputEl.focus();
        this.inputEl.setSelectionRange(nextQuery.length, nextQuery.length);
      }
    }
    this.updateTabTitle();
  }

  focusSearchInput(selectAll = false): void {
    if (!this.inputEl) return;
    this.inputEl.focus();
    if (selectAll && this.inputEl.value) {
      this.inputEl.select();
    }
  }

  private updateClearButton(): void {
    this.clearBtnEl.toggleClass("is-hidden", this.inputEl.value.length === 0);
  }

  private updateTabTitle(): void {
    // 通知 Obsidian 更新标签页标题（在支持时调用内部 updateHeader）
    const leafWithHeader = this.leaf as unknown as { updateHeader?: () => void };
    leafWithHeader.updateHeader?.();
  }

  private scheduleSearch(): void {
    if (this.searchTimer !== null) {
      window.clearTimeout(this.searchTimer);
    }
    this.searchTimer = window.setTimeout(() => {
      this.searchTimer = null;
      this.executeSearch();
      this.updateTabTitle();
    }, 50);
  }

  private executeSearch(): void {
    const raw = this.currentQuery.trim();
    const parsed = parseSearchQuery(raw);
    const hasCriteria =
      parsed.terms.length > 0 || parsed.excludedTerms.length > 0 || parsed.chips.length > 0;

    if (!hasCriteria) {
      this.results = [];
      this.selectedIndex = 0;
      this.countBadgeEl.setText("");
      this.renderEmptyWelcome();
      return;
    }

    this.results = this.index.search(raw, {
      mode: "global",
      enablePinyin: this.plugin.settings.enablePinyinFuzzy,
      includeContent: true,
      limit: this.plugin.settings.maxResults,
      sortMode: this.plugin.settings.globalSearchSortMode,
      frecencyMap: this.plugin.settings.recentOpens,
    });
    this.selectedIndex = 0;
    this.manualExpandOverrides.clear();
    this.expandedAllSnippets.clear();

    const totalHits = this.results.reduce(
      (sum, item) => sum + Math.max(1, item.totalContentMatches),
      0
    );
    this.countBadgeEl.setText(
      this.results.length > 0
        ? `${this.results.length} 篇 · ${totalHits} 处`
        : "0 篇"
    );

    this.renderResults();
  }

  private handleInputKeydown(evt: KeyboardEvent): void {
    if (evt.key === "ArrowDown") {
      if (this.results.length > 0) {
        evt.preventDefault();
        this.selectedIndex = (this.selectedIndex + 1) % this.results.length;
        this.syncSelectionHighlight();
      }
      return;
    }

    if (evt.key === "ArrowUp") {
      if (this.results.length > 0) {
        evt.preventDefault();
        this.selectedIndex =
          (this.selectedIndex - 1 + this.results.length) % this.results.length;
        this.syncSelectionHighlight();
      }
      return;
    }

    if (evt.key === "Enter") {
      if (this.currentQuery.trim()) {
        void this.plugin.recordSearchHistory(this.currentQuery);
      }
      const target = this.results[this.selectedIndex];
      if (!target) return;
      evt.preventDefault();
      const openMode = resolveOpenModeFromEvent(evt, this.plugin.settings.globalSearchOpenMode);
      void openVaultFile(this.app, target.doc.path, openMode, target.matchedLine, this.leaf);
      return;
    }

    if (evt.key === "Escape") {
      if (this.filterBar.isPopoverOpen) {
        evt.preventDefault();
        this.filterBar.closePopover();
      } else if (this.currentQuery) {
        evt.preventDefault();
        this.setQuery("", true);
      }
    }
  }

  private renderEmptyWelcome(): void {
    this.resultsWrapEl.empty();

    const history = this.plugin.settings.searchHistory;
    if (history.length > 0) {
      const section = this.resultsWrapEl.createDiv({ cls: "ps-history-section" });
      const head = section.createDiv({ cls: "ps-history-head" });
      head.createSpan({ cls: "ps-history-title", text: "最近搜索" });

      const clearEl = head.createSpan({
        cls: "ps-chip-clear-all",
        text: "清空",
        attr: { role: "button", tabindex: "0" },
      });
      clearEl.addEventListener("click", (evt) => {
        evt.preventDefault();
        void this.plugin.clearSearchHistory().then(() => this.renderEmptyWelcome());
      });

      const listEl = section.createDiv({ cls: "ps-history-list" });
      for (const query of history) {
        const row = listEl.createDiv({
          cls: "ps-history-row",
          attr: { role: "button", tabindex: "0" },
        });
        const iconSpan = row.createSpan({ cls: "ps-history-row-icon" });
        setIcon(iconSpan, "history");
        row.createSpan({ cls: "ps-history-row-text", text: query });

        row.addEventListener("click", () => {
          this.setQuery(query, true);
          void this.plugin.recordSearchHistory(query);
        });

        const delBtn = row.createSpan({
          cls: "ps-history-del-icon",
          attr: { role: "button", tabindex: "-1", "aria-label": `删除历史 ${query}` },
        });
        setIcon(delBtn, "x");
        delBtn.addEventListener("click", (evt) => {
          evt.preventDefault();
          evt.stopPropagation();
          void this.plugin.removeSearchHistoryItem(query).then(() => this.renderEmptyWelcome());
        });
      }
    }

    const empty = this.resultsWrapEl.createDiv({
      cls: `ps-page-empty${history.length > 0 ? " is-compact" : ""}`,
    });
    empty.createDiv({
      cls: "ps-page-empty-title",
      text: this.index.isReady
        ? `在 ${this.index.documentCount} 篇笔记中检索`
        : "正在建立全库索引…",
    });

    const tips = empty.createDiv({ cls: "ps-page-empty-tips" });
    const examples = [
      "支持中文拼音与首字母，空格分隔多词乱序匹配",
      "语法：[属性:值]  tag:#标签  path:目录  ext:后缀  file:文件名  -排除词",
      "点击 / Enter 当前页跳转  ·  Ctrl+点击 / Ctrl+Enter 新标签页  ·  Alt+点击 右侧分屏",
    ];
    for (const text of examples) {
      tips.createDiv({ cls: "ps-page-tip-line", text });
    }
  }

  private renderResults(): void {
    this.resultsWrapEl.empty();

    if (this.results.length === 0) {
      const empty = this.resultsWrapEl.createDiv({ cls: "ps-page-empty" });
      empty.createDiv({
        cls: "ps-page-empty-title",
        text: "未找到匹配结果",
      });
      empty.createDiv({
        cls: "ps-page-tip-line",
        text: "可尝试减少筛选条件，或使用空格分词、中文拼音首字母检索。",
      });
      return;
    }

    this.results.forEach((item, idx) => {
      const groupEl = this.resultsWrapEl.createDiv({
        cls: `ps-file-group${idx === this.selectedIndex ? " is-selected" : ""}`,
      });

      const hasSnippets = item.snippets.length > 0;
      // 智能默认折叠规则：
      // - 命中在标题（文件名 / 别名）上 → 默认折叠（标题已直接给出命中线索，避免结果页被刷屏）
      // - 未命中标题、仅命中正文内容 → 默认展开并高亮正文上下文
      const isTitleMatched =
        item.matchedFields.has("basename") || item.matchedFields.has("alias");
      const defaultExpanded = !isTitleMatched && hasSnippets;
      const isExpanded = this.manualExpandOverrides.get(item.doc.path) ?? defaultExpanded;
      const isCollapsed = !isExpanded;

      // 1. 文件头行（极简单行：折叠箭头 + 文件名 + 别名 + 浅灰路径 + 命中数）
      const headerRow = groupEl.createDiv({ cls: "ps-file-header" });

      headerRow.addEventListener("mousemove", () => {
        if (this.selectedIndex !== idx) {
          this.selectedIndex = idx;
          this.syncSelectionHighlight(false);
        }
      });

      if (hasSnippets) {
        const chevron = headerRow.createSpan({
          cls: "ps-file-chevron",
          attr: { role: "button", tabindex: "-1", "aria-label": isCollapsed ? "展开片段" : "折叠片段" },
        });
        setIcon(chevron, isCollapsed ? "chevron-right" : "chevron-down");
        chevron.addEventListener("click", (evt) => {
          evt.preventDefault();
          evt.stopPropagation();
          this.manualExpandOverrides.set(item.doc.path, isCollapsed);
          this.renderResults();
        });
      } else {
        headerRow.createSpan({ cls: "ps-file-chevron-spacer" });
      }

      // 左侧聚焦区：标题 + 可选别名 + 非 md 后缀标 + 命中数量
      const titleMain = headerRow.createDiv({ cls: "ps-file-title-main" });
      const titleSpan = titleMain.createSpan({ cls: "ps-file-title" });
      renderHighlightedText(titleSpan, item.doc.basename, item.basenameRanges);

      if (item.matchedAlias) {
        const aliasSpan = titleMain.createSpan({ cls: "ps-file-alias" });
        aliasSpan.appendText("· ");
        renderHighlightedText(aliasSpan, item.matchedAlias.text, item.matchedAlias.ranges);
      }

      if (item.doc.extension !== "md") {
        titleMain.createSpan({
          cls: "ps-file-ext-badge",
          text: `.${item.doc.extension}`,
        });
      }

      if (item.totalContentMatches > 0) {
        titleMain.createSpan({
          cls: "ps-file-match-count",
          text: String(item.totalContentMatches),
        });
      }

      // 右侧弱视觉区：右对齐的浅灰目录路径 + 悬停轻显新标签页按钮
      const headerRight = headerRow.createDiv({ cls: "ps-file-header-right" });

      if (item.doc.folder) {
        const folderSpan = headerRight.createSpan({
          cls: "ps-file-folder",
          attr: { title: item.doc.folder },
        });
        renderHighlightedText(folderSpan, item.doc.folder, item.folderRanges);
      }

      // 悬停轻显的新标签页快捷按钮（闲置透明不喧宾夺主）
      const newTabIcon = headerRight.createSpan({
        cls: "ps-hover-action clickable-icon",
        attr: { role: "button", tabindex: "-1", "aria-label": "在新标签页打开（Ctrl+点击）" },
      });
      setIcon(newTabIcon, "external-link");
      newTabIcon.addEventListener("click", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        if (this.currentQuery.trim()) void this.plugin.recordSearchHistory(this.currentQuery);
        void openVaultFile(this.app, item.doc.path, "new-tab", item.matchedLine, this.leaf);
      });

      headerRow.addEventListener("click", (evt) => {
        evt.preventDefault();
        if (this.currentQuery.trim()) void this.plugin.recordSearchHistory(this.currentQuery);
        const openMode = resolveOpenModeFromEvent(evt, this.plugin.settings.globalSearchOpenMode);
        void openVaultFile(this.app, item.doc.path, openMode, item.matchedLine, this.leaf);
      });

      headerRow.addEventListener("auxclick", (evt) => {
        if (evt.button !== 1) return;
        evt.preventDefault();
        if (this.currentQuery.trim()) void this.plugin.recordSearchHistory(this.currentQuery);
        const openMode = resolveOpenModeFromEvent(evt, this.plugin.settings.globalSearchOpenMode);
        void openVaultFile(this.app, item.doc.path, openMode, item.matchedLine, this.leaf);
      });

      // 2. 命中标题轻量提示（无正文片段时展示）
      if (!hasSnippets && item.matchedHeading) {
        const headingRow = groupEl.createDiv({ cls: "ps-file-submeta" });
        headingRow.appendText("# ");
        renderHighlightedText(
          headingRow,
          item.matchedHeading.text,
          item.matchedHeading.ranges
        );
      }

      // 3. 多处正文上下文命中片段（按行展示，点击直达对应行）
      if (hasSnippets && !isCollapsed) {
        const snippetsWrap = groupEl.createDiv({ cls: "ps-file-snippets" });
        const showAll = this.expandedAllSnippets.has(item.doc.path);
        const visibleSnippets = showAll
          ? item.snippets
          : item.snippets.slice(0, DEFAULT_SNIPPETS_PER_FILE);

        for (const snip of visibleSnippets) {
          const snipRow = snippetsWrap.createDiv({ cls: "ps-snippet-row" });
          snipRow.createSpan({
            cls: "ps-snippet-line",
            text: String(snip.line + 1),
          });
          const textEl = snipRow.createSpan({ cls: "ps-snippet-text" });
          renderHighlightedText(textEl, snip.snippet, snip.ranges);

          snipRow.addEventListener("click", (evt) => {
            evt.preventDefault();
            if (this.currentQuery.trim()) void this.plugin.recordSearchHistory(this.currentQuery);
            const openMode = resolveOpenModeFromEvent(
              evt,
              this.plugin.settings.globalSearchOpenMode
            );
            void openVaultFile(this.app, item.doc.path, openMode, snip.line, this.leaf);
          });

          snipRow.addEventListener("auxclick", (evt) => {
            if (evt.button !== 1) return;
            evt.preventDefault();
            if (this.currentQuery.trim()) void this.plugin.recordSearchHistory(this.currentQuery);
            const openMode = resolveOpenModeFromEvent(
              evt,
              this.plugin.settings.globalSearchOpenMode
            );
            void openVaultFile(this.app, item.doc.path, openMode, snip.line, this.leaf);
          });
        }

        const hiddenCount = item.snippets.length - visibleSnippets.length;
        if (hiddenCount > 0) {
          const moreEl = snippetsWrap.createDiv({
            cls: "ps-snippet-more",
            text: `展开其余 ${hiddenCount} 处匹配`,
            attr: { role: "button", tabindex: "0" },
          });
          moreEl.addEventListener("click", (evt) => {
            evt.preventDefault();
            this.expandedAllSnippets.add(item.doc.path);
            this.renderResults();
          });
        }
      }
    });
  }

  private syncSelectionHighlight(scrollIntoView = true): void {
    const nodes = this.resultsWrapEl.querySelectorAll(".ps-file-group");
    nodes.forEach((el, idx) => {
      const selected = idx === this.selectedIndex;
      el.classList.toggle("is-selected", selected);
      if (selected && scrollIntoView) {
        el.scrollIntoView({ block: "nearest" });
      }
    });
  }
}

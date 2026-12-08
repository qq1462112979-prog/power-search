import { ItemView, setIcon, ViewStateResult, WorkspaceLeaf } from "obsidian";
import { parseSearchQuery } from "../engine/queryParser";
import { UnifiedSearchIndex } from "../engine/searchIndex";
import {
  FilterLogicMode,
  SavedQueryItem,
  SearchGroupMode,
  SearchMatchDetail,
} from "../engine/types";
import type PowerSearchPlugin from "../main";
import { ExportBaseModal } from "./ExportBaseModal";
import { VisualFilterBar } from "./FilterBar";
import { renderHighlightedText } from "./highlight";
import { openVaultFile, resolveOpenModeFromEvent } from "./openHelper";

export const GLOBAL_SEARCH_VIEW_TYPE = "power-search-view";

interface GlobalSearchViewState {
  query?: string;
  filterLogic?: FilterLogicMode;
  groupMode?: SearchGroupMode;
}

const DEFAULT_SNIPPETS_PER_FILE = 3;
const GROUP_COLLATOR = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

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
  private inputRowEl!: HTMLElement;
  private saveBtnEl!: HTMLElement;
  private savePopoverEl!: HTMLElement;
  private clearBtnEl!: HTMLElement;
  private countBadgeEl!: HTMLElement;
  private filterBar!: VisualFilterBar;
  private bodyEl!: HTMLElement;
  private resultsWrapEl!: HTMLElement;

  private currentQuery = "";
  private filterLogic: FilterLogicMode = "and";
  private groupMode: SearchGroupMode = "none";
  private isSavePopoverOpen = false;
  private saveOutsideClickHandler: ((evt: MouseEvent) => void) | null = null;
  private results: SearchMatchDetail[] = [];
  /** 按当前分组渲染顺序排好的可见结果（供键盘上下选择与回车精确对应） */
  private displayedResults: SearchMatchDetail[] = [];
  private selectedIndex = 0;
  /** 记录分组折叠状态（key 为分组名） */
  private collapsedGroups = new Set<string>();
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
    return {
      query: this.currentQuery,
      filterLogic: this.filterLogic,
      groupMode: this.groupMode,
    };
  }

  async setState(state: GlobalSearchViewState, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    if (state?.filterLogic === "or" || state?.filterLogic === "and") {
      this.filterLogic = state.filterLogic;
    }
    if (typeof state?.groupMode === "string") {
      this.groupMode = state.groupMode as SearchGroupMode;
    }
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
    this.inputRowEl = inputRow;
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

    this.saveBtnEl = inputRow.createSpan({
      cls: "ps-input-save-icon clickable-icon is-hidden",
      attr: { role: "button", tabindex: "-1", "aria-label": "收藏当前查询" },
    });
    setIcon(this.saveBtnEl, "star");
    this.saveBtnEl.addEventListener("mousedown", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      this.toggleSavePopover();
    });

    this.clearBtnEl = inputRow.createSpan({
      cls: "ps-input-clear-icon clickable-icon is-hidden",
      attr: { role: "button", tabindex: "-1", "aria-label": "清空搜索" },
    });
    setIcon(this.clearBtnEl, "x");
    this.clearBtnEl.addEventListener("mousedown", (evt) => {
      evt.preventDefault();
      this.closeSavePopover();
      this.setQuery("", true);
    });

    // 原位轻量收藏命名气泡（absolute 定位，绝不撑动搜索栏或页面布局）
    this.savePopoverEl = inputRow.createDiv({ cls: "ps-save-popover is-hidden" });
    this.saveOutsideClickHandler = (evt: MouseEvent) => {
      if (!this.isSavePopoverOpen) return;
      const target = evt.target as Node | null;
      if (!target) return;
      if (this.savePopoverEl.contains(target) || this.saveBtnEl.contains(target)) return;
      this.closeSavePopover();
    };
    document.addEventListener("mousedown", this.saveOutsideClickHandler);

    // 极简扁平可视化筛选条（紧贴输入框下方，下拉面板浮动定位绝不抖动）
    this.filterBar = new VisualFilterBar(headerInner, {
      getQuery: () => this.inputEl.value,
      setQuery: (nextQuery, focusInput = true) => this.setQuery(nextQuery, focusInput),
      getCatalog: (ctx) =>
        this.index.getDynamicFacetCatalog({
          rawQuery: this.inputEl.value,
          filterLogic: this.filterLogic,
          enablePinyin: this.plugin.settings.enablePinyinFuzzy,
          activeKind: ctx?.activeKind,
          activePropertyKey: ctx?.activePropertyKey,
        }),
      getFilterLogic: () => this.filterLogic,
      onChangeFilterLogic: (mode) => {
        this.filterLogic = mode;
        this.updateSaveButtonState();
        this.executeSearch();
      },
      getGroupMode: () => this.groupMode,
      onChangeGroupMode: (mode) => {
        this.groupMode = mode;
        this.collapsedGroups.clear();
        this.selectedIndex = 0;
        this.renderResults();
      },
      onExportBase: () => this.openExportBaseModal(),
      getSortMode: () => this.plugin.settings.globalSearchSortMode,
      onChangeSortMode: (mode) => {
        this.plugin.settings.globalSearchSortMode = mode;
        void this.plugin.saveSettingsQuiet();
        this.executeSearch();
      },
      getSavedQueries: () => this.plugin.settings.savedQueries,
      onSelectSavedQuery: (item) => this.applySavedQuery(item),
      onRemoveSavedQuery: (id) => {
        void this.plugin.removeSavedQuery(id).then(() => {
          this.updateSaveButtonState();
          if (!this.currentQuery.trim()) this.renderEmptyWelcome();
        });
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
    if (this.saveOutsideClickHandler) {
      document.removeEventListener("mousedown", this.saveOutsideClickHandler);
      this.saveOutsideClickHandler = null;
    }
    this.filterBar?.destroy();
    this.contentEl.empty();
  }

  /**
   * 一键复现已收藏查询（还原查询语法、多芯片逻辑模式、排序方式与分组方式）
   */
  applySavedQuery(item: SavedQueryItem): void {
    this.closeSavePopover();
    this.filterLogic = item.filterLogic ?? "and";
    this.groupMode = item.groupMode ?? "none";
    this.collapsedGroups.clear();
    this.filterBar?.refreshGroupLabel();
    if (item.sortMode && item.sortMode !== this.plugin.settings.globalSearchSortMode) {
      this.plugin.settings.globalSearchSortMode = item.sortMode;
      void this.plugin.saveSettingsQuiet();
      this.filterBar?.refreshSortLabel();
    }
    this.setQuery(item.query, true);
    void this.plugin.recordSearchHistory(item.query);
  }

  private openExportBaseModal(): void {
    const rawQuery = this.inputEl.value.trim();
    if (!rawQuery) return;
    const saved = this.plugin.findSavedQuery(rawQuery, this.filterLogic);
    new ExportBaseModal(this.app, this.plugin, {
      rawQuery,
      filterLogic: this.filterLogic,
      sortMode: this.plugin.settings.globalSearchSortMode,
      groupMode: this.groupMode,
      viewName: saved?.name || undefined,
    }).open();
  }

  private updateClearButton(): void {
    const isEmpty = this.inputEl.value.length === 0;
    this.clearBtnEl.toggleClass("is-hidden", isEmpty);
    this.updateSaveButtonState();
  }

  private updateSaveButtonState(): void {
    if (!this.saveBtnEl) return;
    const trimmed = this.inputEl?.value.trim() ?? "";
    if (!trimmed) {
      this.saveBtnEl.addClass("is-hidden");
      this.saveBtnEl.removeClass("is-saved");
      this.closeSavePopover();
      return;
    }
    this.saveBtnEl.removeClass("is-hidden");
    const existing = this.plugin.findSavedQuery(trimmed, this.filterLogic);
    this.saveBtnEl.toggleClass("is-saved", Boolean(existing));
    this.saveBtnEl.setAttribute(
      "aria-label",
      existing ? `已收藏（${existing.name || existing.query}），点击编辑或取消` : "收藏当前查询"
    );
  }

  private closeSavePopover(): void {
    this.isSavePopoverOpen = false;
    if (this.savePopoverEl) {
      this.savePopoverEl.empty();
      this.savePopoverEl.addClass("is-hidden");
    }
  }

  private toggleSavePopover(): void {
    if (this.isSavePopoverOpen) {
      this.closeSavePopover();
      return;
    }
    const query = this.inputEl.value.trim();
    if (!query) return;

    this.filterBar?.closePopover();
    this.isSavePopoverOpen = true;
    this.savePopoverEl.empty();
    this.savePopoverEl.removeClass("is-hidden");

    const existing = this.plugin.findSavedQuery(query, this.filterLogic);

    this.savePopoverEl.createDiv({
      cls: "ps-save-popover-title",
      text: existing ? "编辑收藏查询" : "收藏当前查询",
    });

    const nameInput = this.savePopoverEl.createEl("input", {
      cls: "ps-popover-input ps-save-name-input",
      attr: {
        type: "text",
        placeholder: "起个易记的名称（留空则直接展示查询语法）",
        spellcheck: "false",
      },
    });
    nameInput.value = existing?.name ?? "";

    const preview = this.savePopoverEl.createDiv({ cls: "ps-save-preview" });
    preview.createSpan({ cls: "ps-save-preview-query", text: query });
    if (this.filterLogic === "or") {
      preview.createSpan({ cls: "ps-saved-logic-tag", text: "或" });
    }

    const footer = this.savePopoverEl.createDiv({ cls: "ps-save-popover-footer" });
    if (existing) {
      const removeBtn = footer.createSpan({
        cls: "ps-save-remove-btn",
        text: "取消收藏",
        attr: { role: "button", tabindex: "0" },
      });
      removeBtn.addEventListener("click", (evt) => {
        evt.preventDefault();
        void this.plugin.removeSavedQuery(existing.id).then(() => {
          this.closeSavePopover();
          this.updateSaveButtonState();
          if (!this.currentQuery.trim()) this.renderEmptyWelcome();
        });
      });
    } else {
      footer.createSpan({ cls: "ps-save-hint", text: "回车立即保存" });
    }

    const submitBtn = footer.createSpan({
      cls: "ps-popover-confirm",
      text: existing ? "更新" : "收藏",
      attr: { role: "button", tabindex: "0" },
    });

    const doSave = () => {
      void this.plugin
        .saveOrUpdateSavedQuery({
          name: nameInput.value,
          query,
          filterLogic: this.filterLogic,
          sortMode: this.plugin.settings.globalSearchSortMode,
          groupMode: this.groupMode,
        })
        .then(() => {
          this.closeSavePopover();
          this.updateSaveButtonState();
        });
    };

    submitBtn.addEventListener("click", (evt) => {
      evt.preventDefault();
      doSave();
    });

    nameInput.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        doSave();
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        this.closeSavePopover();
        this.inputEl.focus();
      }
    });

    requestAnimationFrame(() => {
      nameInput.focus();
      nameInput.select();
    });
  }

  /**
   * 外部调用：设置查询并聚焦输入框（例如 Ctrl+Shift+F 带入选中词）
   */
  setQuery(nextQuery: string, focusInput = true): void {
    this.currentQuery = nextQuery;
    if (!nextQuery.trim()) {
      this.filterLogic = "and";
    }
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
      this.displayedResults = [];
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
      filterLogic: this.filterLogic,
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
      if (this.displayedResults.length > 0) {
        evt.preventDefault();
        this.selectedIndex = (this.selectedIndex + 1) % this.displayedResults.length;
        this.syncSelectionHighlight();
      }
      return;
    }

    if (evt.key === "ArrowUp") {
      if (this.displayedResults.length > 0) {
        evt.preventDefault();
        this.selectedIndex =
          (this.selectedIndex - 1 + this.displayedResults.length) % this.displayedResults.length;
        this.syncSelectionHighlight();
      }
      return;
    }

    if (evt.key === "Enter") {
      if (this.currentQuery.trim()) {
        void this.plugin.recordSearchHistory(this.currentQuery);
      }
      const target = this.displayedResults[this.selectedIndex];
      if (!target) return;
      evt.preventDefault();
      const openMode = resolveOpenModeFromEvent(evt, this.plugin.settings.globalSearchOpenMode);
      void openVaultFile(this.app, target.doc.path, openMode, target.matchedLine, this.leaf);
      return;
    }

    if (evt.key === "Escape") {
      if (this.isSavePopoverOpen) {
        evt.preventDefault();
        this.closeSavePopover();
      } else if (this.filterBar.isPopoverOpen) {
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

    // 1. 置顶展示「已收藏查询」（轻量 Saved Views）
    const savedQueries = this.plugin.settings.savedQueries;
    if (savedQueries.length > 0) {
      const savedSection = this.resultsWrapEl.createDiv({ cls: "ps-saved-section" });
      const head = savedSection.createDiv({ cls: "ps-history-head" });
      const titleWrap = head.createSpan({ cls: "ps-saved-head-title" });
      const starHeadIcon = titleWrap.createSpan({ cls: "ps-saved-head-icon" });
      setIcon(starHeadIcon, "star");
      titleWrap.createSpan({ cls: "ps-history-title", text: `已收藏查询 (${savedQueries.length})` });

      const listEl = savedSection.createDiv({ cls: "ps-history-list" });
      for (const item of savedQueries) {
        const row = listEl.createDiv({
          cls: "ps-history-row ps-saved-row",
          attr: { role: "button", tabindex: "0" },
        });
        const iconSpan = row.createSpan({ cls: "ps-history-row-icon is-saved" });
        setIcon(iconSpan, "star");

        const contentWrap = row.createDiv({ cls: "ps-saved-row-main" });
        if (item.name) {
          contentWrap.createSpan({ cls: "ps-saved-row-name", text: item.name });
          contentWrap.createSpan({ cls: "ps-saved-row-query", text: item.query });
        } else {
          contentWrap.createSpan({ cls: "ps-history-row-text", text: item.query });
        }
        if (item.filterLogic === "or") {
          contentWrap.createSpan({ cls: "ps-saved-logic-tag", text: "或" });
        }

        row.addEventListener("click", () => {
          if (row.hasClass("is-renaming")) return;
          this.applySavedQuery(item);
        });

        const actionsWrap = row.createDiv({ cls: "ps-saved-row-actions" });

        // 原地行内重命名按钮
        const renameBtn = actionsWrap.createSpan({
          cls: "ps-history-del-icon",
          attr: { role: "button", tabindex: "-1", "aria-label": "重命名收藏查询" },
        });
        setIcon(renameBtn, "pencil");
        renameBtn.addEventListener("click", (evt) => {
          evt.preventDefault();
          evt.stopPropagation();
          this.beginInlineRenameSavedQuery(row, contentWrap, item);
        });

        const delBtn = actionsWrap.createSpan({
          cls: "ps-history-del-icon",
          attr: { role: "button", tabindex: "-1", "aria-label": `取消收藏 ${item.name || item.query}` },
        });
        setIcon(delBtn, "x");
        delBtn.addEventListener("click", (evt) => {
          evt.preventDefault();
          evt.stopPropagation();
          void this.plugin.removeSavedQuery(item.id).then(() => {
            this.updateSaveButtonState();
            this.renderEmptyWelcome();
          });
        });
      }
    }

    // 2. 「最近搜索」历史区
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

    const hasListAbove = savedQueries.length > 0 || history.length > 0;
    const empty = this.resultsWrapEl.createDiv({
      cls: `ps-page-empty${hasListAbove ? " is-compact" : ""}`,
    });
    empty.createDiv({
      cls: "ps-page-empty-title",
      text: this.index.isReady
        ? `在 ${this.index.documentCount} 篇笔记中检索`
        : "正在建立全库索引…",
    });

    const tips = empty.createDiv({ cls: "ps-page-empty-tips" });
    const examples = [
      "支持中文拼音与首字母，空格分隔多词乱序匹配；点击搜索框右侧星标可收藏常用组合",
      "语法：[属性:值1|值2]  -[空属性]  tag:#标签  ext:md,pdf  mtime:7d  link:笔记  path:目录",
      "点击 / Enter 当前页跳转  ·  Ctrl+点击 / Ctrl+Enter 新标签页  ·  Alt+点击 右侧分屏",
    ];
    for (const text of examples) {
      tips.createDiv({ cls: "ps-page-tip-line", text });
    }
  }

  private beginInlineRenameSavedQuery(
    row: HTMLElement,
    contentWrap: HTMLElement,
    item: SavedQueryItem
  ): void {
    if (row.hasClass("is-renaming")) return;
    row.addClass("is-renaming");
    contentWrap.empty();

    const input = contentWrap.createEl("input", {
      cls: "ps-popover-input ps-saved-inline-input",
      attr: {
        type: "text",
        placeholder: "输入名称（留空则显示原始查询语法）",
        spellcheck: "false",
      },
    });
    input.value = item.name;

    let finished = false;
    const commit = (save: boolean) => {
      if (finished) return;
      finished = true;
      row.removeClass("is-renaming");
      if (save) {
        void this.plugin.renameSavedQuery(item.id, input.value).then(() => {
          this.renderEmptyWelcome();
        });
      } else {
        this.renderEmptyWelcome();
      }
    };

    input.addEventListener("click", (evt) => evt.stopPropagation());
    input.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        commit(true);
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        commit(false);
      }
    });
    input.addEventListener("blur", () => commit(true));

    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }

  private resolveGroupKey(item: SearchMatchDetail): { key: string; isFallback: boolean } {
    if (this.groupMode === "folder") {
      return item.doc.folder
        ? { key: item.doc.folder, isFallback: false }
        : { key: "根目录", isFallback: true };
    }
    if (this.groupMode === "ext") {
      return item.doc.extension
        ? { key: `.${item.doc.extension}`, isFallback: false }
        : { key: "无后缀", isFallback: true };
    }
    if (this.groupMode.startsWith("property:")) {
      const targetKeyLower = this.groupMode.slice("property:".length).toLowerCase();
      for (const [k, vals] of Object.entries(item.doc.properties)) {
        if (k.toLowerCase() === targetKeyLower && vals.length > 0) {
          return { key: vals[0], isFallback: false };
        }
      }
      return { key: "（未设置）", isFallback: true };
    }
    return { key: "", isFallback: false };
  }

  private renderResults(): void {
    this.resultsWrapEl.empty();
    this.displayedResults = [];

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

    if (this.groupMode === "none") {
      this.displayedResults = [...this.results];
      if (this.selectedIndex >= this.displayedResults.length) {
        this.selectedIndex = 0;
      }
      this.displayedResults.forEach((item, idx) => {
        this.renderFileResultCard(this.resultsWrapEl, item, idx);
      });
      return;
    }

    // 轻量分组渲染：按自然中文序排列分组，兜底组（根目录 / 未设置）排在末尾，组内保持原排序
    const groupMap = new Map<
      string,
      { key: string; isFallback: boolean; items: SearchMatchDetail[] }
    >();
    for (const item of this.results) {
      const { key, isFallback } = this.resolveGroupKey(item);
      const bucket = groupMap.get(key) ?? { key, isFallback, items: [] };
      bucket.items.push(item);
      groupMap.set(key, bucket);
    }

    const sortedGroups = Array.from(groupMap.values()).sort((a, b) => {
      if (a.isFallback !== b.isFallback) return a.isFallback ? 1 : -1;
      return GROUP_COLLATOR.compare(a.key, b.key);
    });

    // 先算出所有展开组内的可见项顺序，保证 selectedIndex 有效
    for (const bucket of sortedGroups) {
      if (!this.collapsedGroups.has(bucket.key)) {
        this.displayedResults.push(...bucket.items);
      }
    }
    if (this.selectedIndex >= this.displayedResults.length) {
      this.selectedIndex = 0;
    }

    let flatIdx = 0;
    const groupIconName =
      this.groupMode === "folder"
        ? "folder"
        : this.groupMode === "ext"
        ? "file-type"
        : "sliders-horizontal";

    for (const bucket of sortedGroups) {
      const isCollapsed = this.collapsedGroups.has(bucket.key);
      const sectionEl = this.resultsWrapEl.createDiv({ cls: "ps-result-group-section" });
      const headEl = sectionEl.createDiv({
        cls: `ps-result-group-header${isCollapsed ? " is-collapsed" : ""}`,
        attr: { role: "button", tabindex: "0" },
      });

      const chevSpan = headEl.createSpan({ cls: "ps-result-group-chevron" });
      setIcon(chevSpan, isCollapsed ? "chevron-right" : "chevron-down");

      const iconSpan = headEl.createSpan({ cls: "ps-result-group-icon" });
      setIcon(iconSpan, groupIconName);

      headEl.createSpan({
        cls: `ps-result-group-title${bucket.isFallback ? " is-muted" : ""}`,
        text: bucket.key,
      });
      headEl.createSpan({
        cls: "ps-result-group-count",
        text: String(bucket.items.length),
      });

      headEl.addEventListener("click", (evt) => {
        evt.preventDefault();
        if (this.collapsedGroups.has(bucket.key)) {
          this.collapsedGroups.delete(bucket.key);
        } else {
          this.collapsedGroups.add(bucket.key);
        }
        this.renderResults();
      });

      if (!isCollapsed) {
        const bodyEl = sectionEl.createDiv({ cls: "ps-result-group-items" });
        for (const item of bucket.items) {
          this.renderFileResultCard(bodyEl, item, flatIdx);
          flatIdx++;
        }
      }
    }
  }

  private renderFileResultCard(
    parentEl: HTMLElement,
    item: SearchMatchDetail,
    idx: number
  ): void {
      const groupEl = parentEl.createDiv({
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

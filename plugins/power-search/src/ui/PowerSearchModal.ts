import { App, Modal, Notice, setIcon, TFile } from "obsidian";
import { UnifiedSearchIndex } from "../engine/searchIndex";
import { OpenTargetMode, SearchMatchDetail, SearchMode } from "../engine/types";
import type PowerSearchPlugin from "../main";
import { VisualFilterBar } from "./FilterBar";
import { renderHighlightedText } from "./highlight";

/**
 * 居中悬浮弹窗式统一搜索 & 快速切换窗口：
 * - 支持在「全局搜索（含正文）」与「快速切换（标题/别名/路径）」之间一键 / Tab 切换
 * - 顶部集成可视化筛选工具栏，与输入框内原生语法（[prop:val]、tag:、path:、file:、content:）双向同步
 * - 支持中文拼音/首字母 + 多词乱序模糊检索
 * - 支持自定义默认新开标签页打开，并在结果行右侧提供显式新标签页/分屏打开按钮
 */
export class PowerSearchModal extends Modal {
  private plugin: PowerSearchPlugin;
  private index: UnifiedSearchIndex;
  private mode: SearchMode;
  private initialQuery: string;

  private inputEl!: HTMLInputElement;
  private resultsEl!: HTMLElement;
  private footerEl!: HTMLElement;
  private filterBar!: VisualFilterBar;
  private modeButtons = new Map<SearchMode, HTMLButtonElement>();

  private results: SearchMatchDetail[] = [];
  private selectedIndex = 0;
  private searchTimer: number | null = null;

  constructor(
    app: App,
    plugin: PowerSearchPlugin,
    index: UnifiedSearchIndex,
    initialMode: SearchMode = "global",
    initialQuery = ""
  ) {
    super(app);
    this.plugin = plugin;
    this.index = index;
    this.mode = initialMode;
    this.initialQuery = initialQuery;
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    contentEl.empty();
    modalEl.addClass("ps-modal-shell");
    contentEl.addClass("ps-modal-content");

    // 1. 顶部模式切换栏 + 搜索框
    const topBar = contentEl.createDiv({ cls: "ps-top-bar" });
    const modeSwitch = topBar.createDiv({ cls: "ps-mode-switch" });

    this.createModeButton(modeSwitch, "global", "search", "全局搜索");
    this.createModeButton(modeSwitch, "switcher", "zap", "快速切换");

    const openModeHint = topBar.createDiv({ cls: "ps-open-mode-pill" });
    this.renderOpenModePill(openModeHint);

    const inputWrap = contentEl.createDiv({ cls: "ps-input-wrap" });
    const searchIcon = inputWrap.createSpan({ cls: "ps-input-icon" });
    setIcon(searchIcon, "search");

    this.inputEl = inputWrap.createEl("input", {
      cls: "ps-search-input",
      attr: {
        type: "text",
        spellcheck: "false",
        placeholder: this.getPlaceholder(),
      },
    });
    this.inputEl.value = this.initialQuery;

    const clearInputBtn = inputWrap.createEl("button", {
      cls: "ps-input-clear clickable-icon",
      attr: { type: "button", "aria-label": "清空搜索词" },
    });
    setIcon(clearInputBtn, "x");
    clearInputBtn.addEventListener("click", () => {
      this.inputEl.value = "";
      this.onQueryChanged();
      this.inputEl.focus();
    });

    // 2. 可视化筛选栏（与输入框语法双向同步）
    this.filterBar = new VisualFilterBar(contentEl, {
      getQuery: () => this.inputEl.value,
      setQuery: (nextQuery, focusInput = true) => {
        this.inputEl.value = nextQuery;
        this.onQueryChanged();
        if (focusInput) {
          this.inputEl.focus();
          this.inputEl.setSelectionRange(nextQuery.length, nextQuery.length);
        }
      },
      getCatalog: () => this.index.getFacetCatalog(),
    });

    // 3. 结果列表容器
    this.resultsEl = contentEl.createDiv({ cls: "ps-results" });

    // 4. 底部状态栏与快捷键提示
    this.footerEl = contentEl.createDiv({ cls: "ps-footer" });

    // 5. 事件绑定
    this.inputEl.addEventListener("input", () => this.scheduleSearch());
    this.inputEl.addEventListener("keydown", (evt) => this.handleInputKeydown(evt));

    this.updateModeButtons();
    this.filterBar.syncFromQuery(this.inputEl.value);
    this.executeSearch();

    requestAnimationFrame(() => {
      this.inputEl.focus();
      if (this.initialQuery) {
        this.inputEl.select();
      }
    });
  }

  onClose(): void {
    if (this.searchTimer !== null) {
      window.clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.contentEl.empty();
  }

  private createModeButton(
    parent: HTMLElement,
    mode: SearchMode,
    iconName: string,
    label: string
  ): void {
    const btn = parent.createEl("button", {
      cls: "ps-mode-btn",
      attr: { type: "button" },
    });
    const icon = btn.createSpan({ cls: "ps-btn-icon" });
    setIcon(icon, iconName);
    btn.createSpan({ text: label });

    btn.addEventListener("click", () => {
      this.setMode(mode);
      this.inputEl.focus();
    });

    this.modeButtons.set(mode, btn);
  }

  private setMode(nextMode: SearchMode): void {
    if (this.mode === nextMode) return;
    this.mode = nextMode;
    this.updateModeButtons();
    this.inputEl.placeholder = this.getPlaceholder();
    const pill = this.contentEl.querySelector(".ps-open-mode-pill") as HTMLElement | null;
    if (pill) this.renderOpenModePill(pill);
    this.executeSearch();
  }

  private updateModeButtons(): void {
    for (const [mode, btn] of this.modeButtons.entries()) {
      btn.toggleClass("is-active", mode === this.mode);
    }
  }

  private getDefaultOpenTarget(): OpenTargetMode {
    return this.mode === "switcher"
      ? this.plugin.settings.switcherOpenMode
      : this.plugin.settings.globalSearchOpenMode;
  }

  private renderOpenModePill(el: HTMLElement): void {
    el.empty();
    const target = this.getDefaultOpenTarget();
    const label =
      target === "new-tab"
        ? "回车默认：新标签页打开"
        : target === "split-right"
        ? "回车默认：右侧分屏打开"
        : "回车默认：当前标签页打开";
    el.setText(label);
    el.setAttribute("title", "点击可在「新标签页 / 当前页」之间临时切换默认回车行为");
    el.onclick = async () => {
      const next: OpenTargetMode = target === "new-tab" ? "current" : "new-tab";
      if (this.mode === "switcher") {
        this.plugin.settings.switcherOpenMode = next;
      } else {
        this.plugin.settings.globalSearchOpenMode = next;
      }
      await this.plugin.saveSettings();
      this.renderOpenModePill(el);
      this.renderFooter();
    };
  }

  private getPlaceholder(): string {
    return this.mode === "global"
      ? "输入关键词（支持拼音/多词乱序）或原生语法如 [status:done] tag:#插件 path:工作 ..."
      : "快速切换笔记（支持拼音首字母、多词乱序、别名、路径）...";
  }

  private scheduleSearch(): void {
    this.filterBar.syncFromQuery(this.inputEl.value);
    if (this.searchTimer !== null) {
      window.clearTimeout(this.searchTimer);
    }
    this.searchTimer = window.setTimeout(() => {
      this.searchTimer = null;
      this.executeSearch();
    }, 35);
  }

  private onQueryChanged(): void {
    this.filterBar.syncFromQuery(this.inputEl.value);
    this.executeSearch();
  }

  private executeSearch(): void {
    const query = this.inputEl.value;
    this.results = this.index.search(query, {
      mode: this.mode,
      enablePinyin: this.plugin.settings.enablePinyinFuzzy,
      includeContent: this.mode === "global",
      limit: this.plugin.settings.maxResults,
    });
    this.selectedIndex = 0;
    this.renderResults();
    this.renderFooter();
  }

  private handleInputKeydown(evt: KeyboardEvent): void {
    if (evt.isComposing) return;

    if (evt.key === "ArrowDown") {
      evt.preventDefault();
      if (this.results.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % this.results.length;
        this.syncSelectionHighlight();
      }
      return;
    }

    if (evt.key === "ArrowUp") {
      evt.preventDefault();
      if (this.results.length > 0) {
        this.selectedIndex = (this.selectedIndex - 1 + this.results.length) % this.results.length;
        this.syncSelectionHighlight();
      }
      return;
    }

    if (evt.key === "Tab" && !evt.ctrlKey && !evt.metaKey && !evt.altKey) {
      evt.preventDefault();
      this.setMode(this.mode === "global" ? "switcher" : "global");
      return;
    }

    if (evt.key === "Enter") {
      evt.preventDefault();
      const active = this.results[this.selectedIndex];
      if (!active) return;

      const defaultTarget = this.getDefaultOpenTarget();
      let target: OpenTargetMode = defaultTarget;

      if ((evt.ctrlKey || evt.metaKey) && evt.shiftKey) {
        target = "split-right";
      } else if (evt.altKey) {
        target = "split-right";
      } else if (evt.ctrlKey || evt.metaKey) {
        // Ctrl/Cmd+Enter 走与默认相反的模式（默认新标签页 -> 当前页；默认当前页 -> 新标签页）
        target = defaultTarget === "new-tab" ? "current" : "new-tab";
      }

      void this.openResult(active, target);
    }
  }

  private renderResults(): void {
    this.resultsEl.empty();

    if (!this.index.isReady && this.index.documentCount === 0) {
      this.resultsEl.createDiv({
        cls: "ps-empty-state",
        text: "正在初始化统一索引，请稍候...",
      });
      return;
    }

    if (this.results.length === 0) {
      this.resultsEl.createDiv({
        cls: "ps-empty-state",
        text: "未找到匹配笔记。可尝试减少筛选条件或使用拼音首字母/空格分词检索。",
      });
      return;
    }

    this.results.forEach((item, idx) => {
      const row = this.resultsEl.createDiv({
        cls: `ps-result-item${idx === this.selectedIndex ? " is-selected" : ""}`,
        attr: { "data-index": String(idx) },
      });

      row.addEventListener("mouseenter", () => {
        if (this.selectedIndex !== idx) {
          this.selectedIndex = idx;
          this.syncSelectionHighlight(false);
        }
      });

      row.addEventListener("click", (evt) => {
        const targetMode: OpenTargetMode =
          evt.ctrlKey || evt.metaKey
            ? "new-tab"
            : evt.altKey
            ? "split-right"
            : this.getDefaultOpenTarget();
        void this.openResult(item, targetMode);
      });

      const mainCol = row.createDiv({ cls: "ps-result-main" });

      // 标题行：文件名 + 别名/扩展名徽章
      const titleLine = mainCol.createDiv({ cls: "ps-result-title-line" });
      const titleSpan = titleLine.createSpan({ cls: "ps-result-title" });
      renderHighlightedText(titleSpan, item.doc.basename, item.basenameRanges);

      if (item.doc.extension && item.doc.extension !== "md") {
        titleLine.createSpan({ cls: "ps-ext-badge", text: item.doc.extension.toUpperCase() });
      }

      if (item.matchedAlias) {
        const aliasBadge = titleLine.createSpan({ cls: "ps-meta-badge ps-alias-badge" });
        aliasBadge.appendText("别名: ");
        const aliasInner = aliasBadge.createSpan();
        renderHighlightedText(aliasInner, item.matchedAlias.text, item.matchedAlias.ranges);
      }

      if (item.matchedHeading) {
        const headingBadge = titleLine.createSpan({ cls: "ps-meta-badge ps-heading-badge" });
        headingBadge.appendText("# ");
        const headingInner = headingBadge.createSpan();
        renderHighlightedText(headingInner, item.matchedHeading.text, item.matchedHeading.ranges);
      }

      // 元信息行：所在目录 + 前几个标签
      const metaLine = mainCol.createDiv({ cls: "ps-result-meta" });
      const pathSpan = metaLine.createSpan({ cls: "ps-result-path" });
      if (item.doc.folder) {
        renderHighlightedText(pathSpan, item.doc.folder, item.folderRanges);
      } else {
        pathSpan.setText("根目录");
      }

      if (item.doc.tags.length > 0) {
        const tagsWrap = metaLine.createSpan({ cls: "ps-result-tags" });
        for (const tag of item.doc.tags.slice(0, 3)) {
          tagsWrap.createSpan({ cls: "ps-inline-tag", text: `#${tag}` });
        }
      }

      // 全局模式下展示正文命中片段
      if (item.snippet) {
        const snippetEl = mainCol.createDiv({ cls: "ps-result-snippet" });
        renderHighlightedText(snippetEl, item.snippet, item.snippetRanges);
      }

      // 右侧显式打开方式操作按钮（新标签页 / 右侧分屏）
      const actionsCol = row.createDiv({ cls: "ps-result-actions" });

      const newTabBtn = actionsCol.createEl("button", {
        cls: "ps-row-action-btn clickable-icon",
        attr: { type: "button", "aria-label": "在新标签页中打开" },
      });
      setIcon(newTabBtn, "file-plus-2");
      newTabBtn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        void this.openResult(item, "new-tab");
      });

      const splitBtn = actionsCol.createEl("button", {
        cls: "ps-row-action-btn clickable-icon",
        attr: { type: "button", "aria-label": "在右侧分屏打开" },
      });
      setIcon(splitBtn, "columns-2");
      splitBtn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        void this.openResult(item, "split-right");
      });
    });
  }

  private syncSelectionHighlight(scrollIntoView = true): void {
    const items = this.resultsEl.querySelectorAll(".ps-result-item");
    items.forEach((el, idx) => {
      const isSelected = idx === this.selectedIndex;
      el.classList.toggle("is-selected", isSelected);
      if (isSelected && scrollIntoView) {
        el.scrollIntoView({ block: "nearest" });
      }
    });
  }

  private renderFooter(): void {
    this.footerEl.empty();

    const stats = this.footerEl.createSpan({
      cls: "ps-footer-stats",
      text: `显示 ${this.results.length} 条结果（已索引 ${this.index.documentCount} 篇）`,
    });
    stats.setAttribute("aria-live", "polite");

    const hints = this.footerEl.createDiv({ cls: "ps-footer-hints" });
    const defaultTarget = this.getDefaultOpenTarget();
    const enterDesc = defaultTarget === "new-tab" ? "新标签页打开" : "当前页打开";
    const ctrlEnterDesc = defaultTarget === "new-tab" ? "当前页打开" : "新标签页打开";

    this.appendHint(hints, "↑↓", "选择");
    this.appendHint(hints, "Enter", enterDesc);
    this.appendHint(hints, "Ctrl+Enter", ctrlEnterDesc);
    this.appendHint(hints, "Alt+Enter", "右侧分屏");
    this.appendHint(hints, "Tab", "切换模式");
  }

  private appendHint(parent: HTMLElement, key: string, desc: string): void {
    const item = parent.createSpan({ cls: "ps-hint-item" });
    item.createEl("kbd", { text: key });
    item.appendText(` ${desc}`);
  }

  private async openResult(item: SearchMatchDetail, openMode: OpenTargetMode): Promise<void> {
    const abstractFile = this.app.vault.getAbstractFileByPath(item.doc.path);
    if (!(abstractFile instanceof TFile)) {
      new Notice(`无法打开文件：${item.doc.path}`);
      return;
    }

    this.close();

    const leaf =
      openMode === "new-tab"
        ? this.app.workspace.getLeaf("tab")
        : openMode === "split-right"
        ? this.app.workspace.getLeaf("split", "vertical")
        : this.app.workspace.getLeaf(false);

    await leaf.openFile(abstractFile, {
      active: true,
      eState:
        typeof item.matchedLine === "number"
          ? { line: item.matchedLine }
          : undefined,
    });
  }
}

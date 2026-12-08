import { App, Modal, setIcon } from "obsidian";
import { UnifiedSearchIndex } from "../engine/searchIndex";
import { OpenTargetMode, SearchMatchDetail } from "../engine/types";
import type PowerSearchPlugin from "../main";
import { renderHighlightedText } from "./highlight";
import { createAndOpenNote, openVaultFile, resolveOpenModeFromEvent } from "./openHelper";

type SwitcherEntry =
  | { kind: "file"; match: SearchMatchDetail }
  | { kind: "create"; title: string };

/**
 * 极简扁平「快速切换」弹窗（对齐 Obsidian 原生 .prompt 美学）：
 * - 固定在视口顶部偏移位置（align-items: flex-start），输入框永远不跳动
 * - 仅检索文件名 / 别名 / 路径（支持中文全拼、首字母与多词乱序）
 * - 支持直接回车创建不存在的新笔记
 * - 默认当前页跳转，Ctrl+点击 / 鼠标中键 / Ctrl+Enter 新标签页打开，Alt+点击/Enter 右侧分屏
 */
export class QuickSwitcherModal extends Modal {
  private plugin: PowerSearchPlugin;
  private index: UnifiedSearchIndex;
  private initialQuery: string;

  private inputEl!: HTMLInputElement;
  private clearBtnEl!: HTMLElement;
  private resultsEl!: HTMLElement;
  private footerEl!: HTMLElement;

  private entries: SwitcherEntry[] = [];
  private selectedIndex = 0;
  private searchTimer: number | null = null;

  constructor(
    app: App,
    plugin: PowerSearchPlugin,
    index: UnifiedSearchIndex,
    initialQuery = ""
  ) {
    super(app);
    this.plugin = plugin;
    this.index = index;
    this.initialQuery = initialQuery;
  }

  onOpen(): void {
    const { contentEl, modalEl, containerEl } = this;
    contentEl.empty();

    // 关键：将外层 modal-container 顶部对齐，避免列表高度变化导致输入框上下跳动
    containerEl.addClass("ps-switcher-container");
    modalEl.addClass("ps-switcher-modal");
    contentEl.addClass("ps-switcher-content");

    // 1. 顶部纯输入区（无多余顶栏、无花哨按钮）
    const inputRow = contentEl.createDiv({ cls: "ps-switcher-input-row" });
    this.inputEl = inputRow.createEl("input", {
      cls: "ps-switcher-input",
      attr: {
        type: "text",
        spellcheck: "false",
        placeholder: "输入笔记名、别名或拼音首字母以跳转或新建…",
      },
    });
    this.inputEl.value = this.initialQuery;

    this.clearBtnEl = inputRow.createSpan({
      cls: "ps-input-clear-icon clickable-icon is-hidden",
      attr: { role: "button", tabindex: "-1", "aria-label": "清空输入" },
    });
    setIcon(this.clearBtnEl, "x");
    this.clearBtnEl.addEventListener("mousedown", (evt) => {
      evt.preventDefault();
      this.inputEl.value = "";
      this.updateClearButton();
      this.executeSearch();
      this.inputEl.focus();
    });

    // 2. 极简结果列表
    this.resultsEl = contentEl.createDiv({ cls: "ps-switcher-results" });

    // 3. 极简单行快捷键提示
    this.footerEl = contentEl.createDiv({ cls: "ps-switcher-footer" });
    this.renderFooter();

    // 4. 事件绑定
    this.inputEl.addEventListener("input", () => {
      this.updateClearButton();
      this.scheduleSearch();
    });
    this.inputEl.addEventListener("keydown", (evt) => this.handleKeydown(evt));

    this.updateClearButton();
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
    this.containerEl.removeClass("ps-switcher-container");
    this.contentEl.empty();
  }

  private updateClearButton(): void {
    this.clearBtnEl.toggleClass("is-hidden", this.inputEl.value.length === 0);
  }

  private scheduleSearch(): void {
    if (this.searchTimer !== null) {
      window.clearTimeout(this.searchTimer);
    }
    this.searchTimer = window.setTimeout(() => {
      this.searchTimer = null;
      this.executeSearch();
    }, 30);
  }

  private executeSearch(): void {
    const query = this.inputEl.value.trim();
    const matches = this.index.search(query, {
      mode: "switcher",
      enablePinyin: this.plugin.settings.enablePinyinFuzzy,
      includeContent: false,
      limit: Math.min(this.plugin.settings.maxResults, 40),
      frecencyMap: this.plugin.settings.recentOpens,
    });

    const nextEntries: SwitcherEntry[] = matches.map((match) => ({
      kind: "file",
      match,
    }));

    // 与原生快速切换一致：如果用户输入了有效名称且没有完全同名笔记，末尾提供「新建笔记」项
    if (query && !/[\\:*?"<>|]/.test(query)) {
      const lowerQuery = query.toLowerCase();
      const hasExact = matches.some((m) => m.doc.basename.toLowerCase() === lowerQuery);
      if (!hasExact) {
        nextEntries.push({ kind: "create", title: query });
      }
    }

    this.entries = nextEntries;
    this.selectedIndex = 0;
    this.renderResults();
  }

  private handleKeydown(evt: KeyboardEvent): void {
    if (evt.key === "ArrowDown") {
      evt.preventDefault();
      if (this.entries.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % this.entries.length;
        this.syncSelection();
      }
      return;
    }

    if (evt.key === "ArrowUp") {
      evt.preventDefault();
      if (this.entries.length > 0) {
        this.selectedIndex = (this.selectedIndex - 1 + this.entries.length) % this.entries.length;
        this.syncSelection();
      }
      return;
    }

    if (evt.key === "Enter") {
      evt.preventDefault();
      const target = this.entries[this.selectedIndex];
      if (!target) return;
      const openMode = resolveOpenModeFromEvent(evt, this.plugin.settings.switcherOpenMode);
      void this.activateEntry(target, openMode);
      return;
    }

    if (evt.key === "Escape") {
      evt.preventDefault();
      this.close();
    }
  }

  private renderResults(): void {
    this.resultsEl.empty();

    if (this.entries.length === 0) {
      this.resultsEl.createDiv({
        cls: "ps-switcher-empty",
        text: this.index.isReady ? "未找到匹配的笔记" : "正在索引笔记库…",
      });
      return;
    }

    this.entries.forEach((entry, idx) => {
      const row = this.resultsEl.createDiv({
        cls: `ps-switcher-item${idx === this.selectedIndex ? " is-selected" : ""}`,
      });

      row.addEventListener("mousemove", () => {
        if (this.selectedIndex !== idx) {
          this.selectedIndex = idx;
          this.syncSelection(false);
        }
      });

      row.addEventListener("click", (evt) => {
        evt.preventDefault();
        const openMode = resolveOpenModeFromEvent(evt, this.plugin.settings.switcherOpenMode);
        void this.activateEntry(entry, openMode);
      });

      // 支持鼠标中键直接新标签页打开
      row.addEventListener("auxclick", (evt) => {
        if (evt.button !== 1) return;
        evt.preventDefault();
        const openMode = resolveOpenModeFromEvent(evt, this.plugin.settings.switcherOpenMode);
        void this.activateEntry(entry, openMode);
      });

      if (entry.kind === "create") {
        const main = row.createDiv({ cls: "ps-switcher-item-main" });
        const titleRow = main.createDiv({ cls: "ps-switcher-title-row" });
        const plusIcon = titleRow.createSpan({ cls: "ps-switcher-create-icon" });
        setIcon(plusIcon, "file-plus");
        titleRow.createSpan({
          cls: "ps-switcher-title",
          text: `创建新笔记 “${entry.title}”`,
        });
        row.createSpan({ cls: "ps-switcher-badge", text: "新建" });
        return;
      }

      const { match } = entry;
      const main = row.createDiv({ cls: "ps-switcher-item-main" });

      const titleRow = main.createDiv({ cls: "ps-switcher-title-row" });
      const titleEl = titleRow.createSpan({ cls: "ps-switcher-title" });
      renderHighlightedText(titleEl, match.doc.basename, match.basenameRanges);

      if (match.matchedAlias) {
        const aliasEl = titleRow.createSpan({ cls: "ps-switcher-alias" });
        aliasEl.appendText("· ");
        renderHighlightedText(aliasEl, match.matchedAlias.text, match.matchedAlias.ranges);
      }

      if (match.doc.folder) {
        const pathEl = main.createDiv({ cls: "ps-switcher-path" });
        renderHighlightedText(pathEl, match.doc.folder, match.folderRanges);
      }

      if (match.doc.extension !== "md") {
        row.createSpan({ cls: "ps-switcher-badge", text: match.doc.extension.toUpperCase() });
      }
    });
  }

  private syncSelection(scrollIntoView = true): void {
    const nodes = this.resultsEl.querySelectorAll(".ps-switcher-item");
    nodes.forEach((el, idx) => {
      const selected = idx === this.selectedIndex;
      el.classList.toggle("is-selected", selected);
      if (selected && scrollIntoView) {
        el.scrollIntoView({ block: "nearest" });
      }
    });
  }

  private renderFooter(): void {
    this.footerEl.empty();
    const defaultMode = this.plugin.settings.switcherOpenMode;
    const primaryLabel = defaultMode === "new-tab" ? "新标签页打开" : "当前页打开";
    const ctrlLabel = defaultMode === "new-tab" ? "当前页打开" : "新标签页打开";

    const items: [string, string][] = [
      ["↑↓", "选择"],
      ["Enter / 点击", primaryLabel],
      ["Ctrl+Enter / Ctrl+点击", ctrlLabel],
      ["Alt+Enter", "右侧分屏"],
    ];

    for (const [key, desc] of items) {
      const pair = this.footerEl.createSpan({ cls: "ps-switcher-hint" });
      pair.createSpan({ cls: "ps-switcher-hint-key", text: key });
      pair.createSpan({ cls: "ps-switcher-hint-desc", text: desc });
    }
  }

  private async activateEntry(entry: SwitcherEntry, openMode: OpenTargetMode): Promise<void> {
    this.close();
    if (entry.kind === "create") {
      await createAndOpenNote(this.app, entry.title, openMode);
      return;
    }
    await openVaultFile(this.app, entry.match.doc.path, openMode);
  }
}

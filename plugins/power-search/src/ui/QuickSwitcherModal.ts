import { App, SuggestModal, setIcon } from "obsidian";
import { UnifiedSearchIndex } from "../engine/searchIndex";
import { OpenTargetMode, SearchMatchDetail } from "../engine/types";
import type PowerSearchPlugin from "../main";
import { renderHighlightedText } from "./highlight";
import { createAndOpenNote, openVaultFile, resolveOpenModeFromEvent } from "./openHelper";

type SwitcherEntry =
  | { kind: "file"; match: SearchMatchDetail }
  | { kind: "create"; title: string };

interface InternalChooser<T> {
  values?: T[] | null;
  selectedItem?: number;
}

/**
 * 统一模糊「快速切换」弹窗（直接继承 Obsidian 原生 SuggestModal）：
 * - 100% 复用原生 .prompt 容器、输入框字号与右侧单一 × 键交互逻辑，自动适配任意主题
 * - 仅检索文件名 / 别名 / 路径（支持中文全拼、首字母与多词空格乱序）
 * - 保留「主标题 + 同行别名 + 次行灰色目录路径」的清爽候选项布局，避免原生整行长路径折行
 * - 默认当前页跳转，Ctrl+Enter / Ctrl+点击 / 鼠标中键新标签页打开，Alt+Enter 右侧分屏，Shift+Enter 直接新建
 */
export class QuickSwitcherModal extends SuggestModal<SwitcherEntry> {
  private plugin: PowerSearchPlugin;
  private index: UnifiedSearchIndex;
  private initialQuery: string;
  private lastEntries: SwitcherEntry[] = [];
  private auxClickHandler: ((evt: MouseEvent) => void) | null = null;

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

    this.setPlaceholder("输入以切换或创建文件…");
    this.emptyStateText = this.index.isReady ? "未找到匹配的笔记" : "正在索引笔记库…";
    this.limit = Math.min(this.plugin.settings.maxResults, 40);

    const defaultMode = this.plugin.settings.switcherOpenMode;
    const ctrlPurpose = defaultMode === "new-tab" ? "在当前标签页中打开" : "在新标签页中打开";
    this.setInstructions([
      { command: "ctrl ↵", purpose: ctrlPurpose },
      { command: "alt ↵", purpose: "在右侧分屏中打开" },
      { command: "shift ↵", purpose: "创建" },
    ]);

    // Alt+Enter：右侧分屏打开当前选中项
    this.scope.register(["Alt"], "Enter", (evt) => {
      evt.preventDefault();
      const current = this.getSelectedEntry();
      if (!current) return false;
      void this.activateEntry(current, "split-right");
      return false;
    });

    // Shift+Enter：与原生快速切换一致，直接按当前输入名称创建新笔记
    this.scope.register(["Shift"], "Enter", (evt) => {
      evt.preventDefault();
      const rawTitle = this.inputEl.value.trim();
      if (!rawTitle || /[\\:*?"<>|]/.test(rawTitle)) return false;
      void this.activateEntry({ kind: "create", title: rawTitle }, this.plugin.settings.switcherOpenMode);
      return false;
    });
  }

  onOpen(): void {
    super.onOpen();
    this.modalEl.addClass("ps-switcher-prompt");

    // 支持鼠标中键点击候选项直接在新标签页打开
    this.auxClickHandler = (evt: MouseEvent) => {
      if (evt.button !== 1) return;
      const target = evt.target as HTMLElement | null;
      const itemEl = target?.closest<HTMLElement>(".suggestion-item");
      if (!itemEl) return;
      const items = Array.from(this.resultContainerEl.querySelectorAll<HTMLElement>(".suggestion-item"));
      const idx = items.indexOf(itemEl);
      const entry = idx >= 0 ? this.lastEntries[idx] : undefined;
      if (!entry) return;
      evt.preventDefault();
      void this.activateEntry(entry, "new-tab");
    };
    this.resultContainerEl.addEventListener("auxclick", this.auxClickHandler);

    if (this.initialQuery) {
      this.inputEl.value = this.initialQuery;
      this.inputEl.dispatchEvent(new Event("input"));
      requestAnimationFrame(() => {
        this.inputEl.select();
      });
    }
  }

  onClose(): void {
    if (this.auxClickHandler) {
      this.resultContainerEl.removeEventListener("auxclick", this.auxClickHandler);
      this.auxClickHandler = null;
    }
    this.modalEl.removeClass("ps-switcher-prompt");
    super.onClose();
  }

  getSuggestions(query: string): SwitcherEntry[] {
    const trimmed = query.trim();
    this.emptyStateText = this.index.isReady ? "未找到匹配的笔记" : "正在索引笔记库…";

    const matches = this.index.search(trimmed, {
      mode: "switcher",
      enablePinyin: this.plugin.settings.enablePinyinFuzzy,
      includeContent: false,
      limit: Math.min(this.plugin.settings.maxResults, 40),
      frecencyMap: this.plugin.settings.recentOpens,
    });

    const entries: SwitcherEntry[] = matches.map((match) => ({
      kind: "file",
      match,
    }));

    // 若用户输入了有效名称且库内没有完全同名笔记，末尾提供「新建笔记」候选项
    if (trimmed && !/[\\:*?"<>|]/.test(trimmed)) {
      const lowerQuery = trimmed.toLowerCase();
      const hasExact = matches.some((m) => m.doc.basename.toLowerCase() === lowerQuery);
      if (!hasExact) {
        entries.push({ kind: "create", title: trimmed });
      }
    }

    this.lastEntries = entries;
    return entries;
  }

  renderSuggestion(entry: SwitcherEntry, el: HTMLElement): void {
    el.addClass("ps-switcher-item");

    if (entry.kind === "create") {
      const main = el.createDiv({ cls: "ps-switcher-item-main" });
      const titleRow = main.createDiv({ cls: "ps-switcher-title-row" });
      const plusIcon = titleRow.createSpan({ cls: "ps-switcher-create-icon" });
      setIcon(plusIcon, "file-plus");
      titleRow.createSpan({
        cls: "ps-switcher-title",
        text: `创建新笔记 “${entry.title}”`,
      });
      el.createSpan({ cls: "ps-switcher-badge", text: "新建" });
      return;
    }

    const { match } = entry;
    const main = el.createDiv({ cls: "ps-switcher-item-main" });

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
      el.createSpan({ cls: "ps-switcher-badge", text: match.doc.extension.toUpperCase() });
    }
  }

  onChooseSuggestion(entry: SwitcherEntry, evt: MouseEvent | KeyboardEvent): void {
    const openMode = resolveOpenModeFromEvent(evt, this.plugin.settings.switcherOpenMode);
    void this.activateEntry(entry, openMode);
  }

  private getSelectedEntry(): SwitcherEntry | undefined {
    const chooser = (this as unknown as { chooser?: InternalChooser<SwitcherEntry> }).chooser;
    if (chooser && Array.isArray(chooser.values) && typeof chooser.selectedItem === "number") {
      return chooser.values[chooser.selectedItem];
    }
    return this.lastEntries[0];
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

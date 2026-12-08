import { setIcon } from "obsidian";
import {
  appendFilterToQuery,
  parseSearchQuery,
  removeChipFromQuery,
  toggleChipNegationInQuery,
} from "../engine/queryParser";
import { FacetCatalog, FilterChip, FilterKind, SearchSortMode } from "../engine/types";

export interface FilterBarCallbacks {
  getQuery: () => string;
  setQuery: (nextQuery: string, focusInput?: boolean) => void;
  getCatalog: () => FacetCatalog;
  getHistory?: () => string[];
  onSelectHistory?: (query: string) => void;
  onRemoveHistory?: (query: string) => void;
  onClearHistory?: () => void;
  getSortMode?: () => SearchSortMode;
  onChangeSortMode?: (mode: SearchSortMode) => void;
}

type PickerKind = FilterKind | "history" | "sort";

const KIND_LABELS: Record<FilterKind, string> = {
  path: "路径",
  tag: "标签",
  property: "属性",
  ext: "类型",
  file: "文件名",
  content: "正文",
};

const SORT_OPTIONS: { mode: SearchSortMode; label: string; shortLabel: string }[] = [
  { mode: "relevance", label: "智能相关性（默认）", shortLabel: "相关性" },
  { mode: "mtime-desc", label: "修改时间（新 → 旧）", shortLabel: "最新修改" },
  { mode: "mtime-asc", label: "修改时间（旧 → 新）", shortLabel: "最早修改" },
  { mode: "name-asc", label: "文件名（自然序 A → Z）", shortLabel: "名称 A-Z" },
  { mode: "name-desc", label: "文件名（自然序 Z → A）", shortLabel: "名称 Z-A" },
  { mode: "matches-desc", label: "正文命中次数（多 → 少）", shortLabel: "命中最多" },
];

/**
 * 极简扁平化可视化筛选栏：
 * - 全部使用无底色 span/div 交互控件（避免 Obsidian 主题强行注入厚重 button 灰框与阴影）
 * - 下拉筛选面板采用浮动定位，展开/收起绝不引起页面和输入框跳动
 * - 与搜索框中的原生语法（[key:val]、tag:、path:、file:、content:）双向同步
 */
export class VisualFilterBar {
  private rootEl: HTMLElement;
  private callbacks: FilterBarCallbacks;
  private popoverEl: HTMLElement;
  private chipsContainerEl: HTMLElement;
  private activePicker: PickerKind | null = null;
  private triggerMap = new Map<PickerKind, HTMLElement>();
  private sortLabelEl: HTMLElement | null = null;
  private outsideClickHandler: (evt: MouseEvent) => void;

  constructor(parentEl: HTMLElement, callbacks: FilterBarCallbacks) {
    this.callbacks = callbacks;
    this.rootEl = parentEl.createDiv({ cls: "ps-filter-bar" });

    // 1. 极简无框筛选触发条
    const actionsRow = this.rootEl.createDiv({ cls: "ps-filter-actions" });
    this.createTrigger(actionsRow, "folder", "路径", "path");
    this.createTrigger(actionsRow, "hash", "标签", "tag");
    this.createTrigger(actionsRow, "sliders-horizontal", "属性", "property");
    this.createTrigger(actionsRow, "file-type", "类型", "ext");
    this.createTrigger(actionsRow, "file-text", "文件名", "file");
    this.createTrigger(actionsRow, "align-left", "正文", "content");

    if (callbacks.getSortMode || callbacks.getHistory) {
      const rightGroup = actionsRow.createDiv({ cls: "ps-filter-right-group" });
      if (callbacks.getSortMode) {
        const trigger = this.createTrigger(
          rightGroup,
          "arrow-up-down",
          this.getCurrentSortShortLabel(),
          "sort"
        );
        this.sortLabelEl = trigger.querySelector(".ps-trigger-label");
      }
      if (callbacks.getHistory) {
        this.createTrigger(rightGroup, "history", "历史", "history");
      }
    }

    // 2. 浮动下拉筛选面板（absolute 定位，绝不撑动下方布局）
    this.popoverEl = this.rootEl.createDiv({ cls: "ps-filter-popover is-hidden" });

    // 3. 已激活筛选芯片行（轻质扁平徽章）
    this.chipsContainerEl = this.rootEl.createDiv({ cls: "ps-filter-chips is-empty" });

    // 点击外部自动收起下拉面板
    this.outsideClickHandler = (evt: MouseEvent) => {
      if (!this.activePicker) return;
      const target = evt.target as Node | null;
      if (target && !this.rootEl.contains(target)) {
        this.closePopover();
      }
    };
    document.addEventListener("mousedown", this.outsideClickHandler);
  }

  destroy(): void {
    document.removeEventListener("mousedown", this.outsideClickHandler);
  }

  get isPopoverOpen(): boolean {
    return this.activePicker !== null;
  }

  private createTrigger(
    parent: HTMLElement,
    iconName: string,
    label: string,
    kind: PickerKind,
    extraClass = ""
  ): HTMLElement {
    const trigger = parent.createSpan({
      cls: `ps-filter-trigger${extraClass ? ` ${extraClass}` : ""}`,
      attr: { role: "button", tabindex: "0" },
    });
    const iconSpan = trigger.createSpan({ cls: "ps-trigger-icon" });
    setIcon(iconSpan, iconName);
    trigger.createSpan({ cls: "ps-trigger-label", text: label });

    const toggle = (evt: Event) => {
      evt.preventDefault();
      evt.stopPropagation();
      if (this.activePicker === kind) {
        this.closePopover();
      } else {
        this.openPicker(kind);
      }
    };

    trigger.addEventListener("click", toggle);
    trigger.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" || evt.key === " ") {
        toggle(evt);
      }
    });

    this.triggerMap.set(kind, trigger);
    return trigger;
  }

  private getCurrentSortShortLabel(): string {
    const current = this.callbacks.getSortMode?.() ?? "relevance";
    return SORT_OPTIONS.find((opt) => opt.mode === current)?.shortLabel ?? "相关性";
  }

  refreshSortLabel(): void {
    if (this.sortLabelEl) {
      this.sortLabelEl.setText(this.getCurrentSortShortLabel());
    }
  }

  /**
   * 同步刷新已激活的筛选芯片视图
   */
  syncFromQuery(rawQuery: string): void {
    const parsed = parseSearchQuery(rawQuery);
    this.chipsContainerEl.empty();

    if (parsed.chips.length === 0) {
      this.chipsContainerEl.addClass("is-empty");
      return;
    }

    this.chipsContainerEl.removeClass("is-empty");

    for (const chip of parsed.chips) {
      this.renderChip(chip);
    }

    if (parsed.chips.length > 1) {
      const clearAll = this.chipsContainerEl.createSpan({
        cls: "ps-chip-clear-all",
        text: "清空筛选",
        attr: { role: "button", tabindex: "0" },
      });
      clearAll.addEventListener("click", (evt) => {
        evt.preventDefault();
        const remaining = parsed.terms
          .concat(parsed.excludedTerms.map((t) => `-${t}`))
          .join(" ");
        this.callbacks.setQuery(remaining, true);
      });
    }
  }

  private renderChip(chip: FilterChip): void {
    const chipEl = this.chipsContainerEl.createSpan({
      cls: `ps-chip${chip.negated ? " is-negated" : ""}`,
      attr: {
        title: `对应语法：${chip.raw}（点击切换包含/排除）`,
      },
    });

    const bodyEl = chipEl.createSpan({
      cls: "ps-chip-body",
      attr: { role: "button", tabindex: "0" },
    });

    if (chip.negated) {
      bodyEl.createSpan({ cls: "ps-chip-neg", text: "排除" });
    }

    bodyEl.createSpan({
      cls: "ps-chip-kind",
      text: KIND_LABELS[chip.kind],
    });

    const displayVal =
      chip.kind === "property"
        ? chip.value
          ? `${chip.key}: ${chip.value}`
          : `${chip.key}`
        : chip.kind === "tag"
        ? `#${chip.value}`
        : chip.kind === "ext"
        ? `.${chip.value}`
        : chip.value;

    bodyEl.createSpan({ cls: "ps-chip-val", text: displayVal });

    bodyEl.addEventListener("click", (evt) => {
      evt.preventDefault();
      const next = toggleChipNegationInQuery(this.callbacks.getQuery(), chip);
      this.callbacks.setQuery(next, true);
    });

    const removeEl = chipEl.createSpan({
      cls: "ps-chip-remove",
      attr: { role: "button", tabindex: "0", "aria-label": `移除筛选 ${chip.raw}` },
    });
    setIcon(removeEl, "x");
    removeEl.addEventListener("click", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      const next = removeChipFromQuery(this.callbacks.getQuery(), chip);
      this.callbacks.setQuery(next, true);
    });
  }

  closePopover(): void {
    this.activePicker = null;
    for (const el of this.triggerMap.values()) {
      el.removeClass("is-active");
    }
    this.popoverEl.empty();
    this.popoverEl.addClass("is-hidden");
  }

  private applyFilter(filter: {
    kind: FilterKind;
    key?: string;
    value: string;
    negated?: boolean;
  }): void {
    const next = appendFilterToQuery(this.callbacks.getQuery(), filter);
    this.closePopover();
    this.callbacks.setQuery(next, true);
  }

  private openPicker(kind: PickerKind): void {
    this.activePicker = kind;
    for (const [k, el] of this.triggerMap.entries()) {
      el.toggleClass("is-active", k === kind);
    }

    this.popoverEl.empty();
    this.popoverEl.removeClass("is-hidden");
    this.popoverEl.toggleClass("is-align-right", kind === "history" || kind === "sort");

    if (kind === "history") {
      this.renderHistoryPicker();
      return;
    }

    if (kind === "sort") {
      this.renderSortPicker();
      return;
    }

    const catalog = this.callbacks.getCatalog();

    if (kind === "path") {
      this.renderListPicker({
        placeholder: "过滤目录，回车或点击添加 path:…",
        items: catalog.folders.map((folder) => ({ label: folder, value: folder })),
        onSelect: (value, negated) => this.applyFilter({ kind: "path", value, negated }),
      });
      return;
    }

    if (kind === "tag") {
      this.renderListPicker({
        placeholder: "过滤标签，回车或点击添加 tag:#…",
        items: catalog.tags.map((item) => ({
          label: `#${item.tag}`,
          badge: String(item.count),
          value: item.tag,
        })),
        onSelect: (value, negated) => this.applyFilter({ kind: "tag", value, negated }),
      });
      return;
    }

    if (kind === "ext") {
      this.renderListPicker({
        placeholder: "过滤文件后缀（如 md / pdf / png），回车添加 ext:…",
        items: catalog.extensions.map((item) => ({
          label: `.${item.ext}`,
          badge: String(item.count),
          value: item.ext,
        })),
        onSelect: (value, negated) => this.applyFilter({ kind: "ext", value, negated }),
      });
      return;
    }

    if (kind === "property") {
      this.renderPropertyPicker(catalog);
      return;
    }

    this.renderQuickInputPicker(kind);
  }

  private renderListPicker(config: {
    placeholder: string;
    items: { label: string; value: string; badge?: string }[];
    onSelect: (value: string, negated: boolean) => void;
  }): void {
    let negated = false;
    const header = this.popoverEl.createDiv({ cls: "ps-popover-header" });
    const searchInput = header.createEl("input", {
      cls: "ps-popover-input",
      attr: { type: "text", placeholder: config.placeholder, spellcheck: "false" },
    });

    const negToggle = header.createSpan({
      cls: "ps-popover-toggle",
      text: "包含",
      attr: { role: "button", tabindex: "0" },
    });
    negToggle.addEventListener("click", () => {
      negated = !negated;
      negToggle.setText(negated ? "排除 (-)" : "包含");
      negToggle.toggleClass("is-negated", negated);
    });

    const listEl = this.popoverEl.createDiv({ cls: "ps-popover-list" });

    const renderOptions = (filterText: string) => {
      listEl.empty();
      const q = filterText.trim().toLowerCase();
      const matched = config.items
        .filter((item) => !q || item.label.toLowerCase().includes(q))
        .slice(0, 40);

      if (matched.length === 0) {
        if (q) {
          const customRow = listEl.createDiv({
            cls: "ps-popover-option",
            attr: { role: "button", tabindex: "0" },
          });
          customRow.createSpan({ text: `添加自定义条件：“${filterText.trim()}”` });
          customRow.addEventListener("click", () => config.onSelect(filterText.trim(), negated));
        } else {
          listEl.createDiv({ cls: "ps-popover-empty", text: "暂无可选项" });
        }
        return;
      }

      for (const item of matched) {
        const optionRow = listEl.createDiv({
          cls: "ps-popover-option",
          attr: { role: "button", tabindex: "0" },
        });
        optionRow.createSpan({ cls: "ps-popover-option-label", text: item.label });
        if (item.badge) {
          optionRow.createSpan({ cls: "ps-popover-option-badge", text: item.badge });
        }
        optionRow.addEventListener("click", () => config.onSelect(item.value, negated));
      }
    };

    searchInput.addEventListener("input", () => renderOptions(searchInput.value));
    searchInput.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" && searchInput.value.trim()) {
        evt.preventDefault();
        evt.stopPropagation();
        config.onSelect(searchInput.value.trim(), negated);
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        this.closePopover();
      }
    });

    renderOptions("");
    requestAnimationFrame(() => searchInput.focus());
  }

  /**
   * 专为 [property:value] 设计的两步可视化筛选器
   */
  private renderPropertyPicker(catalog: FacetCatalog): void {
    let negated = false;
    const formRow = this.popoverEl.createDiv({ cls: "ps-popover-prop-form" });

    const keyInput = formRow.createEl("input", {
      cls: "ps-popover-input",
      attr: { type: "text", placeholder: "属性名（如 type）", spellcheck: "false" },
    });
    const valInput = formRow.createEl("input", {
      cls: "ps-popover-input",
      attr: { type: "text", placeholder: "属性值（留空筛存在）", spellcheck: "false" },
    });

    const negToggle = formRow.createSpan({
      cls: "ps-popover-toggle",
      text: "包含",
      attr: { role: "button", tabindex: "0" },
    });
    negToggle.addEventListener("click", () => {
      negated = !negated;
      negToggle.setText(negated ? "排除 (-)" : "包含");
      negToggle.toggleClass("is-negated", negated);
    });

    const confirmBtn = formRow.createSpan({
      cls: "ps-popover-confirm",
      text: "添加",
      attr: { role: "button", tabindex: "0" },
    });

    const submit = () => {
      const key = keyInput.value.trim();
      if (!key) return;
      this.applyFilter({
        kind: "property",
        key,
        value: valInput.value.trim(),
        negated,
      });
    };

    confirmBtn.addEventListener("click", submit);

    const handleKey = (evt: KeyboardEvent) => {
      if (evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        submit();
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        this.closePopover();
      }
    };
    keyInput.addEventListener("keydown", handleKey);
    valInput.addEventListener("keydown", handleKey);

    const suggestionsEl = this.popoverEl.createDiv({ cls: "ps-popover-prop-suggestions" });

    const renderPropSuggestions = () => {
      suggestionsEl.empty();
      const currentKey = keyInput.value.trim().toLowerCase();
      const matchedProp = catalog.properties.find((p) => p.key.toLowerCase() === currentKey);

      if (matchedProp && matchedProp.values.length > 0) {
        suggestionsEl.createDiv({
          cls: "ps-popover-section-title",
          text: `[${matchedProp.key}] 常用值`,
        });
        const valWrap = suggestionsEl.createDiv({ cls: "ps-popover-pill-wrap" });
        for (const v of matchedProp.values.slice(0, 24)) {
          const pill = valWrap.createSpan({
            cls: "ps-popover-pill",
            text: v,
            attr: { role: "button", tabindex: "0" },
          });
          pill.addEventListener("click", () => {
            this.applyFilter({
              kind: "property",
              key: matchedProp.key,
              value: v,
              negated,
            });
          });
        }
        return;
      }

      if (catalog.properties.length === 0) {
        suggestionsEl.createDiv({
          cls: "ps-popover-empty",
          text: "未检测到 Frontmatter 属性，可在上方手动输入。",
        });
        return;
      }

      suggestionsEl.createDiv({
        cls: "ps-popover-section-title",
        text: "库内已有属性",
      });
      const keyWrap = suggestionsEl.createDiv({ cls: "ps-popover-pill-wrap" });
      for (const prop of catalog.properties.slice(0, 24)) {
        if (currentKey && !prop.key.toLowerCase().includes(currentKey)) continue;
        const pill = keyWrap.createSpan({
          cls: "ps-popover-pill",
          text: `${prop.key} · ${prop.count}`,
          attr: { role: "button", tabindex: "0" },
        });
        pill.addEventListener("click", () => {
          keyInput.value = prop.key;
          renderPropSuggestions();
          valInput.focus();
        });
      }
    };

    keyInput.addEventListener("input", renderPropSuggestions);
    renderPropSuggestions();
    requestAnimationFrame(() => keyInput.focus());
  }

  private renderQuickInputPicker(kind: "file" | "content"): void {
    let negated = false;
    const row = this.popoverEl.createDiv({ cls: "ps-popover-header" });
    const input = row.createEl("input", {
      cls: "ps-popover-input",
      attr: {
        type: "text",
        spellcheck: "false",
        placeholder:
          kind === "file"
            ? "输入文件名关键词（支持拼音），回车添加 file:…"
            : "输入正文必含文本，回车添加 content:…",
      },
    });

    const negToggle = row.createSpan({
      cls: "ps-popover-toggle",
      text: "包含",
      attr: { role: "button", tabindex: "0" },
    });
    negToggle.addEventListener("click", () => {
      negated = !negated;
      negToggle.setText(negated ? "排除 (-)" : "包含");
      negToggle.toggleClass("is-negated", negated);
    });

    const confirmBtn = row.createSpan({
      cls: "ps-popover-confirm",
      text: "添加",
      attr: { role: "button", tabindex: "0" },
    });

    const submit = () => {
      const value = input.value.trim();
      if (!value) return;
      this.applyFilter({ kind, value, negated });
    };

    confirmBtn.addEventListener("click", submit);
    input.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        submit();
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        this.closePopover();
      }
    });

    requestAnimationFrame(() => input.focus());
  }

  private renderSortPicker(): void {
    const current = this.callbacks.getSortMode?.() ?? "relevance";
    this.popoverEl.createDiv({ cls: "ps-popover-section-title", text: "排序方式" });

    const listEl = this.popoverEl.createDiv({ cls: "ps-popover-list" });
    for (const opt of SORT_OPTIONS) {
      const isSelected = opt.mode === current;
      const row = listEl.createDiv({
        cls: `ps-popover-option${isSelected ? " is-selected" : ""}`,
        attr: { role: "button", tabindex: "0" },
      });
      row.createSpan({ cls: "ps-popover-option-label", text: opt.label });
      if (isSelected) {
        const check = row.createSpan({ cls: "ps-sort-check" });
        setIcon(check, "check");
      }
      row.addEventListener("click", () => {
        this.callbacks.onChangeSortMode?.(opt.mode);
        this.refreshSortLabel();
        this.closePopover();
      });
    }
  }

  private renderHistoryPicker(): void {
    const items = this.callbacks.getHistory?.() ?? [];

    const header = this.popoverEl.createDiv({ cls: "ps-popover-history-head" });
    header.createSpan({ cls: "ps-popover-section-title", text: "最近搜索" });
    if (items.length > 0 && this.callbacks.onClearHistory) {
      const clearEl = header.createSpan({
        cls: "ps-chip-clear-all",
        text: "清空",
        attr: { role: "button", tabindex: "0" },
      });
      clearEl.addEventListener("click", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        this.callbacks.onClearHistory?.();
        this.renderHistoryPicker();
      });
    }

    if (items.length === 0) {
      this.popoverEl.createDiv({ cls: "ps-popover-empty", text: "暂无搜索历史" });
      return;
    }

    const listEl = this.popoverEl.createDiv({ cls: "ps-popover-list" });
    for (const query of items) {
      const row = listEl.createDiv({
        cls: "ps-popover-option",
        attr: { role: "button", tabindex: "0" },
      });

      const left = row.createSpan({ cls: "ps-popover-history-left" });
      const iconSpan = left.createSpan({ cls: "ps-history-row-icon" });
      setIcon(iconSpan, "history");
      left.createSpan({ cls: "ps-popover-option-label", text: query });

      row.addEventListener("click", () => {
        this.closePopover();
        this.callbacks.onSelectHistory?.(query);
      });

      if (this.callbacks.onRemoveHistory) {
        const del = row.createSpan({
          cls: "ps-history-del-icon",
          attr: { role: "button", tabindex: "-1", "aria-label": `删除历史 ${query}` },
        });
        setIcon(del, "x");
        del.addEventListener("click", (evt) => {
          evt.preventDefault();
          evt.stopPropagation();
          this.callbacks.onRemoveHistory?.(query);
          this.popoverEl.empty();
          this.renderHistoryPicker();
        });
      }
    }
  }
}

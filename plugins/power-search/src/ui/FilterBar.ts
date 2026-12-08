import { setIcon } from "obsidian";
import {
  appendFilterToQuery,
  parseSearchQuery,
  removeChipFromQuery,
  toggleChipNegationInQuery,
} from "../engine/queryParser";
import { FacetCatalog, FilterChip, FilterKind } from "../engine/types";

export interface FilterBarCallbacks {
  getQuery: () => string;
  setQuery: (nextQuery: string, focusInput?: boolean) => void;
  getCatalog: () => FacetCatalog;
}

const KIND_LABELS: Record<FilterKind, string> = {
  path: "路径",
  tag: "标签",
  property: "属性",
  file: "文件名",
  content: "正文",
};

/**
 * 可视化筛选工具栏：
 * - 允许用户通过点选目录 / 标签 / Frontmatter 属性 [key:val] 快速拼装筛选条件
 * - 实时解析输入框中的原生语法并渲染可交互芯片（点击芯片切换包含/排除，点 × 移除）
 */
export class VisualFilterBar {
  private rootEl: HTMLElement;
  private callbacks: FilterBarCallbacks;
  private popoverEl: HTMLElement | null = null;
  private chipsContainerEl: HTMLElement;
  private activePicker: FilterKind | null = null;

  constructor(parentEl: HTMLElement, callbacks: FilterBarCallbacks) {
    this.callbacks = callbacks;
    this.rootEl = parentEl.createDiv({ cls: "ps-filter-bar" });

    // 1. 顶部快捷添加按钮行
    const actionsRow = this.rootEl.createDiv({ cls: "ps-filter-actions" });
    actionsRow.createSpan({ cls: "ps-filter-label", text: "筛选:" });

    this.createActionButton(actionsRow, "folder", "路径", "path");
    this.createActionButton(actionsRow, "hash", "标签", "tag");
    this.createActionButton(actionsRow, "sliders-horizontal", "属性 [key:val]", "property");
    this.createActionButton(actionsRow, "file-text", "文件名", "file");
    this.createActionButton(actionsRow, "align-left", "正文", "content");

    // 2. 下拉筛选面板容器（动态展开）
    this.popoverEl = this.rootEl.createDiv({ cls: "ps-filter-popover is-hidden" });

    // 3. 当前激活的筛选芯片行（与输入框手打语法双向同步）
    this.chipsContainerEl = this.rootEl.createDiv({ cls: "ps-filter-chips" });
  }

  private createActionButton(
    parent: HTMLElement,
    iconName: string,
    label: string,
    kind: FilterKind
  ): void {
    const btn = parent.createEl("button", {
      cls: "ps-filter-add-btn",
      attr: { type: "button" },
    });
    const iconSpan = btn.createSpan({ cls: "ps-btn-icon" });
    setIcon(iconSpan, iconName);
    btn.createSpan({ text: label });

    btn.addEventListener("click", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      if (this.activePicker === kind) {
        this.closePopover();
      } else {
        this.openPicker(kind);
      }
    });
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
      const clearAll = this.chipsContainerEl.createEl("button", {
        cls: "ps-chip-clear-all",
        text: "清除筛选",
        attr: { type: "button" },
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
    const chipEl = this.chipsContainerEl.createDiv({
      cls: `ps-chip${chip.negated ? " is-negated" : ""}`,
      attr: {
        title: `对应语法：${chip.raw}（点击芯片切换包含/排除）`,
      },
    });

    const bodyBtn = chipEl.createEl("button", {
      cls: "ps-chip-body",
      attr: { type: "button" },
    });

    if (chip.negated) {
      bodyBtn.createSpan({ cls: "ps-chip-neg", text: "排除" });
    }

    bodyBtn.createSpan({
      cls: "ps-chip-kind",
      text: KIND_LABELS[chip.kind],
    });

    const displayVal =
      chip.kind === "property"
        ? chip.value
          ? `${chip.key}: ${chip.value}`
          : `${chip.key}（存在）`
        : chip.kind === "tag"
        ? `#${chip.value}`
        : chip.value;

    bodyBtn.createSpan({ cls: "ps-chip-val", text: displayVal });

    bodyBtn.addEventListener("click", (evt) => {
      evt.preventDefault();
      const next = toggleChipNegationInQuery(this.callbacks.getQuery(), chip);
      this.callbacks.setQuery(next, true);
    });

    const removeBtn = chipEl.createEl("button", {
      cls: "ps-chip-remove",
      attr: { type: "button", "aria-label": `移除筛选 ${chip.raw}` },
    });
    setIcon(removeBtn, "x");
    removeBtn.addEventListener("click", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      const next = removeChipFromQuery(this.callbacks.getQuery(), chip);
      this.callbacks.setQuery(next, true);
    });
  }

  closePopover(): void {
    this.activePicker = null;
    if (this.popoverEl) {
      this.popoverEl.empty();
      this.popoverEl.addClass("is-hidden");
    }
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

  private openPicker(kind: FilterKind): void {
    if (!this.popoverEl) return;
    this.activePicker = kind;
    this.popoverEl.empty();
    this.popoverEl.removeClass("is-hidden");

    const catalog = this.callbacks.getCatalog();

    if (kind === "path") {
      this.renderListPicker({
        placeholder: "过滤目录路径，回车或点击添加 path:...",
        items: catalog.folders.map((folder) => ({ label: folder, value: folder })),
        onSelect: (value, negated) => this.applyFilter({ kind: "path", value, negated }),
      });
      return;
    }

    if (kind === "tag") {
      this.renderListPicker({
        placeholder: "过滤标签名称，回车或点击添加 tag:#...",
        items: catalog.tags.map((item) => ({
          label: `#${item.tag}`,
          badge: String(item.count),
          value: item.tag,
        })),
        onSelect: (value, negated) => this.applyFilter({ kind: "tag", value, negated }),
      });
      return;
    }

    if (kind === "property") {
      this.renderPropertyPicker(catalog);
      return;
    }

    // file: / content: 快速文本输入构建器
    this.renderQuickInputPicker(kind);
  }

  private renderListPicker(config: {
    placeholder: string;
    items: { label: string; value: string; badge?: string }[];
    onSelect: (value: string, negated: boolean) => void;
  }): void {
    if (!this.popoverEl) return;

    let negated = false;
    const header = this.popoverEl.createDiv({ cls: "ps-popover-header" });
    const searchInput = header.createEl("input", {
      cls: "ps-popover-input",
      attr: { type: "text", placeholder: config.placeholder },
    });

    const negBtn = header.createEl("button", {
      cls: "ps-popover-toggle",
      text: "模式：包含",
      attr: { type: "button" },
    });
    negBtn.addEventListener("click", () => {
      negated = !negated;
      negBtn.setText(negated ? "模式：排除 (-)" : "模式：包含");
      negBtn.toggleClass("is-negated", negated);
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
          const customBtn = listEl.createEl("button", {
            cls: "ps-popover-option",
            attr: { type: "button" },
          });
          customBtn.createSpan({ text: `直接使用自定义值：“${filterText.trim()}”` });
          customBtn.addEventListener("click", () => config.onSelect(filterText.trim(), negated));
        } else {
          listEl.createDiv({ cls: "ps-popover-empty", text: "当前库中暂无可用选项" });
        }
        return;
      }

      for (const item of matched) {
        const optionBtn = listEl.createEl("button", {
          cls: "ps-popover-option",
          attr: { type: "button" },
        });
        optionBtn.createSpan({ cls: "ps-popover-option-label", text: item.label });
        if (item.badge) {
          optionBtn.createSpan({ cls: "ps-popover-option-badge", text: item.badge });
        }
        optionBtn.addEventListener("click", () => config.onSelect(item.value, negated));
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
   * 专为 [property:value] 设计的两步可视化筛选器：
   * 支持从库内已有属性与值点选，也支持手填任意自定义属性名与值
   */
  private renderPropertyPicker(catalog: FacetCatalog): void {
    if (!this.popoverEl) return;

    let negated = false;
    const formRow = this.popoverEl.createDiv({ cls: "ps-popover-prop-form" });

    const keyInput = formRow.createEl("input", {
      cls: "ps-popover-input",
      attr: { type: "text", placeholder: "属性名（如 status）" },
    });
    const valInput = formRow.createEl("input", {
      cls: "ps-popover-input",
      attr: { type: "text", placeholder: "属性值（留空仅筛存在）" },
    });

    const negBtn = formRow.createEl("button", {
      cls: "ps-popover-toggle",
      text: "包含",
      attr: { type: "button" },
    });
    negBtn.addEventListener("click", () => {
      negated = !negated;
      negBtn.setText(negated ? "排除 (-)" : "包含");
      negBtn.toggleClass("is-negated", negated);
    });

    const confirmBtn = formRow.createEl("button", {
      cls: "ps-popover-confirm mod-cta",
      text: "添加",
      attr: { type: "button" },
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
          text: `属性 [${matchedProp.key}] 的常用值（点击直接添加）：`,
        });
        const valWrap = suggestionsEl.createDiv({ cls: "ps-popover-pill-wrap" });
        for (const v of matchedProp.values.slice(0, 20)) {
          const pill = valWrap.createEl("button", {
            cls: "ps-popover-pill",
            text: v,
            attr: { type: "button" },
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
          text: "当前库中未检测到 Frontmatter 属性，可直接上方手填属性名。",
        });
        return;
      }

      suggestionsEl.createDiv({
        cls: "ps-popover-section-title",
        text: "库内已有属性（点击填入属性名）：",
      });
      const keyWrap = suggestionsEl.createDiv({ cls: "ps-popover-pill-wrap" });
      for (const prop of catalog.properties.slice(0, 24)) {
        if (currentKey && !prop.key.toLowerCase().includes(currentKey)) continue;
        const pill = keyWrap.createEl("button", {
          cls: "ps-popover-pill",
          text: `${prop.key} (${prop.count})`,
          attr: { type: "button" },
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
    if (!this.popoverEl) return;

    let negated = false;
    const row = this.popoverEl.createDiv({ cls: "ps-popover-header" });
    const input = row.createEl("input", {
      cls: "ps-popover-input",
      attr: {
        type: "text",
        placeholder:
          kind === "file"
            ? "输入文件名关键词（支持拼音），回车添加 file:..."
            : "输入正文必含片段，回车添加 content:...",
      },
    });

    const negBtn = row.createEl("button", {
      cls: "ps-popover-toggle",
      text: "包含",
      attr: { type: "button" },
    });
    negBtn.addEventListener("click", () => {
      negated = !negated;
      negBtn.setText(negated ? "排除 (-)" : "包含");
      negBtn.toggleClass("is-negated", negated);
    });

    const confirmBtn = row.createEl("button", {
      cls: "ps-popover-confirm mod-cta",
      text: "添加",
      attr: { type: "button" },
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
}

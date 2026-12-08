import { setIcon } from "obsidian";
import {
  appendFilterToQuery,
  hasFilterValueInQuery,
  parseSearchQuery,
  removeChipFromQuery,
  splitFilterValues,
  toggleChipNegationInQuery,
  toggleFilterValueInQuery,
} from "../engine/queryParser";
import {
  FacetCatalog,
  FilterChip,
  FilterKind,
  FilterLogicMode,
  SavedQueryItem,
  SearchGroupMode,
  SearchSortMode,
} from "../engine/types";

export interface FacetCatalogContext {
  activeKind?: FilterKind;
  activePropertyKey?: string;
}

export interface FilterBarCallbacks {
  getQuery: () => string;
  setQuery: (nextQuery: string, focusInput?: boolean) => void;
  getCatalog: (context?: FacetCatalogContext) => FacetCatalog;
  getFilterLogic?: () => FilterLogicMode;
  onChangeFilterLogic?: (mode: FilterLogicMode) => void;
  getGroupMode?: () => SearchGroupMode;
  onChangeGroupMode?: (mode: SearchGroupMode) => void;
  onExportBase?: () => void;
  getSavedQueries?: () => SavedQueryItem[];
  onSelectSavedQuery?: (item: SavedQueryItem) => void;
  onRemoveSavedQuery?: (id: string) => void;
  getHistory?: () => string[];
  onSelectHistory?: (query: string) => void;
  onRemoveHistory?: (query: string) => void;
  onClearHistory?: () => void;
  getSortMode?: () => SearchSortMode;
  onChangeSortMode?: (mode: SearchSortMode) => void;
}

type PickerKind = FilterKind | "history" | "sort" | "saved" | "group";

const KIND_LABELS: Record<FilterKind, string> = {
  path: "路径",
  tag: "标签",
  property: "属性",
  ext: "类型",
  mtime: "时间",
  link: "引用",
  file: "文件名",
  content: "正文",
};

const MTIME_PRESETS: {
  label: string;
  value: string;
  badge: string;
  presetNegated?: boolean;
}[] = [
  { label: "今天修改", value: "today", badge: "mtime:today" },
  { label: "昨天修改", value: "yesterday", badge: "mtime:yesterday" },
  { label: "最近 7 天修改", value: "7d", badge: "mtime:7d" },
  { label: "最近 30 天修改", value: "30d", badge: "mtime:30d" },
  { label: "最近 90 天修改", value: "90d", badge: "mtime:90d" },
  { label: "最近 1 年修改", value: "1y", badge: "mtime:1y" },
  { label: "超过 30 天未修改", value: "30d", badge: "-mtime:30d", presetNegated: true },
  { label: "超过 90 天未修改", value: "90d", badge: "-mtime:90d", presetNegated: true },
];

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
  private popoverRefresher: (() => void) | null = null;
  private triggerMap = new Map<PickerKind, HTMLElement>();
  private sortLabelEl: HTMLElement | null = null;
  private groupLabelEl: HTMLElement | null = null;
  private exportBaseBtnEl: HTMLElement | null = null;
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
    this.createTrigger(actionsRow, "clock", "时间", "mtime");
    this.createTrigger(actionsRow, "link-2", "引用", "link");
    this.createTrigger(actionsRow, "file-text", "文件名", "file");
    this.createTrigger(actionsRow, "align-left", "正文", "content");

    if (
      callbacks.getGroupMode ||
      callbacks.getSortMode ||
      callbacks.getSavedQueries ||
      callbacks.getHistory ||
      callbacks.onExportBase
    ) {
      const rightGroup = actionsRow.createDiv({ cls: "ps-filter-right-group" });
      if (callbacks.getGroupMode) {
        const trigger = this.createTrigger(
          rightGroup,
          "layers",
          this.getCurrentGroupShortLabel(),
          "group"
        );
        this.groupLabelEl = trigger.querySelector(".ps-trigger-label");
      }
      if (callbacks.getSortMode) {
        const trigger = this.createTrigger(
          rightGroup,
          "arrow-up-down",
          this.getCurrentSortShortLabel(),
          "sort"
        );
        this.sortLabelEl = trigger.querySelector(".ps-trigger-label");
      }
      if (callbacks.getSavedQueries) {
        this.createTrigger(rightGroup, "star", "收藏", "saved");
      }
      if (callbacks.getHistory) {
        this.createTrigger(rightGroup, "history", "历史", "history");
      }
      if (callbacks.onExportBase) {
        const exportBtn = rightGroup.createSpan({
          cls: "ps-filter-trigger ps-export-base-trigger is-hidden",
          attr: {
            role: "button",
            tabindex: "0",
            title: "将当前筛选条件导出为 Obsidian .base 数据库文件",
          },
        });
        const iconSpan = exportBtn.createSpan({ cls: "ps-trigger-icon" });
        setIcon(iconSpan, "database");
        exportBtn.createSpan({ cls: "ps-trigger-label", text: ".base" });
        const openExport = (evt: Event) => {
          evt.preventDefault();
          evt.stopPropagation();
          this.closePopover();
          this.callbacks.onExportBase?.();
        };
        exportBtn.addEventListener("click", openExport);
        exportBtn.addEventListener("keydown", (evt) => {
          if (evt.key === "Enter" || evt.key === " ") openExport(evt);
        });
        this.exportBaseBtnEl = exportBtn;
      }
    }

    // 2. 浮动下拉筛选面板（absolute 定位，绝不撑动下方布局）
    this.popoverEl = this.rootEl.createDiv({ cls: "ps-filter-popover is-hidden" });

    // 3. 已激活筛选芯片行（轻质扁平徽章）
    this.chipsContainerEl = this.rootEl.createDiv({ cls: "ps-filter-chips is-empty" });

    // 点击浮层及触发按钮之外的任意区域（包括浮层右侧同行的筛选栏空白区）自动收起下拉面板
    this.outsideClickHandler = (evt: MouseEvent) => {
      if (!this.activePicker) return;
      const target = evt.target as Node | null;
      if (!target) return;
      if (this.popoverEl.contains(target)) return;
      for (const triggerEl of this.triggerMap.values()) {
        if (triggerEl.contains(target)) return;
      }
      this.closePopover();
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

  private getCurrentGroupShortLabel(): string {
    const mode = this.callbacks.getGroupMode?.() ?? "none";
    if (mode === "none") return "分组";
    if (mode === "folder") return "按目录";
    if (mode === "ext") return "按类型";
    if (mode.startsWith("property:")) {
      const key = mode.slice("property:".length);
      return `按 ${key.length > 6 ? `${key.slice(0, 6)}…` : key}`;
    }
    return "分组";
  }

  refreshGroupLabel(): void {
    if (this.groupLabelEl) {
      this.groupLabelEl.setText(this.getCurrentGroupShortLabel());
    }
    const trigger = this.triggerMap.get("group");
    if (trigger) {
      const mode = this.callbacks.getGroupMode?.() ?? "none";
      trigger.toggleClass("is-accent-active", mode !== "none");
    }
  }

  /**
   * 同步刷新已激活的筛选芯片视图
   */
  syncFromQuery(rawQuery: string): void {
    if (this.exportBaseBtnEl) {
      this.exportBaseBtnEl.toggleClass("is-hidden", !rawQuery.trim());
    }
    this.refreshGroupLabel();
    const parsed = parseSearchQuery(rawQuery);
    this.chipsContainerEl.empty();

    if (parsed.chips.length === 0) {
      this.chipsContainerEl.addClass("is-empty");
      this.popoverRefresher?.();
      return;
    }

    this.chipsContainerEl.removeClass("is-empty");

    // 当存在 >= 2 个正向筛选芯片时，显示轻量「且 / 或」逻辑切换胶囊
    const positiveCount = parsed.chips.filter((c) => !c.negated).length;
    if (positiveCount >= 2 && this.callbacks.getFilterLogic && this.callbacks.onChangeFilterLogic) {
      const currentLogic = this.callbacks.getFilterLogic();
      const isOr = currentLogic === "or";
      const logicPill = this.chipsContainerEl.createSpan({
        cls: `ps-logic-toggle${isOr ? " is-or" : ""}`,
        text: isOr ? "任一满足 · 或" : "全部满足 · 且",
        attr: {
          role: "button",
          tabindex: "0",
          title: isOr
            ? "当前为 OR 模式：命中任一正向筛选即可（排除项仍全局生效）。点击切回“且”"
            : "当前为 AND 模式：必须满足全部正向筛选。点击切换为“或”",
        },
      });
      const toggleLogic = (evt: Event) => {
        evt.preventDefault();
        const nextLogic: FilterLogicMode = isOr ? "and" : "or";
        this.callbacks.onChangeFilterLogic?.(nextLogic);
        this.syncFromQuery(this.callbacks.getQuery());
      };
      logicPill.addEventListener("click", toggleLogic);
      logicPill.addEventListener("keydown", (evt) => {
        if (evt.key === "Enter" || evt.key === " ") toggleLogic(evt);
      });
    }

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
        this.callbacks.onChangeFilterLogic?.("and");
        this.callbacks.setQuery(remaining, true);
      });
    }

    this.popoverRefresher?.();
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

    const isPropertyPresence = chip.kind === "property" && !chip.value.trim();

    if (isPropertyPresence) {
      bodyEl.createSpan({
        cls: chip.negated ? "ps-chip-neg" : "ps-chip-kind",
        text: chip.negated ? "为空" : "非空",
      });
      bodyEl.createSpan({ cls: "ps-chip-kind", text: KIND_LABELS.property });
      bodyEl.createSpan({ cls: "ps-chip-val", text: chip.key ?? "" });
    } else {
      if (chip.negated) {
        bodyEl.createSpan({ cls: "ps-chip-neg", text: "排除" });
      }

      bodyEl.createSpan({
        cls: "ps-chip-kind",
        text: KIND_LABELS[chip.kind],
      });

      const multiVals = splitFilterValues(chip.value, chip.kind);
      const formattedMulti = multiVals.join(" | ");
      const displayVal =
        chip.kind === "property"
          ? `${chip.key}: ${formattedMulti}`
          : chip.kind === "tag"
          ? multiVals.map((v) => `#${v}`).join(" | ")
          : chip.kind === "ext"
          ? multiVals.map((v) => `.${v}`).join(" | ")
          : formattedMulti || chip.value;

      bodyEl.createSpan({ cls: "ps-chip-val", text: displayVal });
    }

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
    this.popoverRefresher = null;
    for (const el of this.triggerMap.values()) {
      el.removeClass("is-active");
    }
    this.popoverEl.empty();
    this.popoverEl.addClass("is-hidden");
  }

  private createIncludeExcludeToggle(
    parent: HTMLElement,
    initialNegated: boolean,
    onChange: (negated: boolean) => void
  ): HTMLElement {
    let negated = initialNegated;
    const toggleEl = parent.createSpan({
      cls: `ps-popover-toggle ${negated ? "is-negated" : "is-positive"}`,
      text: negated ? "排除 (-)" : "包含 (+)",
      attr: {
        role: "button",
        tabindex: "0",
        title: "点击切换包含 (+) / 排除 (-)",
      },
    });
    const flip = (evt: Event) => {
      evt.preventDefault();
      negated = !negated;
      toggleEl.setText(negated ? "排除 (-)" : "包含 (+)");
      toggleEl.toggleClass("is-negated", negated);
      toggleEl.toggleClass("is-positive", !negated);
      onChange(negated);
    };
    toggleEl.addEventListener("click", flip);
    toggleEl.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" || evt.key === " ") flip(evt);
    });
    return toggleEl;
  }

  private applyFilter(
    filter: {
      kind: FilterKind;
      key?: string;
      value: string;
      negated?: boolean;
    },
    keepOpen = false
  ): void {
    const next = keepOpen
      ? toggleFilterValueInQuery(this.callbacks.getQuery(), filter)
      : appendFilterToQuery(this.callbacks.getQuery(), filter);
    if (!keepOpen) {
      this.closePopover();
    }
    this.callbacks.setQuery(next, !keepOpen);
  }

  private openPicker(kind: PickerKind): void {
    this.activePicker = kind;
    this.popoverRefresher = null;
    for (const [k, el] of this.triggerMap.entries()) {
      el.toggleClass("is-active", k === kind);
    }

    this.popoverEl.empty();
    this.popoverEl.removeClass("is-hidden");
    this.popoverEl.toggleClass(
      "is-align-right",
      kind === "history" || kind === "sort" || kind === "saved" || kind === "group"
    );

    if (kind === "group") {
      this.renderGroupPicker();
      return;
    }

    if (kind === "saved") {
      this.renderSavedPicker();
      return;
    }

    if (kind === "history") {
      this.renderHistoryPicker();
      return;
    }

    if (kind === "sort") {
      this.renderSortPicker();
      return;
    }

    if (kind === "path") {
      this.renderListPicker({
        kind: "path",
        multiSelect: false,
        placeholder: "过滤目录，点击或回车添加 path:…",
        getItems: () => {
          const catalog = this.callbacks.getCatalog({ activeKind: "path" });
          return catalog.folderEntries.map((entry) => ({
            label: entry.folder,
            value: entry.folder,
            badge: String(entry.count),
          }));
        },
        onSelect: (value, negated) =>
          this.applyFilter({ kind: "path", value, negated }, false),
      });
      return;
    }

    if (kind === "tag") {
      this.renderListPicker({
        kind: "tag",
        multiSelect: true,
        placeholder: "过滤标签（随当前条件实时更新，支持连续点选）…",
        getItems: () => {
          const catalog = this.callbacks.getCatalog({ activeKind: "tag" });
          const items = catalog.tags.map((item) => ({
            label: `#${item.tag}`,
            badge: String(item.count),
            value: item.tag,
          }));
          // 把已激活但因排除或零命中未出现在子集中的标签补回列表，方便直接取消
          const existingLower = new Set(items.map((i) => i.value.toLowerCase()));
          const parsed = parseSearchQuery(this.callbacks.getQuery());
          for (const chip of parsed.chips) {
            if (chip.kind !== "tag") continue;
            for (const v of splitFilterValues(chip.value, "tag")) {
              if (!existingLower.has(v.toLowerCase())) {
                existingLower.add(v.toLowerCase());
                items.unshift({ label: `#${v}`, badge: "0", value: v });
              }
            }
          }
          return items;
        },
        onSelect: (value, negated, fromEnter) =>
          this.applyFilter({ kind: "tag", value, negated }, !fromEnter),
      });
      return;
    }

    if (kind === "ext") {
      this.renderListPicker({
        kind: "ext",
        multiSelect: true,
        placeholder: "过滤文件后缀（支持连续点选多值“或”，再点取消）…",
        getItems: () => {
          const catalog = this.callbacks.getCatalog({ activeKind: "ext" });
          const items = catalog.extensions.map((item) => ({
            label: `.${item.ext}`,
            badge: String(item.count),
            value: item.ext,
          }));
          const existingLower = new Set(items.map((i) => i.value.toLowerCase()));
          const parsed = parseSearchQuery(this.callbacks.getQuery());
          for (const chip of parsed.chips) {
            if (chip.kind !== "ext") continue;
            for (const v of splitFilterValues(chip.value, "ext")) {
              if (!existingLower.has(v.toLowerCase())) {
                existingLower.add(v.toLowerCase());
                items.unshift({ label: `.${v}`, badge: "0", value: v });
              }
            }
          }
          return items;
        },
        onSelect: (value, negated, fromEnter) =>
          this.applyFilter({ kind: "ext", value, negated }, !fromEnter),
      });
      return;
    }

    if (kind === "mtime") {
      this.renderListPicker({
        kind: "mtime",
        multiSelect: false,
        placeholder: "输入 7d / 30d / 2026-01-01..2026-12-31，或点选下方预设…",
        getItems: () =>
          MTIME_PRESETS.map((preset) => ({
            label: preset.label,
            value: preset.value,
            badge: preset.badge,
            presetNegated: preset.presetNegated,
            searchText: `${preset.label} ${preset.value} ${preset.badge}`,
          })),
        onSelect: (value, negated) =>
          this.applyFilter({ kind: "mtime", value, negated }, false),
      });
      return;
    }

    if (kind === "link") {
      this.renderListPicker({
        kind: "link",
        multiSelect: false,
        placeholder: "搜索目标笔记名（找出引用了该笔记的文档）…",
        getItems: () => {
          const catalog = this.callbacks.getCatalog({ activeKind: "link" });
          return catalog.linkTargets.map((target) => ({
            label: target.basename,
            value: target.basename,
            badge: target.backlinkCount > 0 ? `被引用 ${target.backlinkCount}` : undefined,
            searchText: `${target.basename} ${target.path}`,
          }));
        },
        onSelect: (value, negated) =>
          this.applyFilter({ kind: "link", value, negated }, false),
      });
      return;
    }

    if (kind === "property") {
      this.renderPropertyPicker();
      return;
    }

    this.renderQuickInputPicker(kind);
  }

  private renderListPicker(config: {
    kind: FilterKind;
    multiSelect: boolean;
    placeholder: string;
    getItems: () => {
      label: string;
      value: string;
      badge?: string;
      presetNegated?: boolean;
      searchText?: string;
    }[];
    onSelect: (value: string, negated: boolean, fromEnter?: boolean) => void;
  }): void {
    let negated = false;
    const header = this.popoverEl.createDiv({ cls: "ps-popover-header" });
    const searchInput = header.createEl("input", {
      cls: "ps-popover-input",
      attr: { type: "text", placeholder: config.placeholder, spellcheck: "false" },
    });

    this.createIncludeExcludeToggle(header, false, (nextNeg) => {
      negated = nextNeg;
      renderOptions(searchInput.value);
    });

    const listEl = this.popoverEl.createDiv({ cls: "ps-popover-list" });

    const renderOptions = (filterText: string) => {
      const prevScrollTop = listEl.scrollTop;
      listEl.empty();
      const q = filterText.trim().toLowerCase();
      const currentQuery = this.callbacks.getQuery();
      const allItems = config.getItems();
      const matched = allItems
        .filter((item) => !q || (item.searchText ?? item.label).toLowerCase().includes(q))
        .slice(0, 50);

      if (matched.length === 0) {
        if (q) {
          const customRow = listEl.createDiv({
            cls: "ps-popover-option",
            attr: { role: "button", tabindex: "0" },
          });
          customRow.createSpan({ text: `添加自定义条件：“${filterText.trim()}”` });
          customRow.addEventListener("click", () =>
            config.onSelect(filterText.trim(), negated, true)
          );
        } else {
          listEl.createDiv({ cls: "ps-popover-empty", text: "当前筛选条件下暂无可选项" });
        }
        return;
      }

      for (const item of matched) {
        const effectiveNeg = item.presetNegated !== undefined ? item.presetNegated : negated;
        const isPositiveSelected = hasFilterValueInQuery(currentQuery, {
          kind: config.kind,
          value: item.value,
          negated: false,
        });
        const isNegativeSelected = hasFilterValueInQuery(currentQuery, {
          kind: config.kind,
          value: item.value,
          negated: true,
        });
        const isSelected = effectiveNeg ? isNegativeSelected : isPositiveSelected;
        const isAnySelected = isPositiveSelected || isNegativeSelected;

        const optionRow = listEl.createDiv({
          cls: `ps-popover-option${
            isNegativeSelected
              ? " is-selected-neg"
              : isPositiveSelected
              ? " is-selected"
              : ""
          }`,
          attr: { role: "button", tabindex: "0" },
        });

        const leftWrap = optionRow.createDiv({ cls: "ps-popover-option-left" });
        if (config.multiSelect) {
          const checkBox = leftWrap.createSpan({
            cls: `ps-option-check${
              isNegativeSelected ? " is-neg" : isPositiveSelected ? " is-pos" : ""
            }`,
          });
          if (isNegativeSelected) {
            setIcon(checkBox, "minus");
          } else if (isPositiveSelected) {
            setIcon(checkBox, "check");
          }
        }
        leftWrap.createSpan({ cls: "ps-popover-option-label", text: item.label });

        const rightWrap = optionRow.createDiv({ cls: "ps-popover-option-right" });
        if (item.badge) {
          rightWrap.createSpan({ cls: "ps-popover-option-badge", text: item.badge });
        }
        if (!config.multiSelect && isSelected) {
          const checkIcon = rightWrap.createSpan({ cls: "ps-sort-check" });
          setIcon(checkIcon, "check");
        }

        optionRow.addEventListener("click", (evt) => {
          evt.preventDefault();
          // 若另一方向已选中而当前点击的是反方向，优先按当前开关方向切换；若同方向已选则取消勾选
          const targetNeg =
            item.presetNegated !== undefined
              ? item.presetNegated
              : isAnySelected && !isSelected
              ? isNegativeSelected
              : negated;
          config.onSelect(item.value, targetNeg, false);
        });
      }

      listEl.scrollTop = prevScrollTop;
    };

    searchInput.addEventListener("input", () => renderOptions(searchInput.value));
    searchInput.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" && searchInput.value.trim()) {
        evt.preventDefault();
        evt.stopPropagation();
        config.onSelect(searchInput.value.trim(), negated, true);
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        this.closePopover();
      }
    });

    this.popoverRefresher = () => renderOptions(searchInput.value);
    renderOptions("");
    requestAnimationFrame(() => searchInput.focus());
  }

  /**
   * 专为 [property:value] 设计的两步可视化筛选器（支持动态分面与连续多选常用值）
   */
  private renderPropertyPicker(): void {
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

    this.createIncludeExcludeToggle(formRow, false, (nextNeg) => {
      negated = nextNeg;
      renderPropSuggestions();
    });

    const confirmBtn = formRow.createSpan({
      cls: "ps-popover-confirm",
      text: "添加",
      attr: { role: "button", tabindex: "0" },
    });

    const submit = () => {
      const key = keyInput.value.trim();
      if (!key) return;
      this.applyFilter(
        {
          kind: "property",
          key,
          value: valInput.value.trim(),
          negated,
        },
        false
      );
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
      const rawKey = keyInput.value.trim();
      const currentKey = rawKey.toLowerCase();
      const currentQuery = this.callbacks.getQuery();
      const catalog = this.callbacks.getCatalog({
        activeKind: "property",
        activePropertyKey: rawKey || undefined,
      });
      const matchedProp = catalog.properties.find((p) => p.key.toLowerCase() === currentKey);

      if (rawKey) {
        const displayKey = matchedProp?.key ?? rawKey;
        const presenceBlock = suggestionsEl.createDiv({ cls: "ps-popover-section-block" });
        presenceBlock.createDiv({
          cls: "ps-popover-section-title",
          text: `[${displayKey}] 存在性判断`,
        });
        const presenceWrap = presenceBlock.createDiv({ cls: "ps-popover-pill-wrap" });

        const hasExistsChip = hasFilterValueInQuery(currentQuery, {
          kind: "property",
          key: displayKey,
          value: "",
          negated: false,
        });
        const hasEmptyChip = hasFilterValueInQuery(currentQuery, {
          kind: "property",
          key: displayKey,
          value: "",
          negated: true,
        });

        const existsPill = presenceWrap.createSpan({
          cls: `ps-popover-pill is-accent${hasExistsChip ? " is-selected" : ""}`,
          text: `${hasExistsChip ? "✓ " : ""}存在（非空） [${displayKey}]`,
          attr: { role: "button", tabindex: "0" },
        });
        existsPill.addEventListener("click", () => {
          this.applyFilter(
            { kind: "property", key: displayKey, value: "", negated: false },
            true
          );
        });

        const emptyPill = presenceWrap.createSpan({
          cls: `ps-popover-pill is-warn${hasEmptyChip ? " is-selected-neg" : ""}`,
          text: `${hasEmptyChip ? "✓ " : ""}为空 / 缺失 -[${displayKey}]`,
          attr: { role: "button", tabindex: "0" },
        });
        emptyPill.addEventListener("click", () => {
          this.applyFilter(
            { kind: "property", key: displayKey, value: "", negated: true },
            true
          );
        });
      }

      if (matchedProp && matchedProp.values.length > 0) {
        const valsBlock = suggestionsEl.createDiv({ cls: "ps-popover-section-block" });
        valsBlock.createDiv({
          cls: "ps-popover-section-title",
          text: `[${matchedProp.key}] 常用值（连续点选自动合并为“或”，再点取消）`,
        });
        const valWrap = valsBlock.createDiv({ cls: "ps-popover-pill-wrap" });
        const valFilter = valInput.value.trim().toLowerCase();

        for (const v of matchedProp.values.slice(0, 32)) {
          if (valFilter && !v.toLowerCase().includes(valFilter)) continue;
          const cnt = matchedProp.valueCounts[v];
          const isPos = hasFilterValueInQuery(currentQuery, {
            kind: "property",
            key: matchedProp.key,
            value: v,
            negated: false,
          });
          const isNeg = hasFilterValueInQuery(currentQuery, {
            kind: "property",
            key: matchedProp.key,
            value: v,
            negated: true,
          });

          const prefix = isNeg ? "− " : isPos ? "✓ " : "";
          const labelText = cnt !== undefined ? `${prefix}${v} · ${cnt}` : `${prefix}${v}`;
          const pill = valWrap.createSpan({
            cls: `ps-popover-pill${isNeg ? " is-selected-neg" : isPos ? " is-selected" : ""}`,
            text: labelText,
            attr: { role: "button", tabindex: "0" },
          });
          pill.addEventListener("click", () => {
            const targetNeg = isNeg ? true : isPos ? false : negated;
            this.applyFilter(
              {
                kind: "property",
                key: matchedProp.key,
                value: v,
                negated: targetNeg,
              },
              true
            );
          });
        }
        return;
      }

      if (catalog.properties.length === 0) {
        suggestionsEl.createDiv({
          cls: "ps-popover-empty",
          text: "当前筛选条件下未检测到 Frontmatter 属性，可在上方手动输入。",
        });
        return;
      }

      const keyBlock = suggestionsEl.createDiv({ cls: "ps-popover-section-block" });
      keyBlock.createDiv({
        cls: "ps-popover-section-title",
        text: "当前结果内已有属性",
      });
      const keyWrap = keyBlock.createDiv({ cls: "ps-popover-pill-wrap" });
      for (const prop of catalog.properties.slice(0, 28)) {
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
    valInput.addEventListener("input", renderPropSuggestions);
    this.popoverRefresher = renderPropSuggestions;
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

    this.createIncludeExcludeToggle(row, false, (nextNeg) => {
      negated = nextNeg;
    });

    const confirmBtn = row.createSpan({
      cls: "ps-popover-confirm",
      text: "添加",
      attr: { role: "button", tabindex: "0" },
    });

    const submit = () => {
      const value = input.value.trim();
      if (!value) return;
      this.applyFilter({ kind, value, negated }, false);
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

  private renderGroupPicker(): void {
    const current: SearchGroupMode = this.callbacks.getGroupMode?.() ?? "none";
    this.popoverEl.createDiv({ cls: "ps-popover-section-title", text: "轻量结果分组（Group By）" });

    const listEl = this.popoverEl.createDiv({ cls: "ps-popover-list" });
    const baseOptions: { mode: SearchGroupMode; label: string }[] = [
      { mode: "none", label: "不分组（默认）" },
      { mode: "folder", label: "按目录分组" },
      { mode: "ext", label: "按文件类型分组" },
    ];

    const appendOption = (mode: SearchGroupMode, label: string, badge?: string) => {
      const isSelected = mode === current;
      const row = listEl.createDiv({
        cls: `ps-popover-option${isSelected ? " is-selected" : ""}`,
        attr: { role: "button", tabindex: "0" },
      });
      row.createSpan({ cls: "ps-popover-option-label", text: label });
      const right = row.createDiv({ cls: "ps-popover-option-right" });
      if (badge) {
        right.createSpan({ cls: "ps-popover-option-badge", text: badge });
      }
      if (isSelected) {
        const check = right.createSpan({ cls: "ps-sort-check" });
        setIcon(check, "check");
      }
      row.addEventListener("click", () => {
        this.callbacks.onChangeGroupMode?.(mode);
        this.refreshGroupLabel();
        this.closePopover();
      });
    };

    for (const opt of baseOptions) {
      appendOption(opt.mode, opt.label);
    }

    const catalog = this.callbacks.getCatalog();
    const topProps = catalog.properties.slice(0, 12);
    if (topProps.length > 0) {
      const propTitle = this.popoverEl.createDiv({
        cls: "ps-popover-section-title ps-popover-group-sub-title",
        text: "按 Frontmatter 属性分组",
      });
      listEl.appendChild(propTitle);
      for (const prop of topProps) {
        appendOption(`property:${prop.key}`, `按属性：${prop.key}`, String(prop.count));
      }
    }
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

  private renderSavedPicker(): void {
    this.popoverEl.empty();
    const items = this.callbacks.getSavedQueries?.() ?? [];

    const header = this.popoverEl.createDiv({ cls: "ps-popover-history-head" });
    header.createSpan({ cls: "ps-popover-section-title", text: "已收藏查询" });

    if (items.length === 0) {
      this.popoverEl.createDiv({
        cls: "ps-popover-empty",
        text: "暂无收藏查询。输入筛选条件后，点击搜索框右侧星标即可一键收藏。",
      });
      return;
    }

    const listEl = this.popoverEl.createDiv({ cls: "ps-popover-list" });
    for (const item of items) {
      const row = listEl.createDiv({
        cls: "ps-popover-option",
        attr: { role: "button", tabindex: "0", title: item.query },
      });

      const left = row.createSpan({ cls: "ps-popover-history-left" });
      const iconSpan = left.createSpan({ cls: "ps-history-row-icon is-saved" });
      setIcon(iconSpan, "star");

      const textWrap = left.createSpan({ cls: "ps-popover-saved-text" });
      textWrap.createSpan({
        cls: "ps-popover-option-label",
        text: item.name || item.query,
      });
      if (item.name) {
        textWrap.createSpan({ cls: "ps-popover-saved-sub", text: item.query });
      }
      if (item.filterLogic === "or") {
        left.createSpan({ cls: "ps-saved-logic-tag", text: "或" });
      }

      row.addEventListener("click", () => {
        this.closePopover();
        this.callbacks.onSelectSavedQuery?.(item);
      });

      if (this.callbacks.onRemoveSavedQuery) {
        const del = row.createSpan({
          cls: "ps-history-del-icon",
          attr: { role: "button", tabindex: "-1", "aria-label": `取消收藏 ${item.name || item.query}` },
        });
        setIcon(del, "x");
        del.addEventListener("click", (evt) => {
          evt.preventDefault();
          evt.stopPropagation();
          this.callbacks.onRemoveSavedQuery?.(item.id);
          // 等异步更新完成后重新渲染下拉
          window.setTimeout(() => {
            if (this.activePicker === "saved") {
              this.renderSavedPicker();
            }
          }, 20);
        });
      }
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

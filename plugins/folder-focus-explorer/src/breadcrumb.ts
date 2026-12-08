import { setIcon } from "obsidian";
import { buildBreadcrumbSegments } from "./pathUtils";

export interface BreadcrumbCallbacks {
  onNavigate: (path: string) => void;
  onBack: () => void;
  onForward: () => void;
  onUp: () => void;
  onResetRoot: () => void;
}

export interface BreadcrumbState {
  currentPath: string;
  vaultName: string;
  canBack: boolean;
  canForward: boolean;
  alwaysShow: boolean;
  childCount?: number;
}

const BREADCRUMB_CLASS = "ffe-breadcrumb-bar";

/**
 * 在原生 file-explorer 顶部渲染两行式极简导航栏：
 * - 第一行：独立操作按钮行（后退 / 前进 / 上一级 / 条目统计 / 退出聚焦）
 * - 第二行：完全仿照 Obsidian 原生视图标题栏的极简路径面包屑（无灰底按钮，独占整行，超长支持滚轮横向滑动）
 */
export class ExplorerBreadcrumbBar {
  private containerEl: HTMLElement;
  private barEl: HTMLDivElement | null = null;
  private callbacks: BreadcrumbCallbacks;

  constructor(explorerContainerEl: HTMLElement, callbacks: BreadcrumbCallbacks) {
    this.containerEl = explorerContainerEl;
    this.callbacks = callbacks;
  }

  private ensureMounted(): HTMLDivElement {
    const existing = this.containerEl.querySelector(`.${BREADCRUMB_CLASS}`) as HTMLDivElement | null;
    if (existing) {
      this.barEl = existing;
      return existing;
    }

    const bar = document.createElement("div");
    bar.className = BREADCRUMB_CLASS;

    const navHeader = this.containerEl.querySelector(".nav-header");
    const filesContainer = this.containerEl.querySelector(".nav-files-container");
    if (navHeader && navHeader.parentElement) {
      navHeader.insertAdjacentElement("afterend", bar);
    } else if (filesContainer && filesContainer.parentElement) {
      filesContainer.insertAdjacentElement("beforebegin", bar);
    } else {
      this.containerEl.prepend(bar);
    }

    this.barEl = bar;
    return bar;
  }

  render(state: BreadcrumbState): void {
    const isFocused = state.currentPath.length > 0;
    if (!isFocused && !state.alwaysShow) {
      this.hide();
      return;
    }

    const bar = this.ensureMounted();
    bar.style.display = "";
    bar.empty();

    // =========================================================================
    // 第一行：独立操作按钮行（避免挤压路径空间）
    // =========================================================================
    const controlsRow = bar.createDiv({ cls: "ffe-controls-row" });
    const leftControls = controlsRow.createDiv({ cls: "ffe-nav-controls" });

    this.createActionIcon(leftControls, "arrow-left", "后退 (Alt+←)", !state.canBack, () => {
      this.callbacks.onBack();
    });
    this.createActionIcon(leftControls, "arrow-right", "前进 (Alt+→)", !state.canForward, () => {
      this.callbacks.onForward();
    });
    this.createActionIcon(leftControls, "arrow-up", "返回上一级 (Alt+↑)", !isFocused, () => {
      this.callbacks.onUp();
    });

    if (isFocused) {
      const rightControls = controlsRow.createDiv({ cls: "ffe-breadcrumb-right" });
      if (typeof state.childCount === "number") {
        rightControls.createSpan({
          cls: "ffe-count-text",
          text: `${state.childCount} 项`,
          attr: { title: `当前目录包含 ${state.childCount} 个直接条目` },
        });
      }
      this.createActionIcon(
        rightControls,
        "x",
        "退出文件夹聚焦（返回根目录）",
        false,
        () => {
          this.callbacks.onResetRoot();
        },
        "ffe-exit-btn"
      );
    }

    // =========================================================================
    // 第二行：仿 Obsidian 原生标题栏的纯文本路径面包屑（独占整行，可横向滑动）
    // =========================================================================
    const trailEl = bar.createDiv({ cls: "ffe-breadcrumb-trail" });
    const segments = buildBreadcrumbSegments(state.currentPath, state.vaultName);

    segments.forEach((seg, index) => {
      const isLast = index === segments.length - 1;
      const isRoot = index === 0;

      if (index > 0) {
        const sep = trailEl.createSpan({ cls: "ffe-breadcrumb-sep", text: "/" });
        sep.setAttribute("aria-hidden", "true");
      }

      // 使用 span[role=button] 避免 Obsidian 主题对原生 <button> 强加灰底与边框阴影
      const segEl = trailEl.createSpan({
        cls: `ffe-breadcrumb-segment${isLast ? " is-current" : ""}`,
        attr: {
          role: isLast ? "text" : "button",
          tabindex: isLast ? "-1" : "0",
          title: isRoot ? `根目录 (${seg.label})` : seg.path,
        },
      });

      if (isRoot) {
        const homeIcon = segEl.createSpan({ cls: "ffe-home-icon" });
        setIcon(homeIcon, "home");
        if (segments.length === 1) {
          segEl.createSpan({ cls: "ffe-segment-label", text: seg.label });
        }
      } else {
        segEl.createSpan({ cls: "ffe-segment-label", text: seg.label });
      }

      if (!isLast) {
        segEl.addEventListener("click", (evt) => {
          evt.stopPropagation();
          this.callbacks.onNavigate(seg.path);
        });
        segEl.addEventListener("keydown", (evt) => {
          if (evt.key === "Enter" || evt.key === " ") {
            evt.preventDefault();
            this.callbacks.onNavigate(seg.path);
          }
        });
      }
    });

    // 支持鼠标垂直滚轮直接转化为横向滚动，长路径浏览更顺手
    trailEl.addEventListener(
      "wheel",
      (evt: WheelEvent) => {
        if (trailEl.scrollWidth <= trailEl.clientWidth) return;
        if (Math.abs(evt.deltaY) > Math.abs(evt.deltaX)) {
          evt.preventDefault();
          trailEl.scrollLeft += evt.deltaY;
        }
      },
      { passive: false }
    );

    // 默认滚动到最右侧以确保当前所在目录名称完整可见
    requestAnimationFrame(() => {
      trailEl.scrollLeft = trailEl.scrollWidth;
    });
  }

  private createActionIcon(
    parent: HTMLElement,
    iconName: string,
    label: string,
    disabled: boolean,
    onClick: () => void,
    extraClass = ""
  ): void {
    const el = parent.createDiv({
      cls: `ffe-icon-btn clickable-icon${disabled ? " is-disabled" : ""}${
        extraClass ? ` ${extraClass}` : ""
      }`,
      attr: {
        role: "button",
        "aria-label": label,
        "aria-disabled": String(disabled),
      },
    });
    setIcon(el, iconName);
    if (!disabled) {
      el.addEventListener("click", (evt) => {
        evt.stopPropagation();
        onClick();
      });
    }
  }

  hide(): void {
    if (this.barEl) {
      this.barEl.style.display = "none";
    }
  }

  destroy(): void {
    const existing = this.containerEl.querySelector(`.${BREADCRUMB_CLASS}`);
    if (existing) {
      existing.remove();
    }
    this.barEl = null;
  }
}

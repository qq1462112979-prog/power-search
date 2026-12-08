import { App, setIcon, WorkspaceLeaf } from "obsidian";
import { GLOBAL_SEARCH_VIEW_TYPE } from "./GlobalSearchView";

const INJECTED_CLASS = "ps-empty-search-action";

interface HotkeyBinding {
  modifiers?: string[];
  key?: string;
}

interface InternalHotkeyManager {
  getHotkeys?: (commandId: string) => HotkeyBinding[] | undefined;
  getDefaultHotkeys?: (commandId: string) => HotkeyBinding[] | undefined;
}

/**
 * 读取用户为全局搜索命令绑定的快捷键字符串（例如 "Ctrl + Shift + F"），
 * 供新标签页按钮右侧的类原生快捷键胶囊展示。
 */
function resolveSearchHotkeyLabel(app: App, overrideNativeSearch: boolean): string {
  const manager = (app as unknown as { hotkeyManager?: InternalHotkeyManager }).hotkeyManager;
  if (!manager) return "";

  const candidateIds = overrideNativeSearch
    ? ["power-search:open-global-search-page", "global-search:open"]
    : ["power-search:open-global-search-page"];

  for (const id of candidateIds) {
    const custom = manager.getHotkeys?.(id);
    const list =
      custom && custom.length > 0 ? custom : manager.getDefaultHotkeys?.(id);
    const first = list?.[0];
    if (first && first.key) {
      const mods = (first.modifiers ?? []).map((m) => {
        if (m === "Mod") return "Ctrl";
        return m;
      });
      const keyLabel = first.key.length === 1 ? first.key.toUpperCase() : first.key;
      return [...mods, keyLabel].join(" + ");
    }
  }

  return "";
}

function isLikelyHotkeyElement(el: Element): boolean {
  // SVGElement（如 <svg>、<path>）的 className 是 SVGAnimatedString 对象而非字符串，必须跳过
  if (!(el instanceof HTMLElement)) return false;
  const cls = (el.getAttribute("class") ?? "").toLowerCase();
  if (
    el.tagName === "KBD" ||
    cls.includes("hotkey") ||
    cls.includes("shortcut") ||
    cls.includes("key")
  ) {
    return true;
  }
  const text = (el.textContent ?? "").trim();
  return /^(Ctrl|Cmd|Alt|Shift|Meta|⌘|⌥|⇧)(\s*\+\s*.+)?$/i.test(text);
}

function hasHotkeyChild(el: HTMLElement): boolean {
  return Array.from(el.querySelectorAll("*")).some((child) => isLikelyHotkeyElement(child));
}

/**
 * 在 Obsidian 新标签页（Empty View）的原生操作列表中注入一个样式完全一致的「全局搜索笔记」按钮：
 * - 运行时深度克隆同级原生按钮 DOM 结构（自动继承 Obsidian 1.9+ 圆角胶囊、左侧图标、文字对齐与任意主题样式）
 * - 点击后带平滑过渡动效，在当前空标签页动态展开切换为独立全局搜索工作区
 */
export class NewTabSearchButtonManager {
  private app: App;
  private isEnabled: () => boolean;
  private isNativeOverrideEnabled: () => boolean;
  private injectedElements = new Set<HTMLElement>();

  constructor(
    app: App,
    isEnabled: () => boolean,
    isNativeOverrideEnabled: () => boolean
  ) {
    this.app = app;
    this.isEnabled = isEnabled;
    this.isNativeOverrideEnabled = isNativeOverrideEnabled;
  }

  refreshAll(): void {
    if (!this.isEnabled()) {
      this.cleanup();
      return;
    }

    const leaves = this.app.workspace.getLeavesOfType("empty");
    for (const leaf of leaves) {
      this.injectIntoLeaf(leaf);
    }
  }

  cleanup(): void {
    for (const el of this.injectedElements) {
      el.remove();
    }
    this.injectedElements.clear();
  }

  private injectIntoLeaf(leaf: WorkspaceLeaf): void {
    const containerEl = leaf.view?.containerEl;
    if (!containerEl) return;

    const actionList = containerEl.querySelector<HTMLElement>(".empty-state-action-list");
    if (!actionList) return;

    // 避免重复注入
    if (actionList.querySelector(`.${INJECTED_CLASS}`)) {
      return;
    }

    const siblings = Array.from(actionList.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && !el.classList.contains(INJECTED_CLASS)
    );

    const hotkeyLabel = resolveSearchHotkeyLabel(this.app, this.isNativeOverrideEnabled());
    const actionEl = this.createMatchingActionElement(siblings, hotkeyLabel);

    const activate = async (evt: Event) => {
      evt.preventDefault();
      evt.stopPropagation();

      const emptyStateContainer = containerEl.querySelector<HTMLElement>(".empty-state-container");
      if (emptyStateContainer) {
        emptyStateContainer.addClass("ps-empty-expanding");
        await new Promise<void>((resolve) => window.setTimeout(resolve, 110));
      }

      await leaf.setViewState({
        type: GLOBAL_SEARCH_VIEW_TYPE,
        active: true,
        state: { query: "" },
      });
    };

    actionEl.addEventListener("click", (evt) => {
      void activate(evt);
    });
    actionEl.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" || evt.key === " ") {
        void activate(evt);
      }
    });

    // 插入到倒数第二项位置（通常位于「打开文件」下方、「打开网页浏览器/关闭」上方）
    if (siblings.length >= 2) {
      actionList.insertBefore(actionEl, siblings[siblings.length - 1]);
    } else {
      actionList.appendChild(actionEl);
    }

    this.injectedElements.add(actionEl);
  }

  /**
   * 克隆同级原生按钮结构，精准替换图标、标题和可选快捷键胶囊，保证 100% 像素级原生一致
   */
  private createMatchingActionElement(siblings: HTMLElement[], hotkeyLabel: string): HTMLElement {
    try {
      // 优先挑选带快捷键胶囊的同级按钮做模板（如需展示快捷键）；否则挑无快捷键的同级按钮
      const templateWithHotkey = siblings.find((el) => hasHotkeyChild(el));
      const templateWithoutHotkey = siblings.find((el) => !hasHotkeyChild(el));
      const template = hotkeyLabel
        ? templateWithHotkey ?? siblings[0]
        : templateWithoutHotkey ?? templateWithHotkey ?? siblings[0];

      if (!template) {
        return this.createFallbackActionElement();
      }

      const clone = template.cloneNode(true) as HTMLElement;
      clone.removeAttribute("id");
      clone.classList.add(INJECTED_CLASS);
      clone.setAttribute("aria-label", "全局搜索笔记");

      // 情况 A：旧版纯文本 .empty-state-action（无子元素）
      if (clone.children.length === 0) {
        clone.textContent = "全局搜索笔记";
        return clone;
      }

      // 情况 B：Obsidian 1.9+ 带图标/标签/快捷键胶囊的复合按钮结构
      // 1. 替换图标为 lucide search
      const existingSvg = clone.querySelector("svg");
      if (existingSvg) {
        const tempHost = document.createElement("span");
        setIcon(tempHost, "search");
        const nextSvg = tempHost.querySelector("svg");
        if (nextSvg) {
          const prevClass = existingSvg.getAttribute("class");
          if (prevClass) {
            nextSvg.setAttribute("class", prevClass);
          }
          existingSvg.replaceWith(nextSvg);
        }
      }

      // 2. 处理快捷键元素（更新或移除）
      const htmlDescendants = Array.from(clone.querySelectorAll("*")).filter(
        (el): el is HTMLElement => el instanceof HTMLElement
      );
      const hotkeyEl = htmlDescendants.find((el) => isLikelyHotkeyElement(el));
      if (hotkeyEl) {
        if (hotkeyLabel) {
          hotkeyEl.textContent = hotkeyLabel;
        } else {
          hotkeyEl.remove();
        }
      }

      // 3. 替换文字标签（优先直接定位非图标、非快捷键的子元素或纯文本节点）
      let replacedTitle = false;
      const directChildren = Array.from(clone.children).filter(
        (el): el is HTMLElement => el instanceof HTMLElement
      );
      for (const child of directChildren) {
        if (child === hotkeyEl) continue;
        if (child.querySelector("svg")) continue;
        if (child.textContent && child.textContent.trim().length > 0) {
          child.textContent = "全局搜索笔记";
          replacedTitle = true;
          break;
        }
      }

      if (!replacedTitle) {
        for (const node of Array.from(clone.childNodes)) {
          if (node.nodeType === Node.TEXT_NODE && node.textContent && node.textContent.trim()) {
            node.textContent = "全局搜索笔记";
            replacedTitle = true;
            break;
          }
        }
      }

      if (!replacedTitle) {
        const labelSpan = document.createElement("span");
        labelSpan.textContent = "全局搜索笔记";
        if (hotkeyEl && hotkeyEl.parentElement === clone) {
          clone.insertBefore(labelSpan, hotkeyEl);
        } else {
          clone.appendChild(labelSpan);
        }
      }

      return clone;
    } catch {
      return this.createFallbackActionElement();
    }
  }

  private createFallbackActionElement(): HTMLElement {
    const fallback = document.createElement("div");
    fallback.className = `empty-state-action ${INJECTED_CLASS}`;
    fallback.setAttribute("role", "button");
    fallback.setAttribute("tabindex", "0");
    fallback.textContent = "全局搜索笔记";
    return fallback;
  }
}

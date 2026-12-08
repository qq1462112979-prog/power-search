import { Menu, Notice, Plugin, setIcon, TAbstractFile, TFile, TFolder } from "obsidian";
import { ExplorerBreadcrumbBar } from "./breadcrumb";
import {
  findDeepestVisibleCollapsedAncestor,
  getAncestorPaths,
  getItemVisibility,
  getParentPath,
  ItemVisibility,
  NavigationHistory,
  normalizeVaultPath,
} from "./pathUtils";
import {
  DEFAULT_SETTINGS,
  FolderFocusExplorerSettings,
  FolderFocusExplorerSettingTab,
} from "./settings";
import { FileExplorerItem, FileExplorerLeaf } from "./types";

const FOCUS_BUTTON_CLASS = "ffe-focus-toolbar-btn";
const ROOT_ACTIVE_CLASS = "ffe-focus-active";
const HIDE_HEADER_CLASS = "ffe-hide-focused-header";
const ACTIVE_ANCESTOR_CLASS = "ffe-active-ancestor-highlight";

const ITEM_CLASSES = [
  "ffe-item-hidden",
  "ffe-item-ancestor",
  "ffe-item-focused",
  "ffe-item-descendant",
] as const;

export default class FolderFocusExplorerPlugin extends Plugin {
  settings: FolderFocusExplorerSettings = DEFAULT_SETTINGS;

  /** 当前聚焦路径，空字符串 "" 表示根目录（未聚焦） */
  private currentFocusPath = "";
  private history = new NavigationHistory(100);

  /** 记录已绑定事件与面包屑实例的文件列表容器，避免 layout-change 重复绑定泄漏 */
  private boundContainers = new WeakSet<HTMLElement>();
  private breadcrumbs = new WeakMap<HTMLElement, ExplorerBreadcrumbBar>();
  private collapseObservers: MutationObserver[] = [];
  private refreshTimer: number | null = null;
  private ancestorHighlightTimer: number | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new FolderFocusExplorerSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(() => {
      this.attachToExplorers();
      this.refreshAllExplorers();
    });

    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.attachToExplorers();
        this.scheduleRefresh(50);
      })
    );

    // 监听右键菜单（文件夹 + 文件）
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
        this.populateContextMenu(menu, file);
      })
    );

    // 打开文件 / 切换标签页时同步折叠祖先高亮，并可选自动跟随聚焦
    this.registerEvent(
      this.app.workspace.on("file-open", (file: TFile | null) => {
        this.scheduleAncestorHighlight(30);
        if (!file || !this.currentFocusPath || !this.settings.autofocusOnFileOpen) return;
        const visibility = getItemVisibility(this.currentFocusPath, file.path);
        if (visibility === ItemVisibility.Hidden) {
          const parentPath = getParentPath(file.path);
          this.navigateTo(parentPath);
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.scheduleAncestorHighlight(30);
      })
    );

    // 同步 Vault 文件/文件夹的增删改，防止聚焦视图出现空白或过期路径
    this.registerEvent(
      this.app.vault.on("create", () => {
        if (this.currentFocusPath) {
          this.scheduleRefresh(80);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
        const normalizedOld = normalizeVaultPath(oldPath);
        const normalizedNew = normalizeVaultPath(file.path);
        this.history.syncRename(normalizedOld, normalizedNew);

        if (this.currentFocusPath) {
          if (this.currentFocusPath === normalizedOld) {
            this.currentFocusPath = normalizedNew;
          } else if (this.currentFocusPath.startsWith(`${normalizedOld}/`)) {
            this.currentFocusPath = `${normalizedNew}${this.currentFocusPath.slice(
              normalizedOld.length
            )}`;
          }
          this.scheduleRefresh(80);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file: TAbstractFile) => {
        const deletedPath = normalizeVaultPath(file.path);
        const nextPath = this.history.syncDelete(deletedPath);
        if (
          this.currentFocusPath &&
          (this.currentFocusPath === deletedPath ||
            this.currentFocusPath.startsWith(`${deletedPath}/`))
        ) {
          this.currentFocusPath = this.findNearestExistingFolder(nextPath);
          this.scheduleRefresh(60);
        } else if (this.currentFocusPath) {
          this.scheduleRefresh(80);
        }
      })
    );

    this.registerCommands();
  }

  onunload(): void {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.ancestorHighlightTimer !== null) {
      window.clearTimeout(this.ancestorHighlightTimer);
      this.ancestorHighlightTimer = null;
    }

    for (const observer of this.collapseObservers) {
      observer.disconnect();
    }
    this.collapseObservers = [];

    const explorers = this.getFileExplorers();
    for (const explorer of explorers) {
      const container = explorer.view.containerEl;
      this.clearExplorerStyles(explorer);
      this.clearAncestorHighlights(explorer);
      this.breadcrumbs.get(container)?.destroy();
      container.querySelector(`.${FOCUS_BUTTON_CLASS}`)?.remove();
    }
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private getFileExplorers(): FileExplorerLeaf[] {
    return this.app.workspace.getLeavesOfType("file-explorer") as FileExplorerLeaf[];
  }

  private scheduleRefresh(delayMs: number): void {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      this.refreshAllExplorers();
    }, delayMs);
  }

  private scheduleAncestorHighlight(delayMs: number): void {
    if (this.ancestorHighlightTimer !== null) {
      window.clearTimeout(this.ancestorHighlightTimer);
    }
    this.ancestorHighlightTimer = window.setTimeout(() => {
      this.ancestorHighlightTimer = null;
      this.updateActiveAncestorHighlight();
    }, delayMs);
  }

  private attachToExplorers(): void {
    const explorers = this.getFileExplorers();
    for (const explorer of explorers) {
      const container = explorer.view.containerEl;

      if (!this.breadcrumbs.has(container)) {
        const bar = new ExplorerBreadcrumbBar(container, {
          onNavigate: (path) => this.navigateTo(path),
          onBack: () => this.goBack(),
          onForward: () => this.goForward(),
          onUp: () => this.goUp(),
          onResetRoot: () => this.navigateTo(""),
        });
        this.breadcrumbs.set(container, bar);
      }

      if (!this.boundContainers.has(container)) {
        this.boundContainers.add(container);
        this.bindExplorerInteractions(container);
        this.observeFolderCollapse(container);
      }

      this.syncSingleToolbarButton(explorer);
    }
  }

  private bindExplorerInteractions(container: HTMLElement): void {
    // 核心交互：双击文件夹条目直接钻入该子目录，同时保留原生单击展开/折叠
    this.registerDomEvent(container, "dblclick", (evt: MouseEvent) => {
      if (!this.settings.doubleClickToFocus) return;

      const target = evt.target as HTMLElement | null;
      if (!target) return;

      // 忽略重命名输入框等可编辑区域
      if (target.closest("input, textarea, [contenteditable='true']")) {
        return;
      }

      // 若点击的是折叠箭头且开启防误触，放行原生折叠行为
      if (
        this.settings.ignoreCollapseIconOnDblClick &&
        target.closest(".collapse-icon, .nav-folder-collapse-indicator")
      ) {
        return;
      }

      const folderTitleEl = target.closest(
        ".nav-folder-title, .tree-item-self.nav-folder-title"
      ) as HTMLElement | null;
      if (!folderTitleEl) return;

      const folderPath = normalizeVaultPath(folderTitleEl.dataset?.path);
      if (!folderPath) return;

      const abstractFile = this.app.vault.getAbstractFileByPath(folderPath);
      if (!(abstractFile instanceof TFolder)) return;

      evt.preventDefault();
      evt.stopPropagation();

      this.navigateTo(folderPath);
    });

    // 类资源管理器快捷键导航：Alt+← / Alt+→ / Alt+↑ / Esc
    this.registerDomEvent(container, "keydown", (evt: KeyboardEvent) => {
      if (!this.settings.enableKeyboardNavigation) return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && activeEl.matches("input, textarea, [contenteditable='true']")) {
        return;
      }

      if (evt.altKey && evt.key === "ArrowLeft") {
        evt.preventDefault();
        this.goBack();
      } else if (evt.altKey && evt.key === "ArrowRight") {
        evt.preventDefault();
        this.goForward();
      } else if (evt.altKey && evt.key === "ArrowUp") {
        evt.preventDefault();
        this.goUp();
      } else if (evt.key === "Escape" && this.currentFocusPath) {
        evt.preventDefault();
        this.navigateTo("");
      }
    });
  }

  /**
   * 导航到指定文件夹路径（"" 代表退出聚焦回到根目录）
   */
  navigateTo(rawPath: string, recordHistory = true): void {
    const normalized = normalizeVaultPath(rawPath);

    if (normalized) {
      const target = this.app.vault.getAbstractFileByPath(normalized);
      if (!(target instanceof TFolder)) {
        new Notice(`找不到文件夹：${normalized}`);
        return;
      }
    }

    this.currentFocusPath = normalized;
    if (recordHistory) {
      this.history.push(normalized);
    }

    this.refreshAllExplorers();
  }

  goBack(): void {
    const prev = this.history.back();
    if (prev === null) return;
    this.currentFocusPath = this.findNearestExistingFolder(prev);
    this.refreshAllExplorers();
  }

  goForward(): void {
    const next = this.history.forward();
    if (next === null) return;
    this.currentFocusPath = this.findNearestExistingFolder(next);
    this.refreshAllExplorers();
  }

  goUp(): void {
    if (!this.currentFocusPath) return;
    const parent = getParentPath(this.currentFocusPath);
    this.navigateTo(parent);
  }

  private findNearestExistingFolder(path: string): string {
    let cursor = normalizeVaultPath(path);
    while (cursor) {
      const entry = this.app.vault.getAbstractFileByPath(cursor);
      if (entry instanceof TFolder) {
        return cursor;
      }
      cursor = getParentPath(cursor);
    }
    return "";
  }

  /**
   * 确保某个文件夹在原生 file-explorer 中处于展开状态，
   * 解决“双击时前两次单击可能把目录折叠”以及“深层目录未展开导致空白”的问题
   */
  private ensureItemExpanded(item: FileExplorerItem | undefined): void {
    if (!item) return;
    if (typeof item.setCollapsed === "function") {
      if (item.collapsed) {
        item.setCollapsed(false);
      }
    } else if (item.collapsed) {
      item.collapsed = false;
      item.el?.classList.remove("is-collapsed");
    }
  }

  refreshAllExplorers(): void {
    const explorers = this.getFileExplorers();
    const focusPath = this.currentFocusPath;
    const isFocused = focusPath.length > 0;

    // 统计当前聚焦目录的直接子条目数量（用于面包屑右侧角标）
    let childCount: number | undefined;
    if (isFocused) {
      const folder = this.app.vault.getAbstractFileByPath(focusPath);
      if (folder instanceof TFolder) {
        childCount = folder.children.length;
      }
    }

    for (const explorer of explorers) {
      const container = explorer.view.containerEl;
      const fileItems = explorer.view.fileItems;

      if (!isFocused) {
        this.clearExplorerStyles(explorer);
      } else {
        container.classList.add(ROOT_ACTIVE_CLASS);
        container.classList.toggle(HIDE_HEADER_CLASS, this.settings.hideFocusedFolderHeader);

        // 先强制展开祖先路径和当前聚焦目录，保证子节点已挂载并可见
        if (fileItems) {
          const ancestors = getAncestorPaths(focusPath);
          for (const ancestorPath of ancestors) {
            this.ensureItemExpanded(fileItems[ancestorPath || "/"] ?? fileItems[ancestorPath]);
          }
          this.ensureItemExpanded(fileItems[focusPath]);

          // 为所有条目应用精确的可见性类
          for (const key of Object.keys(fileItems)) {
            const item = fileItems[key];
            if (!item?.el) continue;

            item.el.classList.remove(...ITEM_CLASSES);
            const visibility = getItemVisibility(focusPath, key);

            switch (visibility) {
              case ItemVisibility.Hidden:
                item.el.classList.add("ffe-item-hidden");
                break;
              case ItemVisibility.Ancestor:
                item.el.classList.add("ffe-item-ancestor");
                break;
              case ItemVisibility.Focused:
                item.el.classList.add("ffe-item-focused");
                break;
              case ItemVisibility.Descendant:
                item.el.classList.add("ffe-item-descendant");
                break;
            }
          }
        }

        // 将文件列表滚动回顶部
        const scrollArea = container.querySelector(".nav-files-container");
        if (scrollArea) {
          scrollArea.scrollTop = 0;
        }
      }

      // 更新顶部面包屑路径栏
      const breadcrumb = this.breadcrumbs.get(container);
      breadcrumb?.render({
        currentPath: focusPath,
        vaultName: this.app.vault.getName(),
        canBack: this.history.canBack,
        canForward: this.history.canForward,
        alwaysShow: this.settings.alwaysShowBreadcrumb,
        childCount,
      });

      // 更新顶部工具栏聚焦按钮图标
      this.updateToolbarButtonState(container, isFocused);
    }

    // 同步折叠态下当前打开笔记的唯一可见祖先高亮
    this.updateActiveAncestorHighlight();
  }

  /**
   * 监听文件列表 DOM 的折叠状态变化（涵盖手动点击、快捷键和顶部“一键折叠全部”按钮）
   */
  private observeFolderCollapse(container: HTMLElement): void {
    const filesContainer = container.querySelector(".nav-files-container") ?? container;
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === "attributes" && m.attributeName === "class") {
          const el = m.target as HTMLElement;
          if (el.classList.contains("nav-folder") || el.classList.contains("tree-item")) {
            this.scheduleAncestorHighlight(25);
            return;
          }
        }
      }
    });

    observer.observe(filesContainer, {
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });
    this.collapseObservers.push(observer);
  }

  private clearAncestorHighlights(explorer: FileExplorerLeaf): void {
    const container = explorer.view.containerEl;
    container.querySelectorAll(`.${ACTIVE_ANCESTOR_CLASS}`).forEach((el) => {
      el.classList.remove(ACTIVE_ANCESTOR_CLASS);
    });
  }

  /**
   * 仅高亮当前活动笔记路径中“最深可见的折叠文件夹”：
   * - 笔记直接可见（所有上级均展开）时不额外高亮文件夹
   * - 折叠任意一层时，仅高亮肉眼可见的那一个父级文件夹，绝不同时高亮多个上级
   */
  updateActiveAncestorHighlight(): void {
    const explorers = this.getFileExplorers();
    const activeFile = this.app.workspace.getActiveFile();
    const enabled = this.settings.highlightCollapsedActiveAncestor;

    for (const explorer of explorers) {
      this.clearAncestorHighlights(explorer);
      if (!enabled || !activeFile) continue;

      const fileItems = explorer.view.fileItems;
      if (!fileItems) continue;

      const targetFolderPath = findDeepestVisibleCollapsedAncestor(
        activeFile.path,
        this.currentFocusPath,
        (folderPath) => {
          const item = fileItems[folderPath];
          if (!item) return false;
          return Boolean(item.collapsed || item.el?.classList.contains("is-collapsed"));
        }
      );

      if (!targetFolderPath) continue;

      const targetItem = fileItems[targetFolderPath];
      const titleEl =
        targetItem?.selfEl ??
        targetItem?.titleEl ??
        (targetItem?.el?.querySelector(":scope > .nav-folder-title, :scope > .tree-item-self") as
          | HTMLElement
          | null);

      if (titleEl) {
        titleEl.classList.add(ACTIVE_ANCESTOR_CLASS);
      }
    }
  }

  private clearExplorerStyles(explorer: FileExplorerLeaf): void {
    const container = explorer.view.containerEl;
    container.classList.remove(ROOT_ACTIVE_CLASS, HIDE_HEADER_CLASS);

    const fileItems = explorer.view.fileItems;
    if (!fileItems) return;

    for (const key of Object.keys(fileItems)) {
      const item = fileItems[key];
      item?.el?.classList.remove(...ITEM_CLASSES);
    }
  }

  syncToolbarButtons(): void {
    const explorers = this.getFileExplorers();
    for (const explorer of explorers) {
      this.syncSingleToolbarButton(explorer);
    }
  }

  private syncSingleToolbarButton(explorer: FileExplorerLeaf): void {
    const container = explorer.view.containerEl;
    const existing = container.querySelector(`.${FOCUS_BUTTON_CLASS}`);

    if (!this.settings.showToolbarFocusButton) {
      existing?.remove();
      return;
    }

    if (existing) {
      this.updateToolbarButtonState(container, this.currentFocusPath.length > 0);
      return;
    }

    const navButtons = container.querySelector(".nav-buttons-container");
    if (!navButtons) return;

    const btn = document.createElement("div");
    btn.className = `nav-action-button clickable-icon ${FOCUS_BUTTON_CLASS}`;
    this.registerDomEvent(btn, "click", () => {
      if (this.currentFocusPath) {
        this.navigateTo("");
        return;
      }
      const activeFile = this.app.workspace.getActiveFile();
      if (!activeFile) {
        new Notice("当前没有打开的笔记，可双击任意文件夹进入聚焦。");
        return;
      }
      const parentPath = getParentPath(activeFile.path);
      if (!parentPath) {
        new Notice("当前笔记已位于根目录。");
        return;
      }
      this.navigateTo(parentPath);
    });

    navButtons.appendChild(btn);
    this.updateToolbarButtonState(container, this.currentFocusPath.length > 0);
  }

  private updateToolbarButtonState(container: HTMLElement, isFocused: boolean): void {
    const btn = container.querySelector(`.${FOCUS_BUTTON_CLASS}`) as HTMLElement | null;
    if (!btn) return;
    setIcon(btn, isFocused ? "folder-output" : "folder-search");
    btn.classList.toggle("is-active", isFocused);
    btn.setAttribute(
      "aria-label",
      isFocused ? `退出文件夹聚焦（当前：${this.currentFocusPath}）` : "聚焦到当前笔记所在文件夹"
    );
  }

  private populateContextMenu(menu: Menu, file: TAbstractFile): void {
    if (file instanceof TFolder) {
      const normalized = normalizeVaultPath(file.path);
      const isSame = this.currentFocusPath === normalized;
      menu.addItem((item) => {
        item
          .setTitle(isSame ? "退出当前文件夹聚焦" : "进入此文件夹聚焦")
          .setIcon(isSame ? "folder-output" : "folder-open")
          .onClick(() => {
            this.navigateTo(isSame ? "" : normalized);
          });
      });
    } else if (file instanceof TFile && this.settings.showFileContextMenu) {
      const parentPath = getParentPath(file.path);
      if (!parentPath) return;
      const isSame = this.currentFocusPath === parentPath;
      menu.addItem((item) => {
        item
          .setTitle(isSame ? "退出当前文件夹聚焦" : "聚焦到此文件所在文件夹")
          .setIcon(isSame ? "folder-output" : "folder-open")
          .onClick(() => {
            this.navigateTo(isSame ? "" : parentPath);
          });
      });
    }
  }

  private registerCommands(): void {
    this.addCommand({
      id: "focus-active-file-folder",
      name: "聚焦到当前笔记所在文件夹",
      checkCallback: (checking) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile) return false;
        const parentPath = getParentPath(activeFile.path);
        if (!parentPath) return false;
        if (!checking) {
          this.navigateTo(parentPath);
        }
        return true;
      },
    });

    this.addCommand({
      id: "unfocus-folder",
      name: "退出文件夹聚焦（返回根目录）",
      checkCallback: (checking) => {
        if (!this.currentFocusPath) return false;
        if (!checking) {
          this.navigateTo("");
        }
        return true;
      },
    });

    this.addCommand({
      id: "navigate-parent-folder",
      name: "返回上一级文件夹",
      checkCallback: (checking) => {
        if (!this.currentFocusPath) return false;
        if (!checking) {
          this.goUp();
        }
        return true;
      },
    });

    this.addCommand({
      id: "navigate-back",
      name: "文件夹导航：后退",
      checkCallback: (checking) => {
        if (!this.history.canBack) return false;
        if (!checking) {
          this.goBack();
        }
        return true;
      },
    });

    this.addCommand({
      id: "navigate-forward",
      name: "文件夹导航：前进",
      checkCallback: (checking) => {
        if (!this.history.canForward) return false;
        if (!checking) {
          this.goForward();
        }
        return true;
      },
    });
  }
}

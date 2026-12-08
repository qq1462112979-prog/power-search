import { App } from "obsidian";

interface GlobalSearchPluginInstance {
  openGlobalSearch?: (query?: string) => void;
}

interface SwitcherPluginInstance {
  open?: () => void;
  openQuickSwitcher?: () => void;
  modal?: {
    open?: () => void;
  };
}

interface InternalPluginEntry<T = unknown> {
  enabled?: boolean;
  instance?: T;
}

interface ObsidianCommandEntry {
  id: string;
  callback?: () => unknown;
  checkCallback?: (checking: boolean) => boolean | void;
}

interface InternalApp {
  internalPlugins?: {
    getPluginById?: <T = unknown>(id: string) => InternalPluginEntry<T> | undefined;
  };
  commands?: {
    commands?: Record<string, ObsidianCommandEntry>;
  };
}

export interface NativeOverrideOptions {
  search: boolean;
  switcher: boolean;
}

/**
 * 彻底接管 Obsidian 原生全局搜索与原生快速切换入口：
 * [全局搜索]
 * 1. 拦截核心插件 global-search.instance.openGlobalSearch（覆盖点击 #tag、标签面板、
 *    Frontmatter tags 胶囊、属性搜索、文件夹右键「在文件夹中搜索」、编辑器右键「在所有文件中搜索」、
 *    以及左侧 Ribbon 原生搜索图标）
 * 2. 拦截原生命令 global-search:open（覆盖原生 Ctrl+Shift+F 与命令面板搜索）
 * 3. 拦截左侧栏原生搜索标签页头（.workspace-tab-header[data-type="search"]）的点击
 * 4. 若用户关闭了核心 global-search 插件，提供 DOM 级标签点击兜底接管
 *
 * [快速切换]
 * 5. 拦截原生命令 switcher:open（覆盖原生 Ctrl+O、命令面板、空白页「前往文件」按钮等）
 * 6. 拦截核心插件 switcher.instance.open / openQuickSwitcher / modal.open（覆盖左侧 Ribbon 图标等直接实例调用）
 *
 * 7. 在 uninstall / onunload 时 100% 无损恢复所有原生方法与回调
 */
export class NativeSearchOverrideManager {
  private app: App;
  private onOpenSearch: (query: string) => void;
  private onOpenSwitcher: () => void;
  private getEditorSelection: () => string;

  private searchActive = false;
  private switcherActive = false;

  private patchedSearchInstance: GlobalSearchPluginInstance | null = null;
  private originalOpenGlobalSearch: ((query?: string) => void) | null = null;

  private patchedSearchCommand: ObsidianCommandEntry | null = null;
  private originalSearchCmdCallback: (() => unknown) | undefined;
  private originalSearchCmdCheckCallback: ((checking: boolean) => boolean | void) | undefined;

  private patchedSwitcherInstance: SwitcherPluginInstance | null = null;
  private originalSwitcherOpen: (() => void) | null = null;
  private originalSwitcherOpenQuick: (() => void) | null = null;
  private patchedSwitcherModal: { open?: () => void } | null = null;
  private originalSwitcherModalOpen: (() => void) | null = null;

  private patchedSwitcherCommand: ObsidianCommandEntry | null = null;
  private originalSwitcherCmdCallback: (() => unknown) | undefined;
  private originalSwitcherCmdCheckCallback: ((checking: boolean) => boolean | void) | undefined;

  private captureClickHandler: ((evt: MouseEvent) => void) | null = null;

  constructor(
    app: App,
    onOpenSearch: (query: string) => void,
    onOpenSwitcher: () => void,
    getEditorSelection: () => string
  ) {
    this.app = app;
    this.onOpenSearch = onOpenSearch;
    this.onOpenSwitcher = onOpenSwitcher;
    this.getEditorSelection = getEditorSelection;
  }

  /**
   * 检查核心 global-search 插件是否启用（用于决定是否需要额外创建 Ribbon 图标）
   */
  isCoreGlobalSearchEnabled(): boolean {
    const internal = (this.app as unknown as InternalApp).internalPlugins?.getPluginById?.(
      "global-search"
    );
    return Boolean(internal?.enabled);
  }

  /**
   * 按开关同步启用或卸载接管逻辑（幂等，可安全重复调用）
   */
  sync(options: NativeOverrideOptions): void {
    if (options.search) {
      this.searchActive = true;
      this.patchSearchPlugin();
      this.patchSearchCommand();
      this.installDomInterceptors();
    } else {
      this.uninstallSearch();
    }

    if (options.switcher) {
      this.switcherActive = true;
      this.patchSwitcherPlugin();
      this.patchSwitcherCommand();
    } else {
      this.uninstallSwitcher();
    }
  }

  uninstall(): void {
    this.uninstallSearch();
    this.uninstallSwitcher();
  }

  private uninstallSearch(): void {
    this.searchActive = false;

    if (this.patchedSearchInstance && this.originalOpenGlobalSearch) {
      this.patchedSearchInstance.openGlobalSearch = this.originalOpenGlobalSearch;
    }
    this.patchedSearchInstance = null;
    this.originalOpenGlobalSearch = null;

    if (this.patchedSearchCommand) {
      if (this.originalSearchCmdCallback !== undefined) {
        this.patchedSearchCommand.callback = this.originalSearchCmdCallback;
      }
      if (this.originalSearchCmdCheckCallback !== undefined) {
        this.patchedSearchCommand.checkCallback = this.originalSearchCmdCheckCallback;
      }
    }
    this.patchedSearchCommand = null;
    this.originalSearchCmdCallback = undefined;
    this.originalSearchCmdCheckCallback = undefined;

    if (this.captureClickHandler) {
      document.removeEventListener("click", this.captureClickHandler, true);
      this.captureClickHandler = null;
    }
  }

  private uninstallSwitcher(): void {
    this.switcherActive = false;

    if (this.patchedSwitcherInstance) {
      if (this.originalSwitcherOpen) {
        this.patchedSwitcherInstance.open = this.originalSwitcherOpen;
      }
      if (this.originalSwitcherOpenQuick) {
        this.patchedSwitcherInstance.openQuickSwitcher = this.originalSwitcherOpenQuick;
      }
    }
    this.patchedSwitcherInstance = null;
    this.originalSwitcherOpen = null;
    this.originalSwitcherOpenQuick = null;

    if (this.patchedSwitcherModal && this.originalSwitcherModalOpen) {
      this.patchedSwitcherModal.open = this.originalSwitcherModalOpen;
    }
    this.patchedSwitcherModal = null;
    this.originalSwitcherModalOpen = null;

    if (this.patchedSwitcherCommand) {
      if (this.originalSwitcherCmdCallback !== undefined) {
        this.patchedSwitcherCommand.callback = this.originalSwitcherCmdCallback;
      }
      if (this.originalSwitcherCmdCheckCallback !== undefined) {
        this.patchedSwitcherCommand.checkCallback = this.originalSwitcherCmdCheckCallback;
      }
    }
    this.patchedSwitcherCommand = null;
    this.originalSwitcherCmdCallback = undefined;
    this.originalSwitcherCmdCheckCallback = undefined;
  }

  private patchSearchPlugin(): void {
    const internal = (this.app as unknown as InternalApp).internalPlugins?.getPluginById?.<GlobalSearchPluginInstance>(
      "global-search"
    );
    const instance = internal?.enabled ? internal.instance : undefined;

    if (!instance || typeof instance.openGlobalSearch !== "function") {
      if (this.patchedSearchInstance && this.originalOpenGlobalSearch) {
        this.patchedSearchInstance.openGlobalSearch = this.originalOpenGlobalSearch;
      }
      this.patchedSearchInstance = null;
      this.originalOpenGlobalSearch = null;
      return;
    }

    if (this.patchedSearchInstance === instance) {
      return;
    }

    if (this.patchedSearchInstance && this.originalOpenGlobalSearch) {
      this.patchedSearchInstance.openGlobalSearch = this.originalOpenGlobalSearch;
    }

    this.patchedSearchInstance = instance;
    this.originalOpenGlobalSearch = instance.openGlobalSearch.bind(instance);

    instance.openGlobalSearch = (query?: string) => {
      if (!this.searchActive) {
        this.originalOpenGlobalSearch?.(query);
        return;
      }
      this.onOpenSearch(typeof query === "string" ? query : "");
    };
  }

  private patchSearchCommand(): void {
    const cmd = (this.app as unknown as InternalApp).commands?.commands?.["global-search:open"];
    if (!cmd || this.patchedSearchCommand === cmd) return;

    this.patchedSearchCommand = cmd;
    this.originalSearchCmdCallback = cmd.callback;
    this.originalSearchCmdCheckCallback = cmd.checkCallback;

    if (typeof cmd.callback === "function") {
      cmd.callback = () => {
        if (!this.searchActive) {
          return this.originalSearchCmdCallback?.();
        }
        this.onOpenSearch(this.getEditorSelection());
      };
    } else if (typeof cmd.checkCallback === "function") {
      cmd.checkCallback = (checking: boolean) => {
        if (!this.searchActive) {
          return this.originalSearchCmdCheckCallback?.(checking);
        }
        if (checking) return true;
        this.onOpenSearch(this.getEditorSelection());
        return true;
      };
    }
  }

  private patchSwitcherPlugin(): void {
    const internal = (this.app as unknown as InternalApp).internalPlugins?.getPluginById?.<SwitcherPluginInstance>(
      "switcher"
    );
    const instance = internal?.enabled ? internal.instance : undefined;

    if (!instance) {
      if (this.patchedSwitcherInstance) {
        if (this.originalSwitcherOpen) {
          this.patchedSwitcherInstance.open = this.originalSwitcherOpen;
        }
        if (this.originalSwitcherOpenQuick) {
          this.patchedSwitcherInstance.openQuickSwitcher = this.originalSwitcherOpenQuick;
        }
      }
      this.patchedSwitcherInstance = null;
      this.originalSwitcherOpen = null;
      this.originalSwitcherOpenQuick = null;
      if (this.patchedSwitcherModal && this.originalSwitcherModalOpen) {
        this.patchedSwitcherModal.open = this.originalSwitcherModalOpen;
      }
      this.patchedSwitcherModal = null;
      this.originalSwitcherModalOpen = null;
      return;
    }

    if (this.patchedSwitcherInstance !== instance) {
      if (this.patchedSwitcherInstance) {
        if (this.originalSwitcherOpen) {
          this.patchedSwitcherInstance.open = this.originalSwitcherOpen;
        }
        if (this.originalSwitcherOpenQuick) {
          this.patchedSwitcherInstance.openQuickSwitcher = this.originalSwitcherOpenQuick;
        }
      }

      this.patchedSwitcherInstance = instance;
      this.originalSwitcherOpen = null;
      this.originalSwitcherOpenQuick = null;

      if (typeof instance.open === "function") {
        this.originalSwitcherOpen = instance.open.bind(instance);
        instance.open = () => {
          if (!this.switcherActive) {
            this.originalSwitcherOpen?.();
            return;
          }
          this.onOpenSwitcher();
        };
      }

      if (typeof instance.openQuickSwitcher === "function") {
        this.originalSwitcherOpenQuick = instance.openQuickSwitcher.bind(instance);
        instance.openQuickSwitcher = () => {
          if (!this.switcherActive) {
            this.originalSwitcherOpenQuick?.();
            return;
          }
          this.onOpenSwitcher();
        };
      }
    }

    // 兜底：部分版本中核心 switcher 实例通过单例 modal.open() 启动
    const modal = instance.modal;
    if (modal && typeof modal.open === "function" && this.patchedSwitcherModal !== modal) {
      if (this.patchedSwitcherModal && this.originalSwitcherModalOpen) {
        this.patchedSwitcherModal.open = this.originalSwitcherModalOpen;
      }
      this.patchedSwitcherModal = modal;
      this.originalSwitcherModalOpen = modal.open.bind(modal);
      modal.open = () => {
        if (!this.switcherActive) {
          this.originalSwitcherModalOpen?.();
          return;
        }
        this.onOpenSwitcher();
      };
    }
  }

  private patchSwitcherCommand(): void {
    const cmd = (this.app as unknown as InternalApp).commands?.commands?.["switcher:open"];
    if (!cmd || this.patchedSwitcherCommand === cmd) return;

    this.patchedSwitcherCommand = cmd;
    this.originalSwitcherCmdCallback = cmd.callback;
    this.originalSwitcherCmdCheckCallback = cmd.checkCallback;

    if (typeof cmd.callback === "function") {
      cmd.callback = () => {
        if (!this.switcherActive) {
          return this.originalSwitcherCmdCallback?.();
        }
        this.onOpenSwitcher();
      };
    } else if (typeof cmd.checkCallback === "function") {
      cmd.checkCallback = (checking: boolean) => {
        if (!this.switcherActive) {
          return this.originalSwitcherCmdCheckCallback?.(checking);
        }
        if (checking) return true;
        this.onOpenSwitcher();
        return true;
      };
    }
  }

  private installDomInterceptors(): void {
    if (this.captureClickHandler) return;

    this.captureClickHandler = (evt: MouseEvent) => {
      if (!this.searchActive || evt.button !== 0) return;
      const target = evt.target as HTMLElement | null;
      if (!target) return;

      // 1. 点击侧栏原生「搜索」标签头（放大镜 tab）时直接切到独立宽屏搜索页
      const searchTabHeader = target.closest<HTMLElement>(
        '.workspace-tab-header[data-type="search"]'
      );
      if (searchTabHeader) {
        evt.preventDefault();
        evt.stopPropagation();
        this.onOpenSearch("");
        return;
      }

      // 2. 兜底接管：当核心 global-search 插件被禁用时，仍接管笔记内 #tag 与标签面板点击
      if (this.patchedSearchInstance) return;

      const readingTag = target.closest<HTMLElement>("a.tag");
      if (readingTag) {
        const tag = (readingTag.textContent ?? "").trim().replace(/^#+/, "");
        if (tag) {
          evt.preventDefault();
          evt.stopPropagation();
          this.onOpenSearch(`tag:#${tag}`);
        }
        return;
      }

      const tagPaneRow = target.closest<HTMLElement>(".tag-pane-tag");
      if (tagPaneRow) {
        const textEl = tagPaneRow.querySelector<HTMLElement>(".tag-pane-tag-text");
        const tag = (textEl?.textContent ?? tagPaneRow.textContent ?? "")
          .trim()
          .replace(/^#+/, "");
        if (tag) {
          evt.preventDefault();
          evt.stopPropagation();
          this.onOpenSearch(`tag:#${tag}`);
        }
        return;
      }

      if (evt.ctrlKey || evt.metaKey) {
        const cmTag = target.closest<HTMLElement>(".cm-hashtag");
        if (cmTag) {
          const tag = (cmTag.textContent ?? "").trim().replace(/^#+/, "");
          if (tag) {
            evt.preventDefault();
            evt.stopPropagation();
            this.onOpenSearch(`tag:#${tag}`);
          }
        }
      }
    };

    document.addEventListener("click", this.captureClickHandler, true);
  }
}

import { App } from "obsidian";

interface GlobalSearchPluginInstance {
  openGlobalSearch?: (query?: string) => void;
}

interface InternalPluginEntry {
  enabled?: boolean;
  instance?: GlobalSearchPluginInstance;
}

interface ObsidianCommandEntry {
  id: string;
  callback?: () => unknown;
  checkCallback?: (checking: boolean) => boolean | void;
}

interface InternalApp {
  internalPlugins?: {
    getPluginById?: (id: string) => InternalPluginEntry | undefined;
  };
  commands?: {
    commands?: Record<string, ObsidianCommandEntry>;
  };
}

/**
 * 彻底接管 Obsidian 原生全局搜索入口：
 * 1. 拦截核心插件 global-search.instance.openGlobalSearch（覆盖点击 #tag、标签面板、
 *    Frontmatter tags 胶囊、属性搜索、文件夹右键「在文件夹中搜索」、编辑器右键「在所有文件中搜索」、
 *    以及左侧 Ribbon 原生搜索图标）
 * 2. 拦截原生命令 global-search:open（覆盖原生 Ctrl+Shift+F 与命令面板搜索）
 * 3. 拦截左侧栏原生搜索标签页头（.workspace-tab-header[data-type="search"]）的点击
 * 4. 若用户关闭了核心 global-search 插件，提供 DOM 级标签点击兜底接管
 * 5. 在 uninstall / onunload 时 100% 无损恢复所有原生方法与回调
 */
export class NativeSearchOverrideManager {
  private app: App;
  private onOpenSearch: (query: string) => void;
  private getEditorSelection: () => string;

  private active = false;
  private patchedInstance: GlobalSearchPluginInstance | null = null;
  private originalOpenGlobalSearch: ((query?: string) => void) | null = null;

  private patchedCommand: ObsidianCommandEntry | null = null;
  private originalCmdCallback: (() => unknown) | undefined;
  private originalCmdCheckCallback: ((checking: boolean) => boolean | void) | undefined;

  private captureClickHandler: ((evt: MouseEvent) => void) | null = null;

  constructor(
    app: App,
    onOpenSearch: (query: string) => void,
    getEditorSelection: () => string
  ) {
    this.app = app;
    this.onOpenSearch = onOpenSearch;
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
  sync(enabled: boolean): void {
    if (!enabled) {
      this.uninstall();
      return;
    }

    this.active = true;
    this.patchCorePlugin();
    this.patchCoreCommand();
    this.installDomInterceptors();
  }

  uninstall(): void {
    this.active = false;

    if (this.patchedInstance && this.originalOpenGlobalSearch) {
      this.patchedInstance.openGlobalSearch = this.originalOpenGlobalSearch;
    }
    this.patchedInstance = null;
    this.originalOpenGlobalSearch = null;

    if (this.patchedCommand) {
      if (this.originalCmdCallback !== undefined) {
        this.patchedCommand.callback = this.originalCmdCallback;
      }
      if (this.originalCmdCheckCallback !== undefined) {
        this.patchedCommand.checkCallback = this.originalCmdCheckCallback;
      }
    }
    this.patchedCommand = null;
    this.originalCmdCallback = undefined;
    this.originalCmdCheckCallback = undefined;

    if (this.captureClickHandler) {
      document.removeEventListener("click", this.captureClickHandler, true);
      this.captureClickHandler = null;
    }
  }

  private patchCorePlugin(): void {
    const internal = (this.app as unknown as InternalApp).internalPlugins?.getPluginById?.(
      "global-search"
    );
    const instance = internal?.enabled ? internal.instance : undefined;

    // 若核心插件被关闭，清理旧引用
    if (!instance || typeof instance.openGlobalSearch !== "function") {
      if (this.patchedInstance && this.originalOpenGlobalSearch) {
        this.patchedInstance.openGlobalSearch = this.originalOpenGlobalSearch;
      }
      this.patchedInstance = null;
      this.originalOpenGlobalSearch = null;
      return;
    }

    if (this.patchedInstance === instance) {
      return;
    }

    // 先恢复可能存在的旧实例
    if (this.patchedInstance && this.originalOpenGlobalSearch) {
      this.patchedInstance.openGlobalSearch = this.originalOpenGlobalSearch;
    }

    this.patchedInstance = instance;
    this.originalOpenGlobalSearch = instance.openGlobalSearch.bind(instance);

    instance.openGlobalSearch = (query?: string) => {
      if (!this.active) {
        this.originalOpenGlobalSearch?.(query);
        return;
      }
      this.onOpenSearch(typeof query === "string" ? query : "");
    };
  }

  private patchCoreCommand(): void {
    const cmd = (this.app as unknown as InternalApp).commands?.commands?.["global-search:open"];
    if (!cmd || this.patchedCommand === cmd) return;

    this.patchedCommand = cmd;
    this.originalCmdCallback = cmd.callback;
    this.originalCmdCheckCallback = cmd.checkCallback;

    if (typeof cmd.callback === "function") {
      cmd.callback = () => {
        if (!this.active) {
          return this.originalCmdCallback?.();
        }
        this.onOpenSearch(this.getEditorSelection());
      };
    } else if (typeof cmd.checkCallback === "function") {
      cmd.checkCallback = (checking: boolean) => {
        if (!this.active) {
          return this.originalCmdCheckCallback?.(checking);
        }
        if (checking) return true;
        this.onOpenSearch(this.getEditorSelection());
        return true;
      };
    }
  }

  private installDomInterceptors(): void {
    if (this.captureClickHandler) return;

    this.captureClickHandler = (evt: MouseEvent) => {
      if (!this.active || evt.button !== 0) return;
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
      if (this.patchedInstance) return;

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

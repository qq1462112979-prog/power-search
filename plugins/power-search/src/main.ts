import { EditorSuggest, Notice, Plugin, TAbstractFile, TFile, WorkspaceLeaf } from "obsidian";
import { UnifiedWikiLinkSuggest } from "./editor/WikiLinkSuggest";
import { UnifiedSearchIndex } from "./engine/searchIndex";
import { FilterLogicMode, SavedQueryItem, SearchGroupMode, SearchSortMode } from "./engine/types";
import { NativeSearchOverrideManager } from "./nativeSearchOverride";
import { DEFAULT_SETTINGS, PowerSearchSettings, PowerSearchSettingTab } from "./settings";
import { GLOBAL_SEARCH_VIEW_TYPE, GlobalSearchView } from "./ui/GlobalSearchView";
import { NewTabSearchButtonManager } from "./ui/NewTabSearchButton";
import { QuickSwitcherModal } from "./ui/QuickSwitcherModal";

export default class PowerSearchPlugin extends Plugin {
  settings: PowerSearchSettings = DEFAULT_SETTINGS;
  searchIndex!: UnifiedSearchIndex;
  private wikiSuggest!: UnifiedWikiLinkSuggest;
  private newTabBtnManager!: NewTabSearchButtonManager;
  private nativeOverride!: NativeSearchOverrideManager;
  private updateDebounceMap = new Map<string, number>();
  private frecencySaveTimer: number | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.searchIndex = new UnifiedSearchIndex(this.app);
    this.wikiSuggest = new UnifiedWikiLinkSuggest(this.app, this, this.searchIndex);
    this.newTabBtnManager = new NewTabSearchButtonManager(
      this.app,
      () => this.settings.showNewTabSearchButton,
      () => this.settings.overrideNativeSearch
    );
    this.nativeOverride = new NativeSearchOverrideManager(
      this.app,
      (query) => {
        void this.openGlobalSearchPage(query);
      },
      () => {
        this.openQuickSwitcher();
      },
      () => this.getActiveSelection()
    );

    // 注册独立宽屏「全局搜索」标签页视图
    this.registerView(
      GLOBAL_SEARCH_VIEW_TYPE,
      (leaf: WorkspaceLeaf) => new GlobalSearchView(leaf, this, this.searchIndex)
    );

    // 将 [[ 模糊补全挂载到最高优先级（优先于原生 [[ 补全触发）
    this.registerPriorityEditorSuggest(this.wikiSuggest);

    this.addSettingTab(new PowerSearchSettingTab(this.app, this));

    // 若已接管原生搜索且核心 global-search 已启用，原生 Ribbon 放大镜已自动指向本插件，避免重复图标
    if (
      this.settings.showRibbonIcon &&
      !(this.settings.overrideNativeSearch && this.nativeOverride.isCoreGlobalSearchEnabled())
    ) {
      this.addRibbonIcon("search", "Power Search：打开全局搜索页面", () => {
        void this.openGlobalSearchPage();
      });
    }

    // 立即尝试接管原生搜索与原生快速切换，并在布局就绪后再次同步确保覆盖异步加载的核心插件
    this.syncNativeOverrides();

    this.app.workspace.onLayoutReady(() => {
      void this.searchIndex.buildFullIndex();
      this.syncNativeOverrides();
      this.newTabBtnManager.refreshAll();
    });

    // 监听新标签页打开 / 切换，动态注入类原生搜索按钮并维持原生接管
    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.syncNativeOverrides();
        this.newTabBtnManager.refreshAll();
      })
    );
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.newTabBtnManager.refreshAll();
      })
    );

    // 被动记录文件打开频次与最近访问时间（支撑快速切换与检索的 Frecency 热度排序）
    this.registerEvent(
      this.app.workspace.on("file-open", (file: TFile | null) => {
        if (file instanceof TFile) {
          this.recordFileOpen(file.path);
        }
      })
    );

    // 元数据双链解析完成后刷新全库入链计数（Backlinks 权重）
    this.registerEvent(
      this.app.metadataCache.on("resolved", () => {
        this.searchIndex.refreshBacklinkCounts();
      })
    );

    // 增量同步 Vault 与 Metadata 变更
    this.registerEvent(
      this.app.vault.on("create", (file: TAbstractFile) => {
        if (file instanceof TFile) {
          this.scheduleFileIndexUpdate(file);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (file: TAbstractFile) => {
        if (file instanceof TFile) {
          this.scheduleFileIndexUpdate(file);
        }
      })
    );

    this.registerEvent(
      this.app.metadataCache.on("changed", (file: TFile) => {
        this.scheduleFileIndexUpdate(file);
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file: TAbstractFile) => {
        this.searchIndex.removeFile(file.path);
        if (this.settings.recentOpens[file.path]) {
          delete this.settings.recentOpens[file.path];
          this.scheduleFrecencySave();
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
        void this.searchIndex.renameFile(file, oldPath);
        if (this.settings.recentOpens[oldPath]) {
          this.settings.recentOpens[file.path] = this.settings.recentOpens[oldPath];
          delete this.settings.recentOpens[oldPath];
          this.scheduleFrecencySave();
        }
      })
    );

    this.registerCommands();
  }

  onunload(): void {
    for (const timer of this.updateDebounceMap.values()) {
      window.clearTimeout(timer);
    }
    this.updateDebounceMap.clear();
    if (this.frecencySaveTimer !== null) {
      window.clearTimeout(this.frecencySaveTimer);
      this.frecencySaveTimer = null;
    }
    this.nativeOverride?.uninstall();
    this.newTabBtnManager?.cleanup();
  }

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PowerSearchSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw);
    if (!Array.isArray(this.settings.searchHistory)) {
      this.settings.searchHistory = [];
    }
    if (!Array.isArray(this.settings.savedQueries)) {
      this.settings.savedQueries = [];
    }
    if (!this.settings.recentOpens || typeof this.settings.recentOpens !== "object") {
      this.settings.recentOpens = {};
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.syncNativeOverrides();
    this.newTabBtnManager?.refreshAll();
  }

  private syncNativeOverrides(): void {
    this.nativeOverride?.sync({
      search: this.settings.overrideNativeSearch,
      switcher: this.settings.overrideNativeSwitcher,
    });
  }

  async saveSettingsQuiet(): Promise<void> {
    await this.saveData(this.settings);
  }

  private recordFileOpen(filePath: string): void {
    const now = Date.now();
    const prev = this.settings.recentOpens[filePath];
    // 10 秒内重复触发同一文件的 file-open 不重复累加次数
    if (prev && now - prev.lastOpened < 10_000) {
      prev.lastOpened = now;
    } else {
      this.settings.recentOpens[filePath] = {
        count: (prev?.count ?? 0) + 1,
        lastOpened: now,
      };
    }

    // 限制持久化体积：只保留最近打开的 200 条记录
    const keys = Object.keys(this.settings.recentOpens);
    if (keys.length > 220) {
      keys
        .sort(
          (a, b) =>
            (this.settings.recentOpens[b]?.lastOpened ?? 0) -
            (this.settings.recentOpens[a]?.lastOpened ?? 0)
        )
        .slice(200)
        .forEach((k) => {
          delete this.settings.recentOpens[k];
        });
    }

    this.scheduleFrecencySave();
  }

  private scheduleFrecencySave(): void {
    if (this.frecencySaveTimer !== null) {
      window.clearTimeout(this.frecencySaveTimer);
    }
    this.frecencySaveTimer = window.setTimeout(() => {
      this.frecencySaveTimer = null;
      void this.saveData(this.settings);
    }, 1500);
  }

  async recordSearchHistory(rawQuery: string): Promise<void> {
    const q = rawQuery.trim();
    if (!q) return;

    const maxItems = Math.max(5, this.settings.maxHistoryItems || 20);
    const deduped = this.settings.searchHistory.filter((item) => item !== q);
    const next = [q, ...deduped].slice(0, maxItems);

    if (
      next.length === this.settings.searchHistory.length &&
      next[0] === this.settings.searchHistory[0]
    ) {
      return;
    }

    this.settings.searchHistory = next;
    await this.saveData(this.settings);
  }

  async removeSearchHistoryItem(query: string): Promise<void> {
    this.settings.searchHistory = this.settings.searchHistory.filter((item) => item !== query);
    await this.saveData(this.settings);
  }

  async clearSearchHistory(): Promise<void> {
    this.settings.searchHistory = [];
    await this.saveData(this.settings);
  }

  /**
   * 按规范化查询字符串 + 多芯片逻辑模式查找是否已收藏
   */
  findSavedQuery(rawQuery: string, filterLogic: FilterLogicMode = "and"): SavedQueryItem | undefined {
    const normalized = rawQuery.trim();
    if (!normalized) return undefined;
    return this.settings.savedQueries.find(
      (item) => item.query.trim() === normalized && (item.filterLogic ?? "and") === filterLogic
    );
  }

  /**
   * 收藏或更新一条常用查询（轻量 Saved View）
   */
  async saveOrUpdateSavedQuery(input: {
    name: string;
    query: string;
    filterLogic: FilterLogicMode;
    sortMode?: SearchSortMode;
    groupMode?: SearchGroupMode;
  }): Promise<SavedQueryItem | null> {
    const query = input.query.trim();
    if (!query) return null;

    const cleanName = input.name.trim();
    const existing = this.findSavedQuery(query, input.filterLogic);
    if (existing) {
      existing.name = cleanName;
      existing.sortMode = input.sortMode;
      existing.groupMode = input.groupMode;
      // 更新后置顶，保持常用项在最上方
      this.settings.savedQueries = [
        existing,
        ...this.settings.savedQueries.filter((item) => item.id !== existing.id),
      ];
      await this.saveData(this.settings);
      return existing;
    }

    const created: SavedQueryItem = {
      id: `sq-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName,
      query,
      filterLogic: input.filterLogic,
      sortMode: input.sortMode,
      groupMode: input.groupMode,
      createdAt: Date.now(),
    };
    this.settings.savedQueries = [created, ...this.settings.savedQueries];
    await this.saveData(this.settings);
    return created;
  }

  async renameSavedQuery(id: string, nextName: string): Promise<void> {
    const target = this.settings.savedQueries.find((item) => item.id === id);
    if (!target) return;
    target.name = nextName.trim();
    await this.saveData(this.settings);
  }

  async removeSavedQuery(id: string): Promise<void> {
    this.settings.savedQueries = this.settings.savedQueries.filter((item) => item.id !== id);
    await this.saveData(this.settings);
  }

  /**
   * 打开独立宽屏「全局搜索」标签页：
   * - 若外部携带了非空查询词（如点击 #tag、文件夹搜索、选中词搜索），自动记录搜索历史
   * - 若当前激活页本身是全局搜索页：直接聚焦输入框（并更新查询词）
   * - 若当前激活页是空标签页：直接在当前空标签页展开，不留多余空页
   * - 若工作区已有打开的全局搜索页：激活复用；否则新开标签页打开搜索工作区
   */
  async openGlobalSearchPage(initialQuery = ""): Promise<void> {
    const trimmed = initialQuery.trim();
    if (trimmed) {
      void this.recordSearchHistory(trimmed);
    }

    const activeLeaf = this.app.workspace.getMostRecentLeaf();

    if (activeLeaf?.view instanceof GlobalSearchView) {
      if (trimmed) {
        activeLeaf.view.setQuery(trimmed, true);
      } else {
        activeLeaf.view.focusSearchInput(true);
      }
      return;
    }

    const existing = this.app.workspace.getLeavesOfType(GLOBAL_SEARCH_VIEW_TYPE)[0];
    if (existing && activeLeaf?.view.getViewType() !== "empty") {
      this.app.workspace.revealLeaf(existing);
      if (existing.view instanceof GlobalSearchView) {
        if (trimmed) {
          existing.view.setQuery(trimmed, true);
        } else {
          existing.view.focusSearchInput(true);
        }
      }
      return;
    }

    const targetLeaf =
      activeLeaf && activeLeaf.view.getViewType() === "empty"
        ? activeLeaf
        : this.app.workspace.getLeaf("tab");

    await targetLeaf.setViewState({
      type: GLOBAL_SEARCH_VIEW_TYPE,
      active: true,
      state: { query: trimmed },
    });
    this.app.workspace.revealLeaf(targetLeaf);

    if (targetLeaf.view instanceof GlobalSearchView) {
      if (trimmed) {
        targetLeaf.view.setQuery(trimmed, true);
      } else {
        targetLeaf.view.focusSearchInput(true);
      }
    }
  }

  /**
   * 打开极简顶部锚定「快速切换」弹窗
   */
  openQuickSwitcher(initialQuery = ""): void {
    new QuickSwitcherModal(this.app, this, this.searchIndex, initialQuery).open();
  }

  async rebuildIndexWithNotice(): Promise<void> {
    await this.searchIndex.buildFullIndex();
    new Notice(`Power Search 索引重建完成，共索引 ${this.searchIndex.documentCount} 篇文件。`);
  }

  private scheduleFileIndexUpdate(file: TFile): void {
    const existing = this.updateDebounceMap.get(file.path);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    const timer = window.setTimeout(() => {
      this.updateDebounceMap.delete(file.path);
      void this.searchIndex.updateFile(file);
    }, 250);
    this.updateDebounceMap.set(file.path, timer);
  }

  /**
   * 通过前置插入 editorSuggest.suggests 队列，确保 [[ 模糊补全优先接管原生补全；
   * 若未来 Obsidian 内部结构变更，则优雅降级到官方 registerEditorSuggest。
   */
  private registerPriorityEditorSuggest(suggest: EditorSuggest<unknown>): void {
    const manager = (
      this.app.workspace as unknown as {
        editorSuggest?: {
          suggests?: EditorSuggest<unknown>[];
          removeSuggest?: (s: EditorSuggest<unknown>) => void;
        };
      }
    ).editorSuggest;

    if (manager && Array.isArray(manager.suggests) && typeof manager.removeSuggest === "function") {
      manager.suggests.unshift(suggest);
      this.register(() => {
        manager.removeSuggest?.(suggest);
      });
    } else {
      this.registerEditorSuggest(suggest);
    }
  }

  private registerCommands(): void {
    this.addCommand({
      id: "open-global-search-page",
      name: "打开独立全局搜索页面",
      callback: () => {
        const selected = this.getActiveSelection();
        void this.openGlobalSearchPage(selected);
      },
    });

    this.addCommand({
      id: "open-fuzzy-quick-switcher",
      name: "打开模糊快速切换弹窗",
      callback: () => {
        this.openQuickSwitcher();
      },
    });

    this.addCommand({
      id: "rebuild-unified-search-index",
      name: "重建统一搜索索引",
      callback: () => {
        void this.rebuildIndexWithNotice();
      },
    });
  }

  getActiveSelection(): string {
    const editor = this.app.workspace.activeEditor?.editor;
    if (!editor) return "";
    const selection = editor.getSelection()?.trim() ?? "";
    if (!selection || selection.includes("\n") || selection.length > 60) {
      return "";
    }
    return selection;
  }
}

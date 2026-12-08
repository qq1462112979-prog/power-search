import { EditorSuggest, Notice, Plugin, TAbstractFile, TFile } from "obsidian";
import { UnifiedWikiLinkSuggest } from "./editor/WikiLinkSuggest";
import { UnifiedSearchIndex } from "./engine/searchIndex";
import { DEFAULT_SETTINGS, PowerSearchSettings, PowerSearchSettingTab } from "./settings";
import { PowerSearchModal } from "./ui/PowerSearchModal";

export default class PowerSearchPlugin extends Plugin {
  settings: PowerSearchSettings = DEFAULT_SETTINGS;
  searchIndex!: UnifiedSearchIndex;
  private wikiSuggest!: UnifiedWikiLinkSuggest;
  private updateDebounceMap = new Map<string, number>();

  async onload(): Promise<void> {
    await this.loadSettings();

    this.searchIndex = new UnifiedSearchIndex(this.app);
    this.wikiSuggest = new UnifiedWikiLinkSuggest(this.app, this, this.searchIndex);

    // 将 [[ 模糊补全挂载到最高优先级（优先于原生 [[ 补全触发）
    this.registerPriorityEditorSuggest(this.wikiSuggest);

    this.addSettingTab(new PowerSearchSettingTab(this.app, this));

    if (this.settings.showRibbonIcon) {
      this.addRibbonIcon("search", "Power Search：打开居中全局搜索弹窗", () => {
        this.openGlobalSearch();
      });
    }

    // 布局就绪后异步构建统一索引，不阻塞 Obsidian 启动速度
    this.app.workspace.onLayoutReady(() => {
      void this.searchIndex.buildFullIndex();
    });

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
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
        void this.searchIndex.renameFile(file, oldPath);
      })
    );

    this.registerCommands();
  }

  onunload(): void {
    for (const timer of this.updateDebounceMap.values()) {
      window.clearTimeout(timer);
    }
    this.updateDebounceMap.clear();
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  openGlobalSearch(initialQuery = ""): void {
    new PowerSearchModal(this.app, this, this.searchIndex, "global", initialQuery).open();
  }

  openQuickSwitcher(initialQuery = ""): void {
    new PowerSearchModal(this.app, this, this.searchIndex, "switcher", initialQuery).open();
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
      id: "open-global-search-modal",
      name: "打开居中全局搜索弹窗",
      callback: () => {
        const selected = this.getActiveSelection();
        this.openGlobalSearch(selected);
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

  private getActiveSelection(): string {
    const editor = this.app.workspace.activeEditor?.editor;
    if (!editor) return "";
    const selection = editor.getSelection()?.trim() ?? "";
    // 仅自动带入较短的单行选中词，避免把整段文章塞进搜索框
    if (!selection || selection.includes("\n") || selection.length > 60) {
      return "";
    }
    return selection;
  }
}

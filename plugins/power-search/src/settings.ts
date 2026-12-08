import { App, PluginSettingTab, Setting } from "obsidian";
import { FrecencyEntry } from "./engine/searchIndex";
import { OpenTargetMode, SavedQueryItem, SearchSortMode } from "./engine/types";
import type PowerSearchPlugin from "./main";

export interface PowerSearchSettings {
  /** 开启插件时彻底接管 Obsidian 原生全局搜索（含点击 #tag、右键搜索、原生 Ctrl+Shift+F 与 Ribbon 搜索按钮） */
  overrideNativeSearch: boolean;
  /** 开启插件时彻底接管 Obsidian 原生快速切换（含原生 Ctrl+O、左侧栏快速切换图标与命令面板入口） */
  overrideNativeSwitcher: boolean;
  /** 快速切换默认打开方式（默认与原生一致：当前标签页跳转） */
  switcherOpenMode: OpenTargetMode;
  /** 全局搜索页面默认打开方式（默认与原生一致：当前标签页跳转，Ctrl+点击/Ctrl+Enter 新标签页） */
  globalSearchOpenMode: OpenTargetMode;
  /** 在新标签页（空视图）中显示类原生「全局搜索笔记」入口按钮 */
  showNewTabSearchButton: boolean;
  /** 启用中文全拼与首字母模糊匹配 */
  enablePinyinFuzzy: boolean;
  /** 接管编辑器 [[ 双链补全并复用统一检索引擎 */
  enableWikiLinkFuzzySuggest: boolean;
  /** 在左侧 Ribbon 工具栏显示全局搜索快捷按钮（接管原生搜索且原生搜索插件已启用时自动复用原生图标避免重复） */
  showRibbonIcon: boolean;
  /** 单次展示最大结果条数 */
  maxResults: number;
  /** 全局搜索页面默认排序方式 */
  globalSearchSortMode: SearchSortMode;
  /** 保留的最大搜索历史条数 */
  maxHistoryItems: number;
  /** 持久化的全局搜索历史（按最近优先排序） */
  searchHistory: string[];
  /** 已收藏/置顶的常用查询（轻量 Saved Views） */
  savedQueries: SavedQueryItem[];
  /** 上次导出 .base 文件的目标目录（为空时自动探测库内已有 .base 所在目录） */
  lastBaseExportFolder: string;
  /** 近期打开文件频次记录（用于快速切换与检索 Frecency 热度加权，最多保留 200 条） */
  recentOpens: Record<string, FrecencyEntry>;
}

export const DEFAULT_SETTINGS: PowerSearchSettings = {
  overrideNativeSearch: true,
  overrideNativeSwitcher: true,
  switcherOpenMode: "current",
  globalSearchOpenMode: "current",
  globalSearchSortMode: "relevance",
  showNewTabSearchButton: true,
  enablePinyinFuzzy: true,
  enableWikiLinkFuzzySuggest: true,
  showRibbonIcon: true,
  maxResults: 60,
  maxHistoryItems: 20,
  searchHistory: [],
  savedQueries: [],
  lastBaseExportFolder: "",
  recentOpens: {},
};

export class PowerSearchSettingTab extends PluginSettingTab {
  plugin: PowerSearchPlugin;

  constructor(app: App, plugin: PowerSearchPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Power Search & Fuzzy Links 设置" });

    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "默认已接管 Obsidian 原生全局搜索（Ctrl+Shift+F / #标签 / 文件夹右键）与原生快速切换（Ctrl+O / 左侧栏快速切换图标），卸载或关闭下方对应开关后自动无损恢复原生行为。",
    });

    new Setting(containerEl)
      .setName("接管 Obsidian 原生全局搜索")
      .setDesc("彻底替代原生侧栏搜索：点击 #标签、标签面板、右键「在所有文件中搜索」、文件夹搜索及原生搜索快捷键全部由本插件接管（停用插件自动恢复原生）。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.overrideNativeSearch)
          .onChange(async (value) => {
            this.plugin.settings.overrideNativeSearch = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("接管 Obsidian 原生快速切换")
      .setDesc("彻底替代原生快速切换：按 Ctrl+O、点击左侧栏快速切换图标或执行原生快速切换命令时，直接弹出支持中文拼音与多词模糊匹配的快速切换窗口。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.overrideNativeSwitcher)
          .onChange(async (value) => {
            this.plugin.settings.overrideNativeSwitcher = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("快速切换默认打开方式")
      .setDesc("与原生习惯保持一致，默认在当前标签页跳转（Ctrl+点击 / Ctrl+Enter 临时反转）。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("current", "当前标签页打开（默认，类原生）")
          .addOption("new-tab", "新标签页打开")
          .addOption("split-right", "右侧分屏打开")
          .setValue(this.plugin.settings.switcherOpenMode)
          .onChange(async (value) => {
            this.plugin.settings.switcherOpenMode = value as OpenTargetMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("全局搜索页默认打开方式")
      .setDesc("在独立全局搜索页点击结果或按 Enter 时的默认跳转方式（当前页跳转后可用后退键返回原搜索状态）。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("current", "当前标签页打开（默认，类原生）")
          .addOption("new-tab", "新标签页打开")
          .addOption("split-right", "右侧分屏打开")
          .setValue(this.plugin.settings.globalSearchOpenMode)
          .onChange(async (value) => {
            this.plugin.settings.globalSearchOpenMode = value as OpenTargetMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("在新标签页显示「全局搜索笔记」入口")
      .setDesc("在新标签页原生操作列表中添加类原生按钮，点击后平滑展开切换为独立搜索页。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showNewTabSearchButton)
          .onChange(async (value) => {
            this.plugin.settings.showNewTabSearchButton = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("启用中文拼音 / 首字母模糊搜索")
      .setDesc("全局搜索、快速切换与 [[ 双链补全同时支持中文全拼、首字母与多词乱序匹配。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enablePinyinFuzzy).onChange(async (value) => {
          this.plugin.settings.enablePinyinFuzzy = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("启用统一 [[ 双链模糊补全")
      .setDesc("在编辑器中输入 [[ 时优先使用本插件统一搜索引擎补全笔记、别名与标题（^ 块引用自动放行原生）。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enableWikiLinkFuzzySuggest)
          .onChange(async (value) => {
            this.plugin.settings.enableWikiLinkFuzzySuggest = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("最大返回结果条数")
      .setDesc("控制单次检索最多展示的笔记数量（默认 60）。")
      .addSlider((slider) =>
        slider
          .setLimits(20, 150, 10)
          .setValue(this.plugin.settings.maxResults)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.maxResults = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("清空搜索历史")
      .setDesc(`当前已记录 ${this.plugin.settings.searchHistory.length} 条搜索历史。`)
      .addButton((btn) =>
        btn.setButtonText("清空历史").onClick(async () => {
          await this.plugin.clearSearchHistory();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName("手动重建全库索引")
      .setDesc(`当前已索引 ${this.plugin.searchIndex.documentCount} 篇文件。`)
      .addButton((btn) =>
        btn.setButtonText("立即重建").onClick(async () => {
          await this.plugin.rebuildIndexWithNotice();
          this.display();
        })
      );
  }
}

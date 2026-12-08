import { App, PluginSettingTab, Setting } from "obsidian";
import { OpenTargetMode } from "./engine/types";
import type PowerSearchPlugin from "./main";

export interface PowerSearchSettings {
  /** 快速切换默认回车打开方式 */
  switcherOpenMode: OpenTargetMode;
  /** 全局搜索默认回车打开方式 */
  globalSearchOpenMode: OpenTargetMode;
  /** 启用中文全拼与首字母模糊匹配 */
  enablePinyinFuzzy: boolean;
  /** 接管编辑器 [[ 双链补全并复用统一检索引擎 */
  enableWikiLinkFuzzySuggest: boolean;
  /** 在左侧 Ribbon 工具栏显示弹窗全局搜索快捷按钮 */
  showRibbonIcon: boolean;
  /** 单次展示最大结果条数 */
  maxResults: number;
}

export const DEFAULT_SETTINGS: PowerSearchSettings = {
  switcherOpenMode: "new-tab",
  globalSearchOpenMode: "new-tab",
  enablePinyinFuzzy: true,
  enableWikiLinkFuzzySuggest: true,
  showRibbonIcon: true,
  maxResults: 60,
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
      text: "建议在「设置 → 快捷键」中将「打开居中全局搜索弹窗」绑定为 Ctrl+Shift+F，将「打开模糊快速切换弹窗」绑定为 Ctrl+O，即可完全替代原生搜索与快速切换。",
    });

    new Setting(containerEl)
      .setName("快速切换默认打开方式")
      .setDesc("在快速切换模式下按下 Enter 时默认如何打开目标笔记（Ctrl+Enter 可临时反转）。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("new-tab", "新标签页打开（推荐）")
          .addOption("current", "当前标签页打开")
          .addOption("split-right", "右侧分屏打开")
          .setValue(this.plugin.settings.switcherOpenMode)
          .onChange(async (value) => {
            this.plugin.settings.switcherOpenMode = value as OpenTargetMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("全局搜索默认打开方式")
      .setDesc("在全局搜索模式下按下 Enter 时默认如何打开目标笔记。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("new-tab", "新标签页打开（推荐）")
          .addOption("current", "当前标签页打开")
          .addOption("split-right", "右侧分屏打开")
          .setValue(this.plugin.settings.globalSearchOpenMode)
          .onChange(async (value) => {
            this.plugin.settings.globalSearchOpenMode = value as OpenTargetMode;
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
      .setDesc("控制弹窗单次渲染的最多结果条数（默认 60）。")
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

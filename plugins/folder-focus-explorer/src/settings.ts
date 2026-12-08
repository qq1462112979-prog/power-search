import { App, PluginSettingTab, Setting } from "obsidian";
import type FolderFocusExplorerPlugin from "./main";

export interface FolderFocusExplorerSettings {
  /** 双击文件夹条目直接钻入该子目录 */
  doubleClickToFocus: boolean;
  /** 双击折叠小箭头时不触发聚焦，仅执行原生展开/折叠 */
  ignoreCollapseIconOnDblClick: boolean;
  /** 始终显示顶部面包屑路径栏（关闭时仅在进入子目录后显示） */
  alwaysShowBreadcrumb: boolean;
  /** 聚焦时隐藏当前目录自身标题行，直接顶格展示其内部文件与子目录 */
  hideFocusedFolderHeader: boolean;
  /** 在文件列表顶部按钮栏显示一键聚焦/退出按钮 */
  showToolbarFocusButton: boolean;
  /** 打开外部目录笔记时自动切换聚焦目录（需当前已处于聚焦模式） */
  autofocusOnFileOpen: boolean;
  /** 启用文件列表快捷键导航（Alt+← / Alt+→ / Alt+↑ / Esc） */
  enableKeyboardNavigation: boolean;
  /** 在文件右键菜单中也显示聚焦选项 */
  showFileContextMenu: boolean;
  /** 当当前编辑笔记所在的父级目录被折叠时，仅高亮最深可见的折叠目录 */
  highlightCollapsedActiveAncestor: boolean;
}

export const DEFAULT_SETTINGS: FolderFocusExplorerSettings = {
  doubleClickToFocus: true,
  ignoreCollapseIconOnDblClick: true,
  alwaysShowBreadcrumb: true,
  hideFocusedFolderHeader: true,
  showToolbarFocusButton: true,
  autofocusOnFileOpen: false,
  enableKeyboardNavigation: true,
  showFileContextMenu: true,
  highlightCollapsedActiveAncestor: true,
};

export class FolderFocusExplorerSettingTab extends PluginSettingTab {
  plugin: FolderFocusExplorerPlugin;

  constructor(app: App, plugin: FolderFocusExplorerPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Folder Focus Explorer 设置" });

    new Setting(containerEl)
      .setName("双击文件夹进入子目录聚焦")
      .setDesc("保留原生单击展开/折叠的前提下，双击文件夹条目即可直接钻入该目录。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.doubleClickToFocus).onChange(async (value) => {
          this.plugin.settings.doubleClickToFocus = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("双击折叠箭头时仅展开/折叠")
      .setDesc("避免快速点击左侧折叠三角时误触发进入子目录。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.ignoreCollapseIconOnDblClick)
          .onChange(async (value) => {
            this.plugin.settings.ignoreCollapseIconOnDblClick = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("始终显示顶部面包屑路径栏")
      .setDesc("开启后在根目录也会保留路径栏与前进/后退按钮；关闭后仅在聚焦到子目录时展示。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.alwaysShowBreadcrumb).onChange(async (value) => {
          this.plugin.settings.alwaysShowBreadcrumb = value;
          await this.plugin.saveSettings();
          this.plugin.refreshAllExplorers();
        })
      );

    new Setting(containerEl)
      .setName("进入子目录后隐藏当前目录标题行")
      .setDesc("类似 Windows 资源管理器：顶部面包屑已显示当前目录，下方列表顶格只展示内部文件与子文件夹。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.hideFocusedFolderHeader).onChange(async (value) => {
          this.plugin.settings.hideFocusedFolderHeader = value;
          await this.plugin.saveSettings();
          this.plugin.refreshAllExplorers();
        })
      );

    new Setting(containerEl)
      .setName("在顶部操作栏显示聚焦按钮")
      .setDesc("在原生文件列表顶部工具栏添加一键聚焦/退出聚焦图标。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showToolbarFocusButton).onChange(async (value) => {
          this.plugin.settings.showToolbarFocusButton = value;
          await this.plugin.saveSettings();
          this.plugin.syncToolbarButtons();
        })
      );

    new Setting(containerEl)
      .setName("打开其他目录文件时自动跟随聚焦")
      .setDesc("仅在已进入聚焦模式时生效：若通过搜索或链接打开了目录外的笔记，自动切换当前聚焦路径。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autofocusOnFileOpen).onChange(async (value) => {
          this.plugin.settings.autofocusOnFileOpen = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("启用文件列表快捷键导航")
      .setDesc("在文件列表内支持 Alt+← 后退、Alt+→ 前进、Alt+↑ 返回上级、Esc 退出聚焦。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enableKeyboardNavigation).onChange(async (value) => {
          this.plugin.settings.enableKeyboardNavigation = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("文件右键菜单显示聚焦选项")
      .setDesc("右键任意笔记时可快速聚焦到其所在文件夹。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showFileContextMenu).onChange(async (value) => {
          this.plugin.settings.showFileContextMenu = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("高亮包含当前打开笔记的折叠文件夹")
      .setDesc(
        "当当前编辑的笔记被折叠收起时，仅高亮当前可见的最深那一层折叠文件夹（绝不同时高亮多个上级），便于快速定位。"
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.highlightCollapsedActiveAncestor)
          .onChange(async (value) => {
            this.plugin.settings.highlightCollapsedActiveAncestor = value;
            await this.plugin.saveSettings();
            this.plugin.updateActiveAncestorHighlight();
          })
      );
  }
}

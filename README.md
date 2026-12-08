# Obsidian 效率双插件（Folder Focus Explorer & Power Search）

本仓库包含两个相互独立、可分别打包部署的 Obsidian 插件：

1. **`plugins/folder-focus-explorer`（文件列表功能栏优化）**
   - 基于 [`grochowski/obsidian-folder-focus-mode`](https://github.com/grochowski/obsidian-folder-focus-mode) 的原生 DOM 聚焦思路深度改造，并修复原版监听器泄漏、进入目录未展开、退出聚焦样式残留等缺陷。
   - **核心能力**：
     - 保留 Obsidian 原生文件列表的单击展开/折叠、拖拽与右键菜单生态；
     - **双击文件夹条目**即可像 Windows 资源管理器一样直接钻入该子目录，只展示其内部文件与子目录（双击折叠小箭头时可防误触，仅执行原生折叠）；
     - 列表顶部**常驻双行导航栏**（操作按钮行 + 仿原生视图标题样式的全宽横向可滚面包屑路径行），支持鼠标滚轮横向滑动长路径、点击任意父级路径瞬间回跳、一键返回根目录，以及类似资源管理器的 **后退（`Alt+←`）/ 前进（`Alt+→`）/ 返回上级（`Alt+↑`）** 历史栈；
     - **折叠态当前笔记祖先高亮**：当正在编辑的笔记被折叠在目录树内部时，自动仅高亮当前可见的最深一层折叠父目录（不会多级同时高亮），方便快速定位当前笔记所在分支。

2. **`plugins/power-search`（统一检索引擎：居中弹窗全局搜索 + 可视化筛选 + 快速切换 + `[[` 模糊补全）**
   - 参考 `obsidian-fuzzy-chinese`、`obsidian-another-quick-switcher` 与 `obsidian-omnisearch` 架构理念，从零构建干净、**单一索引内核**的统一搜索插件。
   - **核心能力**：
     - **居中悬浮弹窗样式**：在「全局搜索（含正文）」与「快速切换（标题/别名/路径）」间按 `Tab` 一键切换，告别难用的侧栏搜索；
     - **可视化筛选与原生语法双向同步**：保留手打 `[属性:值]`、`tag:#标签`、`path:目录`、`file:文件名`、`content:正文` 及 `-` 排除语法，同时提供点选式筛选栏与可点击芯片（点击芯片即可切换包含/排除或一键移除）；
     - **统一中文模糊搜索引擎**：全库增量索引同时支持 **中文全拼/首字母/混拼/多音字**、**多词空格乱序** 以及 **别名（aliases）/路径/标题/标签/正文** 联合打分；
     - **灵活新开标签页**：支持将默认回车设为「新标签页打开」（`Ctrl+Enter` 临时反转，`Alt+Enter` 右侧分屏），且每条结果右侧提供显式新标签页与分屏按钮；
     - **统一 `[[` 双链模糊补全**：在编辑器中输入 `[[` 时优先调用同一套统一搜索引擎，支持拼音/多词乱序补全文件、别名与 `#` 标题，遇到 `^` 块引用时自动放行给 Obsidian 原生补全。

---

## 快速构建与测试

```bash
# 1. 安装两个插件的依赖
npm run install:all

# 2. 运行全部单元测试
npm test

# 3. 编译生成两个插件的 main.js
npm run build
```

## 部署到你的本地 Obsidian 库

构建完成后，可执行一键同步脚本（将路径替换为你的 Vault 路径）：

```bash
node scripts/deploy-to-vault.mjs "D:\Your\ObsidianVault"
```

或在 Obsidian 中手动将以下两个目录内的 `manifest.json`、`main.js`、`styles.css` 复制到 `<你的Vault>/.obsidian/plugins/<插件名>/`，然后在「设置 → 第三方插件」中启用即可。

### 推荐快捷键配置（在 Obsidian 设置 → 快捷键中绑定）
- `Power Search & Fuzzy Links: 打开居中全局搜索弹窗` → `Ctrl+Shift+F`
- `Power Search & Fuzzy Links: 打开模糊快速切换弹窗` → `Ctrl+O`

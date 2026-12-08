import { App, Notice, TFile, WorkspaceLeaf } from "obsidian";
import { OpenTargetMode } from "../engine/types";

/**
 * 根据鼠标/键盘修饰键与默认设置解析最终打开方式：
 * - 普通点击 / Enter：遵循默认打开方式（默认为当前页 current）
 * - Ctrl/Cmd + 点击、鼠标中键、Ctrl/Cmd + Enter：反转默认打开方式（默认当前页 → 新标签页；默认新标签页 → 当前页）
 * - Alt + 点击 / Alt + Enter：右侧分屏
 */
export function resolveOpenModeFromEvent(
  evt: MouseEvent | KeyboardEvent,
  defaultMode: OpenTargetMode
): OpenTargetMode {
  if (evt.altKey) {
    return "split-right";
  }
  const isAuxMiddle = "button" in evt && evt.type === "auxclick" && evt.button === 1;
  if (evt.ctrlKey || evt.metaKey || isAuxMiddle) {
    return defaultMode === "new-tab" ? "current" : "new-tab";
  }
  return defaultMode;
}

/**
 * 在目标标签页打开指定路径的笔记，并可选定位到目标行（0-based）。
 * 当 openMode === "current" 且传入了 sourceLeaf（例如独立全局搜索页自身的 leaf）时，
 * 直接在该 leaf 原地跳转，避免 Obsidian 因视图类型差异退回新开标签页，同时保留标签页后退历史。
 */
export async function openVaultFile(
  app: App,
  filePath: string,
  openMode: OpenTargetMode,
  line?: number,
  sourceLeaf?: WorkspaceLeaf
): Promise<boolean> {
  const abstractFile = app.vault.getAbstractFileByPath(filePath);
  if (!(abstractFile instanceof TFile)) {
    new Notice(`无法打开文件：${filePath}`);
    return false;
  }

  const leaf =
    openMode === "new-tab"
      ? app.workspace.getLeaf("tab")
      : openMode === "split-right"
      ? app.workspace.getLeaf("split", "vertical")
      : sourceLeaf ?? app.workspace.getLeaf(false);

  await leaf.openFile(abstractFile, {
    active: true,
    eState: typeof line === "number" ? { line } : undefined,
  });
  return true;
}

/**
 * 快速切换中当目标笔记不存在时，按用户输入创建新笔记并打开（对齐原生 Quick Switcher）
 */
export async function createAndOpenNote(
  app: App,
  rawName: string,
  openMode: OpenTargetMode
): Promise<boolean> {
  const cleanName = rawName.trim().replace(/[\\:*?"<>|]/g, "");
  if (!cleanName) return false;

  const targetPath = cleanName.toLowerCase().endsWith(".md") ? cleanName : `${cleanName}.md`;
  let file = app.vault.getAbstractFileByPath(targetPath);

  if (!file) {
    // 遵循 Obsidian 设置的新建笔记默认目录
    const activeFile = app.workspace.getActiveFile();
    const newFileParent = app.fileManager.getNewFileParent(activeFile?.path ?? "");
    const folderPrefix = newFileParent && newFileParent.path ? `${newFileParent.path}/` : "";
    const fullPath = targetPath.includes("/") ? targetPath : `${folderPrefix}${targetPath}`;

    try {
      // 确保父目录存在
      const lastSlash = fullPath.lastIndexOf("/");
      if (lastSlash > 0) {
        const dir = fullPath.slice(0, lastSlash);
        if (!app.vault.getAbstractFileByPath(dir)) {
          await app.vault.createFolder(dir);
        }
      }
      file = await app.vault.create(fullPath, "");
    } catch (err) {
      new Notice(`创建笔记失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  if (file instanceof TFile) {
    return openVaultFile(app, file.path, openMode);
  }
  return false;
}

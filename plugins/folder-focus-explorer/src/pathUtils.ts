export enum ItemVisibility {
  /** 与当前聚焦目录无关的外部条目：隐藏 */
  Hidden = "hidden",
  /** 当前聚焦目录的祖先目录（含根目录）：隐藏自身标题和缩进，保持子容器可见 */
  Ancestor = "ancestor",
  /** 当前聚焦目录自身：根据设置可隐藏标题使子内容顶格展示，或作为标题保留 */
  Focused = "focused",
  /** 聚焦目录内部的所有子文件和子文件夹：正常显示，保留原生展开/折叠 */
  Descendant = "descendant",
}

export interface BreadcrumbSegment {
  label: string;
  /** 空字符串 "" 代表 Vault 根目录 */
  path: string;
}

/**
 * 规范化 Obsidian Vault 内部路径：
 * - 统一正斜杠
 * - 去除首尾斜杠
 * - "/" 或空值统一为空字符串 ""（代表根目录）
 */
export function normalizeVaultPath(rawPath: string | null | undefined): string {
  if (!rawPath) return "";
  const cleaned = rawPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return cleaned;
}

/**
 * 获取父目录路径；若已是顶级目录或根目录，返回 ""
 */
export function getParentPath(path: string): string {
  const normalized = normalizeVaultPath(path);
  if (!normalized) return "";
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? "" : normalized.slice(0, idx);
}

/**
 * 获取当前路径的所有祖先路径（从根到直接父级，不含自身）
 * 例如 "A/B/C" -> ["", "A", "A/B"]
 */
export function getAncestorPaths(focusPath: string): string[] {
  const normalized = normalizeVaultPath(focusPath);
  if (!normalized) return [];
  const parts = normalized.split("/");
  const ancestors: string[] = [""];
  let acc = "";
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? `${acc}/${parts[i]}` : parts[i];
    ancestors.push(acc);
  }
  return ancestors;
}

/**
 * 判定文件列表中某个条目在指定 focusPath 下的可见角色
 */
export function getItemVisibility(
  focusPath: string | null | undefined,
  itemPath: string
): ItemVisibility {
  const focus = normalizeVaultPath(focusPath);
  const item = normalizeVaultPath(itemPath);

  // 未聚焦（处于根目录）：全部正常显示
  if (!focus) {
    return ItemVisibility.Descendant;
  }

  // 根目录节点永远作为祖先容器保留
  if (!item) {
    return ItemVisibility.Ancestor;
  }

  // 当前聚焦的目录本身
  if (item === focus) {
    return ItemVisibility.Focused;
  }

  // 聚焦目录的内部子孙（严格以前缀 + "/" 判定，避免 "Work" 误匹配 "Work2"）
  if (item.startsWith(`${focus}/`)) {
    return ItemVisibility.Descendant;
  }

  // 聚焦目录的祖先目录
  if (focus.startsWith(`${item}/`)) {
    return ItemVisibility.Ancestor;
  }

  return ItemVisibility.Hidden;
}

/**
 * 构建面包屑路径分段
 */
export function buildBreadcrumbSegments(
  focusPath: string | null | undefined,
  vaultName: string
): BreadcrumbSegment[] {
  const rootLabel = vaultName.trim() || "Vault";
  const segments: BreadcrumbSegment[] = [{ label: rootLabel, path: "" }];
  const normalized = normalizeVaultPath(focusPath);
  if (!normalized) return segments;

  const parts = normalized.split("/");
  let acc = "";
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

/**
 * 计算当前打开笔记在文件树中“唯一应当高亮的折叠祖先文件夹”路径：
 * - 从当前可视根节点向下遍历该笔记的祖先文件夹；
 * - 返回第一个处于折叠状态（isCollapsed === true）的祖先目录；
 * - 若所有可视祖先均已展开（说明笔记本身已直接可见），或笔记不在当前聚焦目录内，则返回 null。
 *
 * 这样可以保证无论折叠到哪一级，都只高亮当前肉眼可见的那一个目标文件夹，绝不会多个上级同时高亮。
 */
export function findDeepestVisibleCollapsedAncestor(
  activeFilePath: string | null | undefined,
  focusPath: string | null | undefined,
  isFolderCollapsed: (folderPath: string) => boolean
): string | null {
  const filePath = normalizeVaultPath(activeFilePath);
  if (!filePath) return null;

  const focus = normalizeVaultPath(focusPath);

  // 如果处于聚焦模式，但当前打开的笔记不在聚焦目录内部，则不高亮任何目录
  if (focus && !filePath.startsWith(`${focus}/`)) {
    return null;
  }

  const parentDir = getParentPath(filePath);
  if (!parentDir) return null;

  const parts = parentDir.split("/");
  const candidateAncestors: string[] = [];
  let acc = "";
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    // 聚焦模式下，祖先目录和聚焦目录本身的标题行被隐藏，仅检查聚焦目录内部的可见子文件夹
    if (!focus || acc.startsWith(`${focus}/`)) {
      candidateAncestors.push(acc);
    }
  }

  // 从浅到深找到第一个被折叠的目录：它之下的目录都被收起，因此它是唯一可见的代表目录
  for (const ancestor of candidateAncestors) {
    if (isFolderCollapsed(ancestor)) {
      return ancestor;
    }
  }

  return null;
}

/**
 * 类 Windows 资源管理器的目录导航历史栈（支持后退、前进、重命名同步与删除清理）
 */
export class NavigationHistory {
  private stack: string[] = [""];
  private cursor = 0;
  private maxEntries: number;

  constructor(maxEntries = 100) {
    this.maxEntries = maxEntries;
  }

  get current(): string {
    return this.stack[this.cursor] ?? "";
  }

  get canBack(): boolean {
    return this.cursor > 0;
  }

  get canForward(): boolean {
    return this.cursor < this.stack.length - 1;
  }

  push(rawPath: string): void {
    const target = normalizeVaultPath(rawPath);
    if (target === this.current) return;

    // 截断当前位置之后的前进历史
    if (this.cursor < this.stack.length - 1) {
      this.stack = this.stack.slice(0, this.cursor + 1);
    }

    this.stack.push(target);
    if (this.stack.length > this.maxEntries) {
      this.stack.shift();
    }
    this.cursor = this.stack.length - 1;
  }

  back(): string | null {
    if (!this.canBack) return null;
    this.cursor -= 1;
    return this.current;
  }

  forward(): string | null {
    if (!this.canForward) return null;
    this.cursor += 1;
    return this.current;
  }

  /**
   * 文件夹重命名或移动时，同步更新历史记录中的路径前缀
   */
  syncRename(oldRawPath: string, newRawPath: string): void {
    const oldPath = normalizeVaultPath(oldRawPath);
    const newPath = normalizeVaultPath(newRawPath);
    if (!oldPath || oldPath === newPath) return;

    this.stack = this.stack.map((entry) => {
      if (entry === oldPath) return newPath;
      if (entry.startsWith(`${oldPath}/`)) {
        return `${newPath}${entry.slice(oldPath.length)}`;
      }
      return entry;
    });
  }

  /**
   * 文件夹被删除时，将其及子目录历史回退为父目录，并去除相邻重复项
   */
  syncDelete(deletedRawPath: string): string {
    const deleted = normalizeVaultPath(deletedRawPath);
    if (!deleted) return this.current;

    const fallback = getParentPath(deleted);
    const mapped = this.stack.map((entry) => {
      if (entry === deleted || entry.startsWith(`${deleted}/`)) {
        return fallback;
      }
      return entry;
    });

    // 去重相邻相同项并保持游标有效
    const deduped: string[] = [];
    let newCursor = 0;
    mapped.forEach((entry, idx) => {
      if (deduped.length === 0 || deduped[deduped.length - 1] !== entry) {
        deduped.push(entry);
      }
      if (idx === this.cursor) {
        newCursor = deduped.length - 1;
      }
    });

    this.stack = deduped.length > 0 ? deduped : [""];
    this.cursor = Math.min(Math.max(newCursor, 0), this.stack.length - 1);
    return this.current;
  }

  reset(): void {
    this.stack = [""];
    this.cursor = 0;
  }
}

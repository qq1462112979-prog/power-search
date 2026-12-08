import { describe, expect, it } from "vitest";
import {
  buildBreadcrumbSegments,
  findDeepestVisibleCollapsedAncestor,
  getAncestorPaths,
  getItemVisibility,
  getParentPath,
  ItemVisibility,
  NavigationHistory,
  normalizeVaultPath,
} from "../src/pathUtils";

describe("pathUtils", () => {
  it("normalizes slashes and root paths consistently", () => {
    expect(normalizeVaultPath("")).toBe("");
    expect(normalizeVaultPath("/")).toBe("");
    expect(normalizeVaultPath("/Projects/Obsidian/")).toBe("Projects/Obsidian");
    expect(normalizeVaultPath("Projects\\Notes\\")).toBe("Projects/Notes");
  });

  it("computes parent and ancestor paths accurately", () => {
    expect(getParentPath("Projects/Obsidian/Plugin")).toBe("Projects/Obsidian");
    expect(getParentPath("Projects")).toBe("");
    expect(getParentPath("")).toBe("");

    expect(getAncestorPaths("Projects/Obsidian/Plugin")).toEqual([
      "",
      "Projects",
      "Projects/Obsidian",
    ]);
    expect(getAncestorPaths("")).toEqual([]);
  });

  it("classifies item visibility without prefix collision bugs", () => {
    const focus = "Work/ProjectA";

    expect(getItemVisibility(focus, "/")).toBe(ItemVisibility.Ancestor);
    expect(getItemVisibility(focus, "Work")).toBe(ItemVisibility.Ancestor);
    expect(getItemVisibility(focus, "Work/ProjectA")).toBe(ItemVisibility.Focused);
    expect(getItemVisibility(focus, "Work/ProjectA/Note.md")).toBe(ItemVisibility.Descendant);
    expect(getItemVisibility(focus, "Work/ProjectA/Sub/Deep.md")).toBe(ItemVisibility.Descendant);

    // 关键边界：前缀相似的兄弟目录不得被误判为子孙
    expect(getItemVisibility(focus, "Work/ProjectA2")).toBe(ItemVisibility.Hidden);
    expect(getItemVisibility(focus, "Work/ProjectA2/Note.md")).toBe(ItemVisibility.Hidden);
    expect(getItemVisibility(focus, "Personal/Diary.md")).toBe(ItemVisibility.Hidden);
  });

  it("builds breadcrumb segments from root to focused folder", () => {
    expect(buildBreadcrumbSegments("A/B/C", "MyVault")).toEqual([
      { label: "MyVault", path: "" },
      { label: "A", path: "A" },
      { label: "B", path: "A/B" },
      { label: "C", path: "A/B/C" },
    ]);
  });

  it("manages navigation history with back/forward, rename, and delete", () => {
    const history = new NavigationHistory();
    expect(history.current).toBe("");
    expect(history.canBack).toBe(false);

    history.push("Projects");
    history.push("Projects/Obsidian");
    expect(history.current).toBe("Projects/Obsidian");
    expect(history.back()).toBe("Projects");
    expect(history.canForward).toBe(true);
    expect(history.forward()).toBe("Projects/Obsidian");

    // 重命名祖先目录后同步历史栈
    history.syncRename("Projects", "Work");
    expect(history.current).toBe("Work/Obsidian");
    expect(history.back()).toBe("Work");
    expect(history.forward()).toBe("Work/Obsidian");

    // 删除当前目录时自动回退到父目录
    const fallback = history.syncDelete("Work/Obsidian");
    expect(fallback).toBe("Work");
    expect(history.current).toBe("Work");
  });

  it("highlights ONLY the single deepest visible collapsed ancestor of active note", () => {
    const activeNote = "A/B/C/note.md";

    // 1. 全部展开时：笔记本身可见，不高亮任何上级文件夹
    expect(findDeepestVisibleCollapsedAncestor(activeNote, "", () => false)).toBeNull();

    // 2. 仅最深文件夹 C 折叠时：只高亮 C（A、B 均不高亮）
    expect(
      findDeepestVisibleCollapsedAncestor(activeNote, "", (p) => p === "A/B/C")
    ).toBe("A/B/C");

    // 3. B 和 C 同时折叠时：C 被藏在 B 里面，只高亮当前肉眼可见的 B
    expect(
      findDeepestVisibleCollapsedAncestor(activeNote, "", (p) => p === "A/B" || p === "A/B/C")
    ).toBe("A/B");

    // 4. 最顶层 A 折叠时：只高亮 A
    expect(
      findDeepestVisibleCollapsedAncestor(activeNote, "", (p) => p === "A" || p === "A/B")
    ).toBe("A");

    // 5. 聚焦在 A/B 内部且 C 折叠时：只高亮聚焦区域内的 C
    expect(
      findDeepestVisibleCollapsedAncestor(activeNote, "A/B", (p) => p === "A/B/C")
    ).toBe("A/B/C");

    // 6. 聚焦在其它目录时：不高亮
    expect(
      findDeepestVisibleCollapsedAncestor(activeNote, "Other", () => true)
    ).toBeNull();
  });
});

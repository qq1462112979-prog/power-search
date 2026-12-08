import { describe, expect, it } from "vitest";
import {
  appendFilterToQuery,
  formatFilterToken,
  hasFilterValueInQuery,
  parseSearchQuery,
  removeChipFromQuery,
  splitFilterValues,
  toggleChipNegationInQuery,
  toggleFilterValueInQuery,
} from "../src/engine/queryParser";

describe("queryParser", () => {
  it("parses native Obsidian search operators, [property:value], and free terms", () => {
    const parsed = parseSearchQuery(
      '[status:done] [author:"张 三"] -tag:#归档 path:Projects/Obsidian file:插件 搜索 -草稿'
    );

    expect(parsed.terms).toEqual(["搜索"]);
    expect(parsed.excludedTerms).toEqual(["草稿"]);
    expect(parsed.chips).toHaveLength(5);

    expect(parsed.chips[0]).toMatchObject({
      kind: "property",
      key: "status",
      value: "done",
      negated: false,
    });
    expect(parsed.chips[1]).toMatchObject({
      kind: "property",
      key: "author",
      value: "张 三",
      negated: false,
    });
    expect(parsed.chips[2]).toMatchObject({
      kind: "tag",
      value: "归档",
      negated: true,
    });
    expect(parsed.chips[3]).toMatchObject({
      kind: "path",
      value: "Projects/Obsidian",
      negated: false,
    });
    expect(parsed.chips[4]).toMatchObject({
      kind: "file",
      value: "插件",
      negated: false,
    });
  });

  it("supports property existence filter [key] and inline #tag syntax", () => {
    const parsed = parseSearchQuery("[priority] #插件 全局");
    expect(parsed.chips).toHaveLength(2);
    expect(parsed.chips[0]).toMatchObject({
      kind: "property",
      key: "priority",
      value: "",
      negated: false,
    });
    expect(parsed.chips[1]).toMatchObject({
      kind: "tag",
      value: "插件",
      negated: false,
    });
    expect(parsed.terms).toEqual(["全局"]);
  });

  it("supports bidirectional visual chip add, remove, and negation toggle", () => {
    let q = "搜索";
    q = appendFilterToQuery(q, { kind: "property", key: "status", value: "in progress" });
    expect(q.trim()).toBe('搜索 [status:"in progress"]');

    // 重复添加同一筛选不会产生冗余
    const duplicated = appendFilterToQuery(q, {
      kind: "property",
      key: "status",
      value: "in progress",
    });
    expect(duplicated).toBe(q);

    // 切换为排除筛选
    const parsed1 = parseSearchQuery(q);
    const negatedQuery = toggleChipNegationInQuery(q, parsed1.chips[0]);
    expect(negatedQuery.trim()).toBe('搜索 -[status:"in progress"]');

    // 移除芯片后保留自由关键词
    const parsed2 = parseSearchQuery(negatedQuery);
    const removed = removeChipFromQuery(negatedQuery, parsed2.chips[0]);
    expect(removed).toBe("搜索");
  });

  it("formats tokens properly with quotes when spaces exist", () => {
    expect(formatFilterToken({ kind: "path", value: "My Notes/Work" })).toBe('path:"My Notes/Work"');
    expect(formatFilterToken({ kind: "tag", value: "#插件", negated: true })).toBe("-tag:#插件");
    expect(formatFilterToken({ kind: "property", key: "done", value: "" })).toBe("[done]");
  });

  it("parses Obsidian native emitted queries with quoted property keys and paths", () => {
    const parsed = parseSearchQuery('["type":"概念"] path:"20 总布置实务" tag:#底盘 ext:.PDF -ext:png');
    expect(parsed.chips).toHaveLength(5);
    expect(parsed.chips[0]).toMatchObject({ kind: "property", key: "type", value: "概念" });
    expect(parsed.chips[1]).toMatchObject({ kind: "path", value: "20 总布置实务" });
    expect(parsed.chips[2]).toMatchObject({ kind: "tag", value: "底盘" });
    expect(parsed.chips[3]).toMatchObject({ kind: "ext", value: "pdf", negated: false });
    expect(parsed.chips[4]).toMatchObject({ kind: "ext", value: "png", negated: true });
    expect(formatFilterToken({ kind: "ext", value: ".PDF" })).toBe("ext:pdf");
  });

  it("supports multi-value OR syntax, auto-merging same-field filters, mtime: and link:", () => {
    // 1. 解析多值与新增谓词
    const parsed = parseSearchQuery(
      '[type:概念|规范] ext:md,pdf #底盘|#车身 mtime:7d -link:旧架构'
    );
    expect(parsed.chips).toHaveLength(5);
    expect(parsed.chips[0]).toMatchObject({ kind: "property", key: "type", value: "概念|规范" });
    expect(parsed.chips[1]).toMatchObject({ kind: "ext", value: "md|pdf" });
    expect(parsed.chips[2]).toMatchObject({ kind: "tag", value: "底盘|车身" });
    expect(parsed.chips[3]).toMatchObject({ kind: "mtime", value: "7d", negated: false });
    expect(parsed.chips[4]).toMatchObject({ kind: "link", value: "旧架构", negated: true });
    expect(splitFilterValues("md,pdf", "ext")).toEqual(["md", "pdf"]);

    // 2. 同字段正向连续追加自动合并为多值 OR
    let q = "[type:概念]";
    q = appendFilterToQuery(q, { kind: "property", key: "type", value: "规范" });
    expect(q.trim()).toBe("[type:概念|规范]");
    // 重复添加已有子值不产生重复
    expect(appendFilterToQuery(q, { kind: "property", key: "type", value: "概念" })).toBe(q);

    // 3. ext 自动合并为多值 OR
    let extQ = appendFilterToQuery("", { kind: "ext", value: "md" });
    extQ = appendFilterToQuery(extQ, { kind: "ext", value: "pdf" });
    expect(extQ.trim()).toBe("ext:md|pdf");

    // 4. 同向 mtime 自动替换而不是叠加冲突条件
    let timeQ = appendFilterToQuery("底盘", { kind: "mtime", value: "7d" });
    timeQ = appendFilterToQuery(timeQ, { kind: "mtime", value: "30d" });
    expect(timeQ.trim()).toBe("底盘 mtime:30d");

    // 5. 连续多选 Toggle：点选合并，再点精准取消单个子值，全部取消则移除整颗芯片
    let toggleQ = toggleFilterValueInQuery("", { kind: "ext", value: "md" });
    toggleQ = toggleFilterValueInQuery(toggleQ, { kind: "ext", value: "pdf" });
    expect(toggleQ.trim()).toBe("ext:md|pdf");
    expect(hasFilterValueInQuery(toggleQ, { kind: "ext", value: "pdf" })).toBe(true);

    toggleQ = toggleFilterValueInQuery(toggleQ, { kind: "ext", value: "md" });
    expect(toggleQ.trim()).toBe("ext:pdf");
    expect(hasFilterValueInQuery(toggleQ, { kind: "ext", value: "md" })).toBe(false);

    toggleQ = toggleFilterValueInQuery(toggleQ, { kind: "ext", value: "pdf" });
    expect(toggleQ.trim()).toBe("");

    // 6. 排除态同向合并与逐项取消（德摩根律）
    let negQ = toggleFilterValueInQuery("", { kind: "ext", value: "png", negated: true });
    negQ = toggleFilterValueInQuery(negQ, { kind: "ext", value: "lnk", negated: true });
    expect(negQ.trim()).toBe("-ext:png|lnk");
    negQ = toggleFilterValueInQuery(negQ, { kind: "ext", value: "png", negated: true });
    expect(negQ.trim()).toBe("-ext:lnk");
  });
});

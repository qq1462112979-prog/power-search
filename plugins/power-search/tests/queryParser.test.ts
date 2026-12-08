import { describe, expect, it } from "vitest";
import {
  appendFilterToQuery,
  formatFilterToken,
  parseSearchQuery,
  removeChipFromQuery,
  toggleChipNegationInQuery,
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
});

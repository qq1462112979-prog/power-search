import { describe, expect, it } from "vitest";
import { findContentSnippet, matchSingleToken, prepareText } from "../src/engine/pinyinMatcher";

describe("pinyinMatcher", () => {
  it("matches Chinese initials, full Pinyin, and mixed Pinyin accurately", () => {
    const prepared = prepareText("Obsidian插件开发笔记");

    // 拼音首字母匹配
    const initials = matchSingleToken(prepared, "cjkfbj", true);
    expect(initials).not.toBeNull();
    expect(initials?.ranges).toEqual([[8, 14]]);

    // 全拼匹配
    const full = matchSingleToken(prepared, "biji", true);
    expect(full).not.toBeNull();
    expect(full?.ranges).toEqual([[12, 14]]);

    // 混拼匹配（全拼 + 首字母前缀）
    const mixed = matchSingleToken(prepared, "obs插件", true);
    expect(mixed).not.toBeNull();

    const partialEnd = matchSingleToken(prepared, "bij", true);
    expect(partialEnd).not.toBeNull();
    expect(partialEnd?.ranges).toEqual([[12, 14]]);
  });

  it("handles polyphonic Chinese characters (多音字)", () => {
    const prepared = prepareText("重要银行系统");

    expect(matchSingleToken(prepared, "zhongyao", true)).not.toBeNull();
    expect(matchSingleToken(prepared, "chong", true)).not.toBeNull();
    expect(matchSingleToken(prepared, "yinhang", true)).not.toBeNull();
    expect(matchSingleToken(prepared, "yhxt", true)).not.toBeNull();
  });

  it("ranks direct matches higher than pinyin and subsequence matches", () => {
    const prepared = prepareText("全局搜索优化");
    const direct = matchSingleToken(prepared, "搜索", true);
    const py = matchSingleToken(prepared, "ss", true);
    const subseq = matchSingleToken(prepared, "qsy", true);

    expect(direct).not.toBeNull();
    expect(py).not.toBeNull();
    expect(subseq).not.toBeNull();
    expect(direct!.score).toBeGreaterThan(py!.score);
    expect(py!.score).toBeGreaterThan(subseq!.score);
  });

  it("extracts content snippet with line number and highlight ranges", () => {
    const content = "第一行说明\n第二行包含快速切换与全局搜索逻辑\n第三行结尾";
    const info = findContentSnippet(content, content.toLowerCase(), ["全局搜索"]);

    expect(info).not.toBeNull();
    expect(info?.line).toBe(1);
    expect(info?.snippet).toContain("全局搜索");
    expect(info?.ranges.length).toBeGreaterThan(0);
  });
});

import { describe, expect, it } from "vitest";
import { UnifiedSearchIndex } from "../src/engine/searchIndex";

interface MockFileSpec {
  path: string;
  basename: string;
  extension?: string;
  mtime?: number;
  content: string;
  frontmatter?: Record<string, unknown>;
  tags?: string[];
  headings?: string[];
}

function createMockApp(specs: MockFileSpec[]) {
  const files = specs.map((s) => ({
    path: s.path,
    basename: s.basename,
    extension: s.extension ?? "md",
    stat: { mtime: s.mtime ?? Date.now() },
  }));

  const specByPath = new Map(specs.map((s) => [s.path, s]));

  return {
    vault: {
      getFiles: () => files,
      cachedRead: async (file: { path: string }) => specByPath.get(file.path)?.content ?? "",
    },
    metadataCache: {
      getFileCache: (file: { path: string }) => {
        const spec = specByPath.get(file.path);
        if (!spec) return null;
        return {
          frontmatter: spec.frontmatter,
          tags: (spec.tags ?? []).map((t) => ({ tag: t.startsWith("#") ? t : `#${t}` })),
          headings: (spec.headings ?? []).map((h, i) => ({ heading: h, level: (i % 3) + 1 })),
        };
      },
    },
  };
}

describe("UnifiedSearchIndex integration", () => {
  it("supports multi-word unordered search across path, basename, alias, property, tag, and content", async () => {
    const app = createMockApp([
      {
        path: "Projects/Obsidian/全局搜索优化.md",
        basename: "全局搜索优化",
        content: "---\nstatus: doing\n---\n这里是统一检索引擎与双链补全的设计文档。",
        frontmatter: { status: "doing", aliases: ["PowerSearch", "超级搜索"], tags: ["插件"] },
        headings: ["交互方案", "性能优化"],
      },
      {
        path: "Archive/旧方案草稿.md",
        basename: "旧方案草稿",
        content: "早期搜索测试记录",
        frontmatter: { status: "archived", tags: ["归档"] },
        headings: ["历史记录"],
      },
    ]);

    const index = new UnifiedSearchIndex(app as never);
    await index.buildFullIndex();
    expect(index.documentCount).toBe(2);

    // 1. 多词乱序 + 拼音首字母跨路径与文件名命中
    const multiWord = index.search("ssyh obs", { mode: "switcher", enablePinyin: true });
    expect(multiWord).toHaveLength(1);
    expect(multiWord[0].doc.basename).toBe("全局搜索优化");

    // 2. 属性语法 [status:doing] + 正文关键词 + 排除标签
    const filtered = index.search("[status:doing] 双链 -tag:#归档", {
      mode: "global",
      enablePinyin: true,
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].snippet).toContain("双链补全");

    // 3. 别名拼音模糊命中（同时验证 [[ 补全复用同一引擎）
    const wikiMatches = index.searchForWikiLink("cjss", true);
    expect(wikiMatches).toHaveLength(1);
    expect(wikiMatches[0].matchedAlias?.text).toBe("超级搜索");

    // 4. 可视化筛选元数据统计
    const catalog = index.getFacetCatalog();
    expect(catalog.folders).toContain("Projects/Obsidian");
    expect(catalog.tags.some((t) => t.tag === "插件")).toBe(true);
    expect(catalog.properties.some((p) => p.key === "status" && p.values.includes("doing"))).toBe(
      true
    );
  });
});

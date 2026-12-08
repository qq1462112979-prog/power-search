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

  it("extracts multiple content snippets with accurate frontmatter line offsets and keeps switcher strictly metadata-only", async () => {
    const app = createMockApp([
      {
        path: "Chassis/制动系统说明.md",
        basename: "制动系统说明",
        // 3 lines of frontmatter (lines 0,1,2) -> body starts at line 3
        content: [
          "---",
          "type: 概念",
          "---",
          "第一段介绍液压原理。",
          "中间无关行。",
          "第三段再次讨论液压管路布置。",
        ].join("\n"),
        frontmatter: { type: "概念", tags: ["底盘"] },
        headings: ["液压架构"],
      },
    ]);

    const index = new UnifiedSearchIndex(app as never);
    await index.buildFullIndex();

    // 全局搜索：应命中 2 处正文片段，且真实行号分别为 3 和 5（0-based，已加 Frontmatter 3 行偏移）
    const globalRes = index.search("液压", { mode: "global", enablePinyin: true });
    expect(globalRes).toHaveLength(1);
    expect(globalRes[0].totalContentMatches).toBe(2);
    expect(globalRes[0].snippets).toHaveLength(2);
    expect(globalRes[0].snippets[0].line).toBe(3);
    expect(globalRes[0].snippets[1].line).toBe(5);

    // 快速切换：仅搜文件名/别名/路径，不应被正文/标题/标签关键词污染
    const switcherRes = index.search("液压", { mode: "switcher", enablePinyin: true });
    expect(switcherRes).toHaveLength(0);
  });

  it("ranks high-density BM25 content, .md over attachments, backlinks, ext filter, and natural-number sort", async () => {
    const longPadding = "无关填充内容。".repeat(300);
    const app = createMockApp([
      {
        path: "Assets/底盘架构.png",
        basename: "底盘架构",
        extension: "png",
        content: "",
      },
      {
        path: "Notes/底盘架构.md",
        basename: "底盘架构",
        extension: "md",
        content: "底盘架构核心文档。",
      },
      {
        path: "Notes/2 转向系统.md",
        basename: "2 转向系统",
        extension: "md",
        content: "液压 液压 液压 液压 液压 核心说明。",
      },
      {
        path: "Notes/10 冗长会议纪要.md",
        basename: "10 冗长会议纪要",
        extension: "md",
        content: `${longPadding}\n顺便提了一句液压。\n${longPadding}`,
      },
    ]);

    // 模拟双链入链：Notes/底盘架构.md 被 3 篇笔记引用
    (app.metadataCache as Record<string, unknown>).resolvedLinks = {
      "Notes/2 转向系统.md": { "Notes/底盘架构.md": 1 },
      "Notes/10 冗长会议纪要.md": { "Notes/底盘架构.md": 1 },
    };

    const index = new UnifiedSearchIndex(app as never);
    await index.buildFullIndex();

    // 1. 同名 .md 笔记应排在 .png 附件之前
    const sameName = index.search("底盘架构", { mode: "global" });
    expect(sameName[0].doc.extension).toBe("md");
    expect(sameName[1].doc.extension).toBe("png");

    // 2. ext:png 精确过滤文件后缀
    const pngOnly = index.search("ext:png", { mode: "global" });
    expect(pngOnly).toHaveLength(1);
    expect(pngOnly[0].doc.path).toBe("Assets/底盘架构.png");

    // 3. BM25 词频与文档长度归一化：短文高频命中排在万字长文偶发 1 次命中之前
    const contentRank = index.search("液压", { mode: "global" });
    expect(contentRank).toHaveLength(2);
    expect(contentRank[0].doc.basename).toBe("2 转向系统");

    // 4. 自然数字文件名排序：2 转向系统 排在 10 冗长会议纪要 之前
    const nameSorted = index.search("ext:md", { mode: "global", sortMode: "name-asc" });
    expect(nameSorted.map((r) => r.doc.basename)).toEqual([
      "2 转向系统",
      "10 冗长会议纪要",
      "底盘架构",
    ]);

    // 5. FacetCatalog 包含文件后缀统计
    const catalog = index.getFacetCatalog();
    expect(catalog.extensions.some((e) => e.ext === "md" && e.count === 3)).toBe(true);
    expect(catalog.extensions.some((e) => e.ext === "png" && e.count === 1)).toBe(true);
  });
});

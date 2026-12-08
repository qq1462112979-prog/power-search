import { describe, expect, it } from "vitest";
import { exportQueryToBaseYaml } from "../src/engine/baseExporter";

describe("baseExporter", () => {
  it("translates multi-value OR chips, exclusions, empty properties, mtime, link, sort and groupBy into valid .base YAML", () => {
    const fixedNow = new Date(2026, 11, 8, 12, 0, 0).getTime(); // 2026-12-08
    const result = exportQueryToBaseYaml({
      rawQuery:
        '[笔记类型:概念|规范] -[status] ext:md,pdf path:"20 总布置实务" -tag:#归档 mtime:7d link:制动规范',
      filterLogic: "and",
      sortMode: "name-asc",
      groupMode: "folder",
      viewName: "总布置有效规范",
      now: fixedNow,
    });

    expect(result.translatedCount).toBe(7);
    expect(result.warnings).toHaveLength(0);

    // 验证关键 Obsidian Bases 原生语法
    expect(result.yaml).toContain("filters:");
    expect(result.yaml).toContain('笔记类型.contains("概念")');
    expect(result.yaml).toContain('笔记类型.contains("规范")');
    expect(result.yaml).toContain("status.isEmpty()");
    expect(result.yaml).toContain('file.ext == "md"');
    expect(result.yaml).toContain('file.ext == "pdf"');
    expect(result.yaml).toContain('file.inFolder("20 总布置实务")');
    expect(result.yaml).toContain(`'!file.hasTag("归档")'`);
    expect(result.yaml).toContain('file.mtime >= now() - "7 days"');
    expect(result.yaml).toContain('file.hasLink("制动规范")');

    // 验证 groupBy 与 sort
    expect(result.yaml).toContain("groupBy:");
    expect(result.yaml).toContain("property: file.folder");
    expect(result.yaml).toContain("property: file.name");
    expect(result.yaml).toContain("direction: ASC");
  });

  it("preserves OR positive chips with global AND exclusions and reports warnings for full-text/free terms", () => {
    const result = exportQueryToBaseYaml({
      rawQuery: "tag:#底盘 [type:概念] -ext:png content:液压 悬架",
      filterLogic: "or",
      groupMode: "property:type",
    });

    expect(result.translatedCount).toBe(3);
    expect(result.warnings.length).toBeGreaterThanOrEqual(2);
    // 顶层应为 and: [ { or: [tag, prop] }, file.ext != "png" ]
    expect(result.yaml).toContain("  and:");
    expect(result.yaml).toContain("    - or:");
    expect(result.yaml).toContain('file.hasTag("底盘")');
    expect(result.yaml).toContain('type.contains("概念")');
    expect(result.yaml).toContain('file.ext != "png"');
    expect(result.yaml).toContain("property: type");
  });
});

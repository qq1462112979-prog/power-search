export type SearchMode = "global" | "switcher";

export type OpenTargetMode = "current" | "new-tab" | "split-right";

export type SearchSortMode =
  | "relevance"
  | "mtime-desc"
  | "mtime-asc"
  | "name-asc"
  | "name-desc"
  | "matches-desc";

export type MatchRange = [number, number];

export type FilterKind = "path" | "tag" | "file" | "content" | "property" | "ext";

export interface FilterChip {
  /** 唯一标识，用于 UI 渲染与双向删除 */
  id: string;
  kind: FilterKind;
  /** property 类型时存放属性名，其它类型为空 */
  key?: string;
  /** 筛选值（对于仅检查属性存在的 [status]，value 可为空字符串） */
  value: string;
  negated: boolean;
  /** 原始输入中的完整语法文本，例如 `[status:done]` 或 `tag:#插件` */
  raw: string;
  /** 在原始输入字符串中的起止偏移，便于精确移除 */
  start: number;
  end: number;
}

export interface ParsedQuery {
  raw: string;
  terms: string[];
  excludedTerms: string[];
  chips: FilterChip[];
}

export interface PreparedChar {
  original: string;
  lower: string;
  isZh: boolean;
  /** 汉字对应所有读音（无声调小写）；非汉字为 [lower] */
  pinyins: string[];
}

export interface PreparedText {
  text: string;
  lower: string;
  chars: PreparedChar[];
  /** 首字母拼接串（用于快速初筛与子序列回退） */
  initials: string;
}

export interface IndexedDocument {
  path: string;
  basename: string;
  folder: string;
  extension: string;
  mtime: number;
  aliases: string[];
  /** 不含前导 # 的标签列表 */
  tags: string[];
  headings: string[];
  /** 带层级的预计算标题（用于 H1 > H2 > H3 相关性加权） */
  headingEntries: { text: string; level: number; prepared: PreparedText }[];
  /** 被其他笔记双链引用的入链计数（用于核心知识节点温和加权） */
  backlinkCount: number;
  /** Frontmatter 属性表：key 统一保留原名与小写检索，value 扁平化为字符串数组 */
  properties: Record<string, string[]>;
  /** 去除 Frontmatter 后的纯正文 */
  content: string;
  contentLower: string;
  /** Frontmatter 占用的行数偏移，保证跳转行号与真实文件行一致 */
  contentLineOffset: number;
  /** 预计算拼音结构，加速上千篇笔记的实时检索 */
  preparedBasename: PreparedText;
  preparedFolder: PreparedText;
  preparedAliases: PreparedText[];
  preparedHeadings: PreparedText[];
}

export interface ContentSnippetMatch {
  snippet: string;
  ranges: MatchRange[];
  /** 0-based 真实文件行号（已包含 Frontmatter 偏移） */
  line: number;
}

export interface SearchMatchDetail {
  doc: IndexedDocument;
  score: number;
  matchedFields: Set<"basename" | "alias" | "folder" | "heading" | "tag" | "property" | "content">;
  basenameRanges: MatchRange[];
  folderRanges: MatchRange[];
  matchedAlias?: { text: string; ranges: MatchRange[] };
  matchedHeading?: { text: string; ranges: MatchRange[] };
  snippet?: string;
  snippetRanges?: MatchRange[];
  matchedLine?: number;
  /** 文件内多处正文命中片段（供独立全局搜索页按文件分组展示） */
  snippets: ContentSnippetMatch[];
  /** 正文实际命中总行数（可能大于展示上限） */
  totalContentMatches: number;
}

export interface FacetCatalog {
  folders: string[];
  tags: { tag: string; count: number }[];
  properties: { key: string; values: string[]; count: number }[];
  extensions: { ext: string; count: number }[];
}

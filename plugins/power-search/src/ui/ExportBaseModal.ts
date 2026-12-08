import { App, Modal, Notice, normalizePath, setIcon, TFile } from "obsidian";
import { BaseExportInput, exportQueryToBaseYaml } from "../engine/baseExporter";
import type PowerSearchPlugin from "../main";

/**
 * 探测库内已有 .base 文件分布最多的目录，作为首次导出默认目录建议
 */
function detectDefaultBaseFolder(app: App): string {
  const folderCounts = new Map<string, number>();
  for (const file of app.vault.getFiles()) {
    if (file.extension.toLowerCase() !== "base") continue;
    const idx = file.path.lastIndexOf("/");
    const folder = idx === -1 ? "" : file.path.slice(0, idx);
    folderCounts.set(folder, (folderCounts.get(folder) ?? 0) + 1);
  }
  let bestFolder = "";
  let bestCount = 0;
  for (const [folder, count] of folderCounts.entries()) {
    if (count > bestCount) {
      bestCount = count;
      bestFolder = folder;
    }
  }
  return bestFolder;
}

/**
 * 递归确保目标父目录存在
 */
async function ensureFolderExists(app: App, folderPath: string): Promise<void> {
  const clean = normalizePath(folderPath).replace(/^\/+|\/+$/g, "");
  if (!clean) return;
  const parts = clean.split("/");
  let acc = "";
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    const existing = app.vault.getAbstractFileByPath(acc);
    if (!existing) {
      await app.vault.createFolder(acc);
    }
  }
}

/**
 * 将当前 Power Search 检索条件一键沉淀为合法 Obsidian .base 文件的轻量弹窗
 */
export class ExportBaseModal extends Modal {
  private plugin: PowerSearchPlugin;
  private exportInput: BaseExportInput;

  constructor(app: App, plugin: PowerSearchPlugin, exportInput: BaseExportInput) {
    super(app);
    this.plugin = plugin;
    this.exportInput = exportInput;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl.addClass("ps-export-base-modal");

    const initialExport = exportQueryToBaseYaml(this.exportInput);

    // 标题栏
    const headerEl = contentEl.createDiv({ cls: "ps-export-header" });
    const iconSpan = headerEl.createSpan({ cls: "ps-export-header-icon" });
    setIcon(iconSpan, "database");
    headerEl.createSpan({ cls: "ps-export-title", text: "导出为 Obsidian .base 数据库视图" });

    // 表单区：文件名 + 视图名 + 保存目录
    const formEl = contentEl.createDiv({ cls: "ps-export-form" });

    const nameField = formEl.createDiv({ cls: "ps-export-field" });
    nameField.createEl("label", { cls: "ps-export-label", text: "文件名（自动补全 .base）" });
    const fileNameInput = nameField.createEl("input", {
      cls: "ps-popover-input ps-export-input",
      attr: { type: "text", spellcheck: "false", placeholder: "例如：常用知识视图" },
    });
    fileNameInput.value = initialExport.suggestedFileName;

    const folderField = formEl.createDiv({ cls: "ps-export-field" });
    folderField.createEl("label", {
      cls: "ps-export-label",
      text: "保存目录（留空则保存在库根目录）",
    });
    const folderInput = folderField.createEl("input", {
      cls: "ps-popover-input ps-export-input",
      attr: { type: "text", spellcheck: "false", placeholder: "例如：Databases/Views" },
    });
    folderInput.value =
      this.plugin.settings.lastBaseExportFolder || detectDefaultBaseFolder(this.app);

    // 不可映射项提示（如正文全文词 / 拼音词）
    const warningsEl = contentEl.createDiv({ cls: "ps-export-warnings is-hidden" });

    // YAML 实时预览区
    const previewHead = contentEl.createDiv({ cls: "ps-export-preview-head" });
    previewHead.createSpan({ cls: "ps-export-label", text: "生成的 .base YAML 预览" });
    const copyBtn = previewHead.createSpan({
      cls: "ps-export-copy-btn",
      text: "复制 YAML",
      attr: { role: "button", tabindex: "0" },
    });

    const previewTextarea = contentEl.createEl("textarea", {
      cls: "ps-export-preview-code",
      attr: { spellcheck: "false", rows: "12" },
    });

    const refreshPreview = () => {
      const cleanName = fileNameInput.value.trim().replace(/\.base$/i, "");
      const res = exportQueryToBaseYaml({
        ...this.exportInput,
        viewName: cleanName || initialExport.suggestedFileName,
      });
      previewTextarea.value = res.yaml;

      warningsEl.empty();
      if (res.warnings.length > 0) {
        warningsEl.removeClass("is-hidden");
        for (const msg of res.warnings) {
          warningsEl.createDiv({ cls: "ps-export-warning-item", text: `提示：${msg}` });
        }
      } else {
        warningsEl.addClass("is-hidden");
      }
    };

    fileNameInput.addEventListener("input", refreshPreview);
    refreshPreview();

    copyBtn.addEventListener("click", async (evt) => {
      evt.preventDefault();
      try {
        await navigator.clipboard.writeText(previewTextarea.value);
        new Notice("已复制 .base YAML 到剪贴板，可直接粘贴到 ```base 代码块中。");
      } catch {
        new Notice("复制失败，请手动全选预览框内容复制。");
      }
    });

    // 底部操作按钮
    const footerEl = contentEl.createDiv({ cls: "ps-export-footer" });
    const cancelBtn = footerEl.createSpan({
      cls: "ps-export-cancel-btn",
      text: "取消",
      attr: { role: "button", tabindex: "0" },
    });
    cancelBtn.addEventListener("click", () => this.close());

    const createBtn = footerEl.createSpan({
      cls: "ps-popover-confirm ps-export-submit-btn",
      text: "创建并打开 .base",
      attr: { role: "button", tabindex: "0" },
    });

    const doExport = async () => {
      const rawName = fileNameInput.value.trim().replace(/\.base$/i, "");
      if (!rawName) {
        new Notice("请输入有效的 .base 文件名。");
        fileNameInput.focus();
        return;
      }
      if (/[\\/:*?"<>|]/.test(rawName)) {
        new Notice('文件名不能包含 \\ / : * ? " < > | 等非法字符。');
        fileNameInput.focus();
        return;
      }

      const rawFolder = folderInput.value.trim().replace(/^\/+|\/+$/g, "");
      const fullPath = normalizePath(rawFolder ? `${rawFolder}/${rawName}.base` : `${rawName}.base`);

      const existing = this.app.vault.getAbstractFileByPath(fullPath);
      if (existing) {
        new Notice(`文件已存在：${fullPath}，请更换文件名以免覆盖已有数据库。`);
        fileNameInput.focus();
        fileNameInput.select();
        return;
      }

      try {
        if (rawFolder) {
          await ensureFolderExists(this.app, rawFolder);
        }
        const createdFile: TFile = await this.app.vault.create(fullPath, previewTextarea.value);
        this.plugin.settings.lastBaseExportFolder = rawFolder;
        void this.plugin.saveSettingsQuiet();

        this.close();
        new Notice(`已创建数据库视图：${createdFile.path}`);
        const leaf = this.app.workspace.getLeaf("tab");
        await leaf.openFile(createdFile);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`创建 .base 文件失败：${message}`);
      }
    };

    createBtn.addEventListener("click", () => void doExport());
    fileNameInput.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter") {
        evt.preventDefault();
        void doExport();
      }
    });
    folderInput.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter") {
        evt.preventDefault();
        void doExport();
      }
    });

    requestAnimationFrame(() => {
      fileNameInput.focus();
      fileNameInput.select();
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

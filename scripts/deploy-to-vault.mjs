#!/usr/bin/env node
/**
 * 一键将两个已构建好的 Obsidian 插件部署到指定本地 Vault 的 .obsidian/plugins/ 目录
 *
 * 用法示例：
 *   node scripts/deploy-to-vault.mjs "D:\MyObsidianVault"
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const vaultPath = process.argv[2];
if (!vaultPath) {
  console.error("错误：请传入你的 Obsidian Vault 根目录路径。");
  console.error('示例：node scripts/deploy-to-vault.mjs "D:\\Notes\\MyVault"');
  process.exit(1);
}

const resolvedVault = path.resolve(vaultPath);
if (!fs.existsSync(resolvedVault)) {
  console.error(`错误：找不到指定的 Vault 目录：${resolvedVault}`);
  process.exit(1);
}

const plugins = ["folder-focus-explorer", "power-search"];
const requiredFiles = ["manifest.json", "main.js", "styles.css"];
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");

for (const pluginId of plugins) {
  const srcDir = path.join(repoRoot, "plugins", pluginId);
  const destDir = path.join(resolvedVault, ".obsidian", "plugins", pluginId);

  for (const file of requiredFiles) {
    const srcFile = path.join(srcDir, file);
    if (!fs.existsSync(srcFile)) {
      console.error(`错误：插件 ${pluginId} 缺少构建产物 ${file}，请先执行 npm run build。`);
      process.exit(1);
    }
  }

  fs.mkdirSync(destDir, { recursive: true });
  for (const file of requiredFiles) {
    fs.copyFileSync(path.join(srcDir, file), path.join(destDir, file));
  }
  console.log(`已部署插件 ${pluginId} -> ${destDir}`);
}

console.log("部署完成！请在 Obsidian 的「设置 → 第三方插件」中刷新并启用这两个插件。");

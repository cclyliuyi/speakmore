# 上游选择性同步规范与水位线台账

本仓库为 SpeakMore 个人定制分支（`origin` → `cclyliuyi/speakmore`），已默认关闭对原版 `dl.zephyrxiang.com` 的在线检查与自动更新，避免原版升级覆盖个人增强能力。当原版（`upstream` → `zephyr4123/speakmore`）有值得吸收的新特性或修复时，遵循下述**只读比对 → 择优移植 → 全量门禁 → 本机安全升级**流程。

---

## 1. 文件分区规则（防冲突边界）

- **可直接 `git cherry-pick -x` 的独立区**：
  - 界面与样式微调、与定制主链路无交叉的 Bug 修复、新增云端模型适配器或单测等。
- **定制保护区（禁止直接覆盖，只能语义移植）**：
  - 本地模型清单与动态热词预算：`src/models/catalog.mjs`
  - 动态热词排序与纠错自学习：`src/vocabulary/rank.mjs`、`src/vocabulary/learn.mjs`、`src/storage/corrections.mjs`、`src/storage/paths.mjs`、`src/app/edit-tracker.mjs`
  - 两跳与直出上下文/错词注入链路：`src/server/refine/{local,polisher,refiner}.mjs`、`src/server/tasks/**`、`src/server/server.mjs`
  - 窗口上下文采集：`native/windows/main.go`
  - 开关机/服务模型切换记账：`src/app/service.mjs`
  - Fork 更新隔离与仓库地址：`src/app/main.mjs`、`src/app/updates.mjs`、`src/cli/main.mjs`、`src/update/{index,background}.mjs`、`src/renderer/hub/settings.mjs`、`src/i18n/locales/*.mjs`

> 严禁直接执行 `git merge upstream/main` 或盲目接受 upstream 的 `--theirs`。

---

## 2. 标准同步步骤

1. **拉取上游并对比自上次水位线以来的增量提交**：
   ```powershell
   git fetch upstream
   git log --oneline <上次水位线SHA>..upstream/main
   ```
2. **开临时同步分支并逐项挑选**：
   - 先决定哪些提交吸收（独立 Bug 修复 / 性能 / UI 优化），哪些跳过（原版发版脚本、版本号、自动更新地址调整）。
   - 对无冲突提交执行 `git cherry-pick -x <sha>`；涉及定制保护区时按差异手工合并。
3. **跑通完整验证门禁**：
   - 若修改了中文/英文 i18n，先执行 `npm run i18n:zh-tw`
   - 格式与静态检查：`npx biome check .`
   - Go 助手测试：`$env:PATH = "e:\SpeakMore\.tools\go\bin;$env:PATH"; npm run test:native`
   - Node 全量单测（含自定义更新拦截与 1.7B 记账回归测试）
4. **更新本文件下方的水位线台账，合并进主分支并运行本机安全升级脚本**：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/dev/upgrade-local.ps1
   ```
   该脚本会先记录 `settings.json`、`vocabulary.json`、`*-key.bin` 的 SHA-256，在安装与重启后逐一复核零改动。

---

## 3. 上游同步水位线台账

| 日期 | 同步前上游水位线 (`upstream/main`) | 本地基准版本 | 已吸收提交 | 跳过提交与备注 |
| --- | --- | --- | --- | --- |
| 2026-11-30 | `176d619181bf1140b5a6dc69feb1ceb5a98bf67b` | `v0.23.1` | 初始分叉基线（2026-11-09 上游提交） | 在此基础上叠加光标上下文感知、贴字自动学习词库、错词对齐映射、Qwen3-ASR 1.7B 接入与动态热词路由，并关闭上游自动更新 |

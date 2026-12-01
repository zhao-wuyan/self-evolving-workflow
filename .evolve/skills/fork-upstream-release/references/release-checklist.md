# 发布与校验清单

本参考服务于 `fork-upstream-release` Skill 的第 4 步与第 5 步，对应仓库工作流 `.github/workflows/cli-release.yml` 与 `.github/workflows/omp-release.yml`。

## 发布前门禁核验

在推送任何分支或 tag 前，逐项核验：

| 检查项 | 通用 CLI（`feat/openviking-integration`） | OMP 插件（`omp-plugin-integration`） |
| --- | --- | --- |
| 分支与工作区 | 位于 `feat/openviking-integration`，工作区干净 | 位于 `omp-plugin-integration`，工作区干净，且包含上游 `v<X.Y.Z>` 祖先提交 |
| `package.json` | `version` 等于 `<X.Y.Z>`；**不含** `omp` 字段 | `version` 等于 `<X.Y.Z>`；**包含** `omp.extensions` |
| `npm pack --dry-run --json` | 含 `dist/workflow-cli.js`、`skills/ew-orchestrate/SKILL.md`；**不含** `dist/omp-extension.js`、`skills/release-gate/`、`.evolve/` | 含 `dist/workflow-cli.js`、`dist/omp-extension.js`、`skills/ew-orchestrate/SKILL.md`；**不含** `skills/release-gate/`、`.evolve/` |
| 构建与测试 | `npm run build`、`npm run test:ew-layout` 及受影响测试通过 | `npm run build`、`node --test test/omp-plugin.test.mjs` 及受影响测试通过 |

*Done when*：待发布目标对应的每一行门禁均已实测通过并记录结果。

## Tag 与包版本规范

- **通用 CLI**：
  - Tag 格式：`cli-v<X.Y.Z>.<N>`（如 `cli-v0.8.0.1`，`<N>` 为从 1 递增的正整数修订号）。
  - 生成包版本：`<X.Y.Z>-cli.<N>`；附件名：`self-evolving-workflow-cli.tgz`；滚动入口：`cli-latest`。
  - 查询当前最大修订号：`git tag -l "cli-v<X.Y.Z>.*" --sort=-version:refname`。
- **OMP 插件**：
  - Tag 格式：`omp-v<X.Y.Z>.<N>`（如 `omp-v0.8.0.2`，`<N>` 为从 1 递增的正整数修订号）。
  - 生成包版本：`<X.Y.Z>-omp.<N>`；附件名：`self-evolving-workflow-omp.tgz`；滚动入口：`omp-latest`。
  - 查询当前最大修订号：`git tag -l "omp-v<X.Y.Z>.*" --sort=-version:refname`。
- **仅发布有改动的线**：若本次仅修改 OMP 分支且 `feat/openviking-integration` 无新提交，仅推送并发布 `omp-v*`，不重复打 `cli-v*`。

*Done when*：新 tag 与既有远端/本地 tag 无冲突且版本号与 `package.json` 对齐。

## Release 说明补写模板

GitHub Actions 默认只写入来源提交与包版本元信息；流水线成功后，将说明文件写入当前会话的 `scratch/` 目录（避免污染仓库工作区），保留原始首行元信息并在下方追加 `## 更新内容`：

1. **通用 CLI 固定版（`cli-v<X.Y.Z>.<N>`）与滚动版（`cli-latest`）**：
   - 先回读 Actions 生成的原始正文：`gh release view <tag> -R zhao-wuyan/self-evolving-workflow --json body --jq '.body'`
   - 保留首行 `来源：feat/openviking-integration (<SHA>)。包版本：<X.Y.Z>-cli.<N>。安装：...`
   - 追加 `## 更新内容`，用 3–6 条简洁中文要点列出同步的上游版本与本分支核心变更。
   - 执行 `gh release edit <tag> -R zhao-wuyan/self-evolving-workflow --notes-file <scratch-file>`（同步更新 `cli-latest`）。
2. **OMP 插件固定版（`omp-v<X.Y.Z>.<N>`）与滚动版（`omp-latest`）**：
   - 先回读原始正文并保留首行 `来源：omp-plugin-integration (<SHA>)。上游基线：[v<X.Y.Z>](...)。包版本：<X.Y.Z>-omp.<N>。`
   - 追加 `## 更新内容`，用 3–6 条简洁中文要点列出本次 OMP 新增/修复能力与上游同步摘要。
   - 执行 `gh release edit <tag> -R zhao-wuyan/self-evolving-workflow --notes-file <scratch-file>`（同步更新 `omp-latest`）。
3. **发布后回读核验**：
   - 执行 `gh release view <tag> -R zhao-wuyan/self-evolving-workflow --json url,tagName,name,assets,body`（以及对应的 `cli-latest` / `omp-latest`），确认附件名与更新说明均已生效。

*Done when*：所有本次发布的固定版与滚动版 Release 均已回读确认标题、附件与中文更新内容完整。

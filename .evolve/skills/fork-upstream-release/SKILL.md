---
name: fork-upstream-release
disable-model-invocation: true
description: "【Fork 上游同步与双线发版：同步上游并发布 CLI 与 OMP 版本】Sync upstream catlog22/self-evolving-workflow into feat/openviking-integration and omp-plugin-integration, verify branch and package boundaries, and publish cli-v* / omp-v* GitHub Releases with Chinese release notes."
argument-hint: "[sync | release | sync-and-release] [--target cli|omp|both] [--upstream <tag-or-ref>]"
session-mode: none
version: 0.1.0
---

# Fork 上游同步与双线发版

显式调用 `/fork-upstream-release` 时执行，用于本 fork 仓库（`zhao-wuyan/self-evolving-workflow`）的上游同步、双分支合入与双线 GitHub Release 发布。

## 核心不变式

- **分支归属顺序**：先在默认通用分支 `feat/openviking-integration` 开发、合入与验证，再合并到 `omp-plugin-integration`；OMP 分支只增改宿主身份、斜杠命令、工具桥接（`src/omp-cli-bridge.ts`）与对应测试。
- **双线 README 独立**：`feat/openviking-integration` 与 `omp-plugin-integration` 的 `README.md` 各自维护；通用分支不写入 OMP 插件分发内容，OMP 分支保留插件入口说明。
- **严禁走上游 npm 发布**：本 fork 仅通过 GitHub Release 分发预编译包（`cli-v*` / `cli-latest` 与 `omp-v*` / `omp-latest`），禁止执行 `npm publish` 或推荐 `npm install -g self-evolving-workflow`。
- **兼容边界与本地保留**：保持 OpenViking 适配收敛在适配层，不直接改写 `src/upstream/`；同步上游 `skills/` 时保留核心 Skill `description` 前缀的简短中文说明。
- **外部操作需显式授权**：`git push`、创建/推送发布 tag、执行 `gh release edit` 均需在展示核验摘要并获得用户明确确认后执行。

## 工作流

### 1. 检查工作区并审计上游差异

1. 核查所有 worktree 状态（`git worktree list` 与各自 `git status -sb`），确认目标分支工作区无意外脏改动。
2. 从上游拉取最新引用与标签：
   ```text
   git fetch https://github.com/catlog22/self-evolving-workflow.git "+refs/heads/main:refs/remotes/upstream/main" --tags --force
   ```
3. 对比当前基线与目标上游 tag（`v<X.Y.Z>`）的变更清单，重点审阅：`package.json` 版本与依赖、`src/workflow-cli.ts` 新增命令、`skills/` 改动、`.gitignore` 与测试变化。

*Done when*：目标上游基线 commit/tag、冲突文件清单与新增 CLI/OMP 适配项已全部列出并汇报。

### 2. 同步到通用分支 `feat/openviking-integration`

1. 在 `feat/openviking-integration` 对应 worktree 合入上游目标 tag/commit，并保持 `package.json` 的 `version` 与上游版本 `X.Y.Z` 一致、不含 `omp` 字段。
2. 解决冲突并检查适配项：保留 OpenViking 集成与通用 `.gitignore` 规则、保留核心 Skill frontmatter 的中文触发前缀说明、按需更新通用分支 `README.md` 与 `docs/install.md`。
3. 执行构建与校验：`npm run build`、`npm run test:ew-layout` 及受影响测试套件；确认工作区变更准确后按中文提交规范提交。

*Done when*：`feat/openviking-integration` 已提交、构建与核心测试通过，且通用分支未混入 OMP 插件入口或文档。

### 3. 合入 `omp-plugin-integration` 并完成 OMP 适配

1. 将 `feat/openviking-integration` 合并到 `omp-plugin-integration`（保留 OMP 分支独立的 `README.md` 与 `package.json` 中的 `omp` 入口）。
2. 检查上游新增 CLI 子命令与行为：同步评估 `src/omp-cli-bridge.ts` 放行范围、OMP 斜杠命令（如 `/evolve-init` 子命令）及插件测试 `test/omp-plugin.test.mjs`。
3. 执行 `npm run build` 与 OMP 相关测试；确认工作区变更准确后提交。

*Done when*：`omp-plugin-integration` 已合入通用分支并提交，构建与 `test/omp-plugin.test.mjs` 通过。

### 4. 发布前门禁核验与授权确认

仅在本次任务包含发版（`release` / `sync-and-release`）时执行；详细命令与校验标准见 [发布与校验清单](references/release-checklist.md#发布前门禁核验)。

1. 按待发布目标（`cli` / `omp` / `both`）核验分支祖先关系、`package.json` 版本与 `omp` 字段、以及 `npm pack --dry-run --json` 打包文件清单（通用包必须包含 `dist/workflow-cli.js` 与 `skills/ew-orchestrate/SKILL.md` 且不含 `dist/omp-extension.js`；OMP 包必须同时包含两者）。
2. 按 [Tag 与包版本规范](references/release-checklist.md#tag-与包版本规范) 确定本次新 tag（`cli-v<X.Y.Z>.<N>` 与/或 `omp-v<X.Y.Z>.<N>`），向用户汇报提交哈希、包版本、验证摘要与待推 tag，等待明确授权。

*Done when*：门禁核验全部通过，且用户明确授权推送分支与发布指定 tag。

### 5. 推送打标、监视 Actions 并补全 Release 说明

1. 推送已授权分支及对应附注 tag（`git tag -a <tag> HEAD -m "..."` + `git push origin <branch>` + `git push origin <tag>`）。
2. 监视对应 GitHub Actions 流水线（`cli-release.yml` / `omp-release.yml`）执行完成并确认退出码为 0。
3. Actions 创建固定版本 Release 与滚动 `*-latest` Release 后，按 [Release 说明补写模板](references/release-checklist.md#release-说明补写模板) 将说明写入会话 `scratch/` 目录，调用 `gh release edit` 补全固定版与 `*-latest` 的更新内容，并回读 `gh release view` 核验页面标题、附件与正文。

*Done when*：目标 Actions 全部成功，固定版与 `*-latest` Release 附件完整且已补充更新内容，并向用户汇报可点击的 Release 链接与验证结果。

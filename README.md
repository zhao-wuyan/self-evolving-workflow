<div align="center">

# Self-Evolving Workflow

面向代码助手的自进化工作流：用可恢复的 **Session / Run** 编排任务，同步本地 **代码图谱 + 项目 Wiki + 工作记忆**，并基于执行证据回放改进 Skill。

[![CLI Release](https://img.shields.io/badge/CLI-GitHub%20Release-2088ff?logo=github)](https://github.com/zhao-wuyan/self-evolving-workflow/releases/tag/cli-latest)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.16.0-339933?logo=node.js&logoColor=white)](package.json)
[![Hosts](https://img.shields.io/badge/Hosts-Codex%20%C2%B7%20Claude%20%C2%B7%20Antigravity%20%C2%B7%20OMP-111827)](docs/install.md#2-安装工作流-skill)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[OMP 插件入口](#omp-插件入口) · [快速开始](#快速开始) · [安装与升级](docs/install.md) · [工作流 Skills](#工作流-skills) · [知识与代码图谱](#知识与代码图谱) · [Session 与 Run 指南](skills/ew-orchestrate/references/orchestrator-run-loop.md)

</div>

![Self-Evolving Workflow 总览，展示从任务到 Session、Run、验证封存及知识复用的流程](docs/images/workflow-overview.png)

## OMP 插件入口

需要 OMP 与 `Node.js >= 22.16.0`；插件内置完整 CLI 与子 Agent 定义，不用另装全局 `evolve` 或 OpenViking 即可本地使用。

```sh
omp plugin install 'https://github.com/zhao-wuyan/self-evolving-workflow/releases/download/omp-latest/self-evolving-workflow-omp.tgz'
```

安装后重开 OMP，在项目目录即可使用以下 3 个入口命令（输入命令加空格可看子命令补全）：

| 命令 | 子命令 | 用途 |
| --- | --- | --- |
| `/evolve-init` | *（无参）* | 纯本地一键初始化（默认 `.evolve/skills/`，依次引导 `.gitignore`、本机软链接与含无 CLI 守卫的 `AGENTS.md`）。 |
| | `update [宿主] [--force]` | 预览并确认后更新当前项目已安装的 Skills、Agents 与受管引导（仅限当前项目，自动跳过软链接，不触及用户目录）。 |
| | `openviking [status]` | 接入 OpenViking 远端项目同步；加 `status` 查看同步与远端版本状态。 |
| | `ignore [check\|apply]` | 检查或补齐仓库根 `.gitignore`（忽略 `.evolve/*` 运行产物，放行配置与 Skill / Agent）。 |
| | `link [apply\|status\|remove] [宿主]` | 建立、查看或移除本机宿主软链接并写入 `.git/info/exclude`，不干扰未装工具的同事。 |
| | `migrate [旧目录]` | 预览并导入 Maestro Flow 旧版知识到当前项目 Wiki。 |
| `/evolve-status` | — | 查看当前项目的 Session、最近 Run、Skill 安装与 OpenViking 配置状态。 |
| `/evolve-experience` | `enable` / `disable` | 开启或停止当前仓库的个人经验采集（仅改本机配置，不自动发布）。 |
| | `status` / `pending` | 查看个人经验库状态，或列出待发布候选及其 ID。 |
| | `review <ID>` / `publish <ID...>` | 预览指定候选，确认后发布到个人经验库。 |
| | `search <领域> <版本> <关键词>` / `get` | 检索已发布经验，或按领域、版本和 ID 读取正文。 |

### 日常与进阶

- **纯本地 vs OpenViking**：不连 OpenViking 直接跑 `/evolve-init` 后提交 Git 即可；需要跨机同步时先[配置 OpenViking](docs/openviking-integration-plan.md#可拔插后端与故障策略)，再跑 `/evolve-init openviking`（自动复用已有目录，不上传 `.evolve/agents/`）。
- **知识收尾与同步**：收尾执行 `kb harvest session <Session ID> --project <项目标识>` 与 `kb candidates show`（未配独立 HTTP 模型时自动复用 OMP 的 `memory` 角色）；Wiki 发布后若提示 `openviking_sync`，可预览并 `openviking knowledge publish --approval <哈希>`。

### 插件升级与项目 Skills 更新

插件升级不会自动覆盖已提交到项目的 Skills，建议按以下步骤操作：

1. 终端执行 `omp plugin upgrade self-evolving-workflow` 并重开 OMP。
2. 在项目目录运行 `/evolve-init update`：自动检测当前项目已安装的目录（`.evolve/skills/`、`.agents/skills/`、`.omp/skills/` 等，跳过本机软链接），预览过期/缺失/退役清单及未提交改动提醒，确认后仅更新本项目工作区。
3. 运行 `git diff` 核对变更后提交到 Git（也可按需传指定宿主或强制刷新，如 `/evolve-init update evolve`、`/evolve-init update --force`）。

> `/evolve-init update` 仅对比并同步当前随包版本（不联网、不修改用户级全局目录）；更新会整体替换内容不同的 Skill 目录且不自动合并，本地修改或自进化内容请先提交保存。详情见 [安装与升级指南](docs/install.md#4-安装记录状态检查与升级清理)。

## 快速开始

> 需要 `Node.js >= 22.16.0` 和 `Git`。完整宿主目录对照、安装记录与升级/清理用法见 [安装与升级指南](docs/install.md)。

```sh
# 1. 全局安装本 fork 的预编译 CLI（npm 或 mise 二选一；升级时重跑同一命令）
npm install -g "https://github.com/zhao-wuyan/self-evolving-workflow/releases/download/cli-latest/self-evolving-workflow-cli.tgz"
# mise use -g node@24 "npm:https://github.com/zhao-wuyan/self-evolving-workflow/releases/download/cli-latest/self-evolving-workflow-cli.tgz"

# 2. 在项目根目录安装 Skill（推荐 --host evolve 安装到隔离目录 .evolve/skills/ 与 .evolve/agents/，不干扰未装 Evolve 的同事）
evolve skill install --scope project --host evolve --yes
evolve ignore
# 按需在本机逐项软链接到宿主目录并写入 .git/info/exclude（与项目已有 skill 共存，加 --install-hook 新 worktree 自动补链）
evolve skill link --host agy --install-hook

# 或直接安装到跨宿主目录 .agents/skills/，或导出各宿主原生插件包
evolve skill install --scope project --host agy --yes
evolve skill install --plugin --scope project --host all --yes

# 快速安装 / 一键自动检测并更新已安装的项目级与用户级 Skill 及插件（默认含 --upgrade --prune --yes）
evolve update

# 3. 写入并验证一条工作记忆
evolve kb add --kind episodic "发布前运行回归测试。" --id quickstart-regression --type work_method --session quickstart
evolve search "回归测试" --mode context --session quickstart
```

> npm registry 的同名包属于上游，不用于更新本 fork；版本固定安装、`mise upgrade` 与 `cli-v*` 发布规则见 [安装指南](docs/install.md#1-安装-cli)。

升级已有安装并清理已退役旧包可执行 `evolve update`（或 `evolve skill update` / `evolve skill install --upgrade --prune --yes`），查看安装状态可执行 `evolve skill status`。常用会话恢复命令：`evolve session list`、`evolve session get --session <id>`、`evolve run get <run-id> --session <id>`、`evolve run read artifact <run-id> <alias> --session <id>`。

### 插件与 Marketplace 安装（Claude Code · Codex · Antigravity）

仓库已内置三平台插件与 Marketplace 清单（`.claude-plugin/`、`.codex-plugin/`、`.agents/plugins/marketplace.json`、`.antigravity-plugin/`），支持从仓库直接安装或通过 `evolve` CLI 导出隔离插件包：

```sh
# 1. 通过 evolve CLI 生成/安装原生插件包（支持 --scope project|user 与 --host codex|claude|agy|all）
evolve skill install --plugin --scope project --host all --yes
evolve skill status --plugin --scope project --host all

# 2. 仅导出独立插件包（不修改项目 AGENTS.md / CLAUDE.md）
evolve skill install --plugin --path ./dist-plugin --yes

# 3. 直接从 GitHub / 本地仓库添加到宿主 Marketplace
claude plugin marketplace add catlog22/self-evolving-workflow
claude plugin install self-evolving-workflow@self-evolving-workflow --scope user

codex plugin marketplace add catlog22/self-evolving-workflow
codex plugin add self-evolving-workflow@self-evolving-workflow

agy plugin install <path-to-exported-plugin-or-repo>
```

> 若先通过宿主安装插件，请按 [安装指南](docs/install.md#1-安装-cli) 安装本 fork 的全局 CLI（各宿主原生 `plugin install` 不会自动安装全局 CLI）。若项目同时启用 OpenViking 同步，建议使用唯一一套项目 Skill 目录（推荐 `.evolve/skills/` 搭配 `evolve skill link` / `/evolve-init link`，或 `.agents/skills/`），避免与 `--plugin --scope project --host all` 混用生成多份重复副本。项目 `AGENTS.md` 受管规则已内置无 CLI 激活守卫。详细路径对照见 [安装与升级指南](docs/install.md#3-作为原生插件安装claude-code--codex--antigravity)。

## 工作流 Skills

![编排、知识与自进化六大核心工作流 Skill](docs/images/workflow-skills.png)

| Skill | 适用场景 |
| --- | --- |
| [ew-orchestrate](skills/ew-orchestrate/SKILL.md) | 串行编排初始化、规划、执行、验证与评审，轻量单步任务走内置 `ew-companion`。 |
| [ew-knowledge](skills/ew-knowledge/SKILL.md) | 统一承担 Knowledge Gate 检索、工作记忆同步、收尾沉淀、候选审查与 Wiki 发布/迁移。 |
| [ew-openviking](skills/ew-openviking/SKILL.md) | 指导 Evolve 与 OpenViking 共存时的知识路由、跨项目经验积累与项目资产同步。 |
| [ew-odyssey](skills/ew-odyssey/SKILL.md) | 独立发起的迭代排查（`debug`）、质量提升（`improve`）、多维评审（`review`）、安全/防御审计与 UI 优化。 |
| [ew-swarm](skills/ew-swarm/SKILL.md) | 对复杂或竞争性方案派出多路探索者并行实验、评分筛选与收敛。 |
| [ew-skill-design](skills/ew-skill-design/SKILL.md) | 设计或迁移 Skill，定义输入/输出契约并校验包结构。 |
| [workflow-evolve](skills/workflow-evolve/SKILL.md) | 从执行日志与记忆提取改进草案，经沙盒回放对比后再应用或回滚。 |
| [ew-impeccable](skills/ew-impeccable/SKILL.md) | Web 与原生移动界面的方向制定、评审、审计与打磨。 |

### Impeccable 界面设计

![Impeccable 的四个入口，分别用于定义方向、设计评审、检查质量和打磨细节](docs/images/impeccable-skill.png)

内置 Impeccable 4.9.2 设计手册与引擎（`impeccable.mjs`），核心链路覆盖 `shape`（定义方向）→ `critique`（设计评审）→ `audit`（检查质量）→ `polish`（细节打磨）：

```sh
evolve skill install --scope project --skill ew-impeccable --yes
evolve skill workflows show ew-impeccable
```

## 知识与代码图谱

- **Wiki 与工作记忆**：Run 通过 `evolve search "<query>" --mode context --reads <receipt.json>` 与 `evolve kb get` 读取知识时会生成带校验值的 `knowledge-reads.json` 回执；Wiki 检索索引与工作记忆等本地运行时数据统一收拢在 `.evolve/`，正式 Wiki 落在 `wiki/entries/`（详见 [知识路由](skills/ew-knowledge/references/knowledge-route.md)）。
- **增量代码图谱（`.codegraph/`）**：在 Git 根目录开启 Session 或查询符号时自动建库并按变更增量同步：
  ```sh
  evolve code search "<symbol>"
  evolve code graph "<symbol-id>" --direction callers --depth 2
  evolve code trace "<from-id>" "<to-id>"
  ```
- **多宿主同步与进化**：`evolve kb config --host all` / `evolve kb sync --host all` 同步 Codex CLI、Claude Code 与 Antigravity 会话记忆，再经 `kb harvest` → `skill draft` → `skill replay` → `skill apply` 完成 Skill 迭代。

## 迁移与开发

- **从 Maestro Flow 迁移**：`evolve kb import --knowhow-only` 预览，确认后加 `--apply` 写入 Wiki；支持 `--root <target>` 跨项目导入与 `--repository "<UUID>"` 范围检索。
- **源码测试**：`npm ci && npm test` 运行 TypeScript 编译与单元测试；`node test/ew-layout.test.mjs` 校验 Skill 包结构与链接。

## 致谢与许可

- 工作流设计与代码图谱钩子延续/参考自 [Maestro Flow](https://github.com/catlog22/maestro-flow)（[图谱初始化](https://github.com/catlog22/maestro-flow/blob/master/src/hooks/kg-auto-init.ts) · [图谱同步](https://github.com/catlog22/maestro-flow/blob/master/src/hooks/kg-sync-hook.ts)）。
- 记忆与 Wiki 引擎复用了 [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory/tree/42d4cde50c5a83182fced8c584f9ddb32a620615) 的部分 MIT 实现。
- `ew-impeccable` 保留 Paul Bakaus / Maestro Flow 适配版 Apache-2.0 声明（[来源](skills/ew-impeccable/UPSTREAM.md) · [许可](skills/ew-impeccable/LICENSE) · [说明](skills/ew-impeccable/NOTICE.md)）；其余代码基于 [MIT 许可证](LICENSE) 开源。

<div align="center">

<img src="assets/logo.svg" alt="Self-Evolving Workflow Logo" width="72" height="72" />

# Self-Evolving Workflow

**面向代码助手的自进化工作流引擎**：用可恢复的 **Session / Run** 编排工程任务，融合本地 **代码图谱 + 受治 Wiki + 工作记忆**，并基于执行证据回放持续改进 Skill。

[![CLI Release](https://img.shields.io/badge/CLI-GitHub%20Release-2088ff?logo=github)](https://github.com/zhao-wuyan/self-evolving-workflow/releases/tag/cli-latest)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.16.0-339933?logo=node.js&logoColor=white)](package.json)
[![Hosts](https://img.shields.io/badge/Hosts-Codex%20%C2%B7%20Claude%20%C2%B7%20Antigravity-111827)](docs/install.md)
[![Changelog](https://img.shields.io/badge/Changelog-v0.13.0-2563eb)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[快速开始](#快速开始) · [核心能力](#核心能力) · [工作流 Skills](#工作流-skills) · [安装与升级](docs/install.md) · [更新日志](CHANGELOG.md)

[OpenViking 协同（可选）](#openviking-协同可选) · [OMP 无插件用法与受限委派](#omp-无插件用法与受限委派)

</div>

![Self-Evolving Workflow 总览，展示从任务到 Session、Run、验证封存及知识复用的流程](docs/images/workflow-overview.png)

## 核心能力

| 维度 | 设计机制 |
| --- | --- |
| **可恢复编排** | 每个 `Run` 固定绑定 Git Commit、Skill 目录校验和与产物契约，支持 CAS 并发控制、断点续跑与目标闭环。 |
| **三合一上下文底座** | 将本地代码图谱（`.codegraph/`）、受治 Markdown Wiki（`wiki/entries/`）与工作记忆（`.evolve/`）合流检索，每次读取生成 `knowledge-reads.json` 审计回执，并记录查询热点、冲突生命周期、替换血缘与增量导出同步状态（`.evolve/telemetry.db`）。 |
| **多宿主开箱即用** | 统一支持 **Codex CLI**、**Claude Code** 与 **Antigravity**；项目级默认采用 `.agents/skills/`，并支持 `.evolve/` 团队隔离软链与三平台原生插件。 |
| **证据驱动自进化** | 会话收尾自动采集执行信号与记忆候选，经 `skill draft` → 沙盒 `skill replay` 对比验证后再 `skill apply` 或 `rollback`。 |

---

## 快速开始

> 需要 `Node.js >= 22.16.0` 与 `Git`。完整宿主路径映射、隔离软链与升级用法见 [安装与升级指南](docs/install.md)。

```sh
# 1. 全局安装本 fork 的预编译 CLI（npm 或 mise 二选一；升级时重跑同一命令）
npm install -g "https://github.com/zhao-wuyan/self-evolving-workflow/releases/download/cli-latest/self-evolving-workflow-cli.tgz"
# mise use -g node@24 "npm:https://github.com/zhao-wuyan/self-evolving-workflow/releases/download/cli-latest/self-evolving-workflow-cli.tgz"

# 2. 在项目根目录安装（默认写入 .agents/skills/、.agents/agents/ 与 AGENTS.md）
evolve skill install --scope project --yes

# 3. 写入并检索一条工作记忆，验证 CLI 与本地存储
evolve kb add --kind episodic "发布前运行回归测试。" --id quickstart-regression --type work_method --session quickstart
evolve search "回归测试" --mode context --session quickstart
```

> npm registry 的同名包属于上游，不用于更新本 fork；版本固定安装、`mise upgrade` 与 `cli-v*` 发布规则见 [安装指南](docs/install.md#1-安装-cli)。

<details>
<summary>更多安装方式：团队隔离软链 / 原生插件（Claude · Codex · Antigravity） / 一键升级</summary>

- **团队隔离与按需软链（团队协作推荐）**：安装到 `.evolve/` 并仅在本机软链到宿主目录（自动写入 `.git/info/exclude`）：
  ```sh
  evolve skill install --scope project --host evolve --yes
  evolve skill link --host agy --install-hook
  ```
- **通过 CLI 安装或导出原生插件包**：
  ```sh
  evolve skill install --plugin --scope project --host all --yes
  evolve skill install --plugin --path ./dist-plugin --yes   # 仅导出干净插件包
  ```
- **从 GitHub / 本地仓库添加到宿主 Marketplace**（请确保全局已安装 `self-evolving-workflow` CLI）：
  ```sh
  claude plugin marketplace add catlog22/self-evolving-workflow
  claude plugin install self-evolving-workflow@self-evolving-workflow --scope user

  codex plugin marketplace add catlog22/self-evolving-workflow
  codex plugin add self-evolving-workflow@self-evolving-workflow

  agy plugin install <path-to-exported-plugin-or-repo>
  ```
- **状态检查与一键增量更新**：
  ```sh
  evolve skill status        # 查看项目级与宿主同步状态
  evolve update              # 自动检测已安装目标并升级、清理退役旧包
  ```

</details>

> 若先通过宿主安装插件，请按 [安装指南](docs/install.md#1-安装-cli) 安装本 fork 的全局 CLI（各宿主原生 `plugin install` 不会自动安装全局 CLI）。若项目同时启用 OpenViking 同步，建议使用唯一一套项目 Skill 目录（推荐隔离目录 `.evolve/skills/` 搭配 `evolve ignore` 与本机 `evolve skill link`，或 `.agents/skills/`），避免与 `--plugin --scope project --host all` 混用生成多份重复副本。项目 `AGENTS.md` 受管规则已内置无 CLI 激活守卫：未安装 `evolve` CLI 或插件的同事会自动静默跳过。详细路径对照与升级用法见 [安装与升级指南](docs/install.md#3-作为原生插件安装claude-code--codex--antigravity)。

---

## 工作流 Skills

![编排、知识与自进化核心工作流 Skill](docs/images/workflow-skills.png)

| Skill | 定位与适用场景 |
| --- | --- |
| [ew-orchestrate](skills/ew-orchestrate/SKILL.md) | 串行编排初始化、规划、执行、验证与评审；轻量单步任务自动走内置 `ew-companion`。 |
| [ew-knowledge](skills/ew-knowledge/SKILL.md) | 统一承担 Knowledge Gate 检索、工作记忆同步、收尾沉淀、候选审查与 Wiki 发布/迁移。 |
| [ew-openviking](skills/ew-openviking/SKILL.md) | 指导 Evolve 与 OpenViking 共存时的知识路由、跨项目经验积累与项目资产同步。 |
| [ew-knowledge-curate](skills/ew-knowledge-curate/SKILL.md) | 基于查询热点、零命中缺口、冲突台账与替换血缘执行知识整理，并支持 Notion、Markdown、JSON IR 及自定义插件增量导出。 |
| [ew-odyssey](skills/ew-odyssey/SKILL.md) | 独立多轮迭代排查（`debug`）、质量/架构深化（`improve`/`arch`）、多维评审（`review`）与安全/UI 审计。 |
| [ew-swarm](skills/ew-swarm/SKILL.md) | 对复杂或竞争性方案派出多路探索者并行实验、独立评分筛选与收敛。 |
| [ew-prototype](skills/ew-prototype/SKILL.md) | 双轨原型工作流（`session-mode: run`）：架构选型与量化评估（`arch`）及前端风格/交互原型（`frontend`），随包内置离线 UI/架构数据集与 Node 工具并输出 `DESIGN.md` / ADR 契约。 |
| [ew-skill-design](skills/ew-skill-design/SKILL.md) | 设计或迁移 Skill 包，定义输入/输出契约并校验结构完整性。 |
| [workflow-evolve](skills/workflow-evolve/SKILL.md) | 基于执行日志与记忆提取 Skill 改进草案，经沙盒回放对比后再应用或回滚。 |
| [ew-impeccable](skills/ew-impeccable/SKILL.md) | 继承原型批准的 `DESIGN.md` / `PRODUCT.md`，负责 Web 与原生移动界面的结构对齐、质量审计、细节打磨与收尾文档化。 |

### Impeccable 界面设计引擎

![Impeccable 的四个入口，分别用于定义方向、设计评审、检查质量和打磨细节](docs/images/impeccable-skill.png)

内置 **Impeccable 4.9.2** 设计手册与检测引擎（`impeccable.mjs`），核心链路覆盖 `shape` → `critique` → `audit` → `polish`：

```sh
evolve skill workflows show ew-impeccable
```

---

## 知识检索、代码图谱与常用命令

- **代码图谱（`.codegraph/`）**：在 Git 仓库中按变更增量建库与解析调用关系：
  ```sh
  evolve code search "<symbol>"
  evolve code graph "<symbol-id>" --direction callers --depth 2
  evolve code trace "<from-id>" "<to-id>"
  ```
- **会话与运行恢复**：`evolve session list`、`evolve session get --session <id>`、`evolve run get <run-id> --session <id>`、`evolve run read artifact <run-id> <alias> --session <id>`。
- **知识遥测、整理与可扩展导出**（详见 [知识遥测与可扩展导出指南](docs/knowledge-telemetry-export.md)）：
  ```sh
  evolve kb analytics --since 30d --format compact                # 查询热点、零命中缺口与待晋升记忆
  evolve kb conflicts --status unresolved                         # 查看未决冲突台账
  evolve kb lineage <id>                                          # 查看替换/合并/晋升血缘链
  evolve kb export --target notion --database-id <id> --dry-run   # 预演 Notion 增量导出（支持 markdown / json / 自定义插件）
  ```
- **多宿主同步与进化**：`evolve kb config --host all` / `evolve kb sync --host all` 采集 Codex、Claude Code 与 Antigravity 历史记录，再通过 `kb harvest` → `skill draft` → `skill replay` → `skill apply` 完成迭代。

---

## OpenViking 协同（可选）

本地工作流不需要 OpenViking。启用远端同步前，先在 `~/.openviking/ovcli.conf` 配置 `url` 与 `api_key`（不要提交凭据）；部署见 [OpenViking 部署指南](https://docs.openviking.ai/en/getting-started/04-setup-for-agent)。

### 项目资产同步

```sh
# 首次初始化：复用已有唯一工作流 Skill 目录，全新仓库默认落到隔离目录 .evolve/skills/（并本地提交 .evolve/agents/，不上传远端）
# 可选 --host evolve|agy|omp|codex|claude|generic 指定目录，--instructions 同步补齐项目根 AGENTS.md（含无 CLI 激活守卫）
evolve openviking init

# 若采用 .evolve/skills/ 隔离目录，可在本机一键软链接到常用宿主并写入 .git/info/exclude
evolve skill link --host agy          # 支持 agy|claude|codex|omp|all；查看 status，清理 remove
```

- 首次初始化会创建空策略 `.evolve/evolution.json`（只同步 Skills / 已批 Wiki / 共享记忆，不自动演进 Skill）；详见 [项目资产接入说明](docs/openviking-integration-plan.md#可拔插后端与故障策略)。
- **Session 外发布新 Wiki**：本地 `kb apply` 后返回 `openviking_sync` 提示（不自动上传），无需重建 Session，直接预览并确认发布：
  ```sh
  evolve openviking knowledge preview [entries/<id> ...]
  evolve openviking knowledge publish --approval <预览返回的哈希>
  ```
  发布仅更新预览中的差异条目，保留远端 Skills、Memory 与未选 Wiki；`openviking sync` / `finish` 仍用于 Session 级资产同步。
- **会话已完成但新会话被阻塞**：Studio 和 CLI 完成会话时都会处理绑定的 OpenViking 发布。遇到 `OPENVIKING_ACTIVE_SESSION`，先用 `evolve session get --session <id>` 核对来源和状态。旧会话仍是 `pending` 时，按提示使用当前版本号执行以下二选一操作，无需关闭同步。
  ```sh
  # 核对已审批 Wiki、共享记忆及演进策略后接手发布
  evolve openviking finish --session <id> --actor operator --expected-orchestration-revision <n>
  # 永久放弃这次待发布任务，保留本地成果，不影响后续会话的同步
  evolve openviking abandon --session <id> --actor operator --expected-orchestration-revision <n> --confirm
  ```
  `running` 表示发布已开始。请等待原进程结束，只有确认中断后才用 `finish` 恢复。

### 个人跨项目经验库

无需初始化项目资产即可单独启用（默认关闭，候选须经确认才发布）：

```sh
evolve experience enable    # 开启当前仓库的采集
evolve experience status    # 查看是否开启
evolve experience disable   # 停止采集，不删除已发布经验
```

- 详见 [经验检索](skills/ew-knowledge/references/knowledge-route.md#个人跨项目经验可选) 与 [审阅发布](skills/ew-knowledge/references/closeout-protocol.md#个人跨项目经验审阅)。
- 在 OMP 会话中，未配置独立 HTTP 模型时知识提炼与审阅会自动复用 OMP `memory` 角色（可用 `EVOLVE_MODEL_PROVIDER=omp|http` 显式指定）。
- 项目 Skill、引导文件、审阅后的 Wiki 与 OpenViking 配置可提交到 Git；运行产物与凭据留在本地，可运行 `evolve ignore`（或 `evolve ignore check`）补齐仓库根 `.gitignore` 规则。

## OMP 无插件用法与受限委派

- **跨宿主共享（推荐）**：项目 Skills 安装到 `.agents/skills/` 时 OMP 原生可读；未装 OMP 插件时，可执行一次 `evolve skill install --scope user --host omp --yes`（写入 `~/.omp/agent/agents/` 全局兜底子 Agent 定义）。
- **OMP 项目专属目录**：如需仅放 `.omp/`，执行 `evolve skill install --scope project --host omp --yes`（Skills 写入 `.omp/skills/`，Agents 写入 `.omp/agents/`）。
- **受限委派**：`evolve agent exec "检查当前项目的测试覆盖" --to omp --mode analysis`。
- **原生斜杠命令与内嵌 CLI**：请使用 [OMP 插件分支](https://github.com/zhao-wuyan/self-evolving-workflow/tree/omp-plugin-integration#omp-插件入口)。

---

## 文档与开发

- **指南与参考**：[安装与升级](docs/install.md) · [知识遥测与可扩展导出](docs/knowledge-telemetry-export.md) · [Session 与 Run 控制循环](skills/ew-orchestrate/references/orchestrator-run-loop.md) · [知识路由与治理](skills/ew-knowledge/references/knowledge-route.md) · [更新日志](CHANGELOG.md)
- **从 Maestro Flow 迁移**：`evolve kb import --knowhow-only` 预览旧版知识，确认后追加 `--apply` 导入 Wiki；支持 `--root <target>` 与 `--repository "<UUID>"`。
- **源码构建与验证**：
  ```sh
  npm ci && npm test          # 编译 TypeScript 并运行全量单测与集成测试
  npm run test:ew-layout      # 校验 Skill 包结构、文档链接与前端契约
  node dist/workflow-cli.js skill validate --all
  ```

## 致谢与许可

- 工作流设计与代码图谱钩子延续/参考自 [Maestro Flow](https://github.com/catlog22/maestro-flow)（[图谱初始化](https://github.com/catlog22/maestro-flow/blob/master/src/hooks/kg-auto-init.ts) · [图谱同步](https://github.com/catlog22/maestro-flow/blob/master/src/hooks/kg-sync-hook.ts)）。
- 记忆与 Wiki 引擎复用了 [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory/tree/42d4cde50c5a83182fced8c584f9ddb32a620615) 的部分 MIT 实现。
- `ew-impeccable` 保留 Paul Bakaus / Maestro Flow 适配版 Apache-2.0 声明（[来源](skills/ew-impeccable/UPSTREAM.md) · [许可](skills/ew-impeccable/LICENSE) · [说明](skills/ew-impeccable/NOTICE.md)）；其余代码基于 [MIT 许可证](LICENSE) 开源。

## 显式选择 CodeGraph SDK

默认使用随 Evolve 安装的 CodeGraph。需要验证兼容的自定义构建时，可将
`EVOLVE_CODEGRAPH_PATH` 设为已构建的 `@colbymchenry/codegraph` 包根目录绝对路径，
或在项目本机 `.evolve/config.json` 中设置 `codegraphPath`。环境变量优先，
项目设置按实际 `--root` 读取；不从业务项目依赖或 PATH 自动选择 SDK。

`evolve code backend` 返回实际 SDK 来源、版本与入口。显式配置无效时会报错，
不会静默回退。每个进程固定一个后端，切换配置后须重启长驻进程。
配置的包应为可信本地构建；加载 SDK 会执行其中的代码。此选项不负责下载、
构建或更新 SDK，也不改变组件代码索引的范围。

## 显式选择组件仓库

在可信宿主的本机 `.evolve/config.json` 中登记独立组件。以下示例使用相对宿主根目录的路径。
将占位符替换为已核验的依赖文件的 SHA-256（64 位小写十六进制）。

```json
{
  "components": {
    "widgets": {
      "root": "../widgets",
      "context": "local-debug",
      "guards": [{ "path": "dependencies.txt", "sha256": "<sha256>" }]
    }
  }
}
```

```sh
evolve code roots
evolve search Widget --component widgets --component-context local-debug --scope project
```

`code roots` 列出本机路径、上下文及可用状态。普通查询不会遍历其他仓库。
选择组件时必须同时确认上下文。校验文件必须位于宿主项目内，任一指纹变化或文件缺失时须重新核验依赖。
指纹只验证文件内容，不解析依赖或证明用户权限。仅配置可信组件，组件的 SDK 配置可能加载本地代码。

支持 `search`、`code`（含在组件目录执行索引构建与同步）和 `kb get/search/list`。
显式选择组件后，项目根目录切换到该组件，不合并宿主索引。默认仍可读取全局知识，
仅需组件知识时指定 `--scope project`。不允许通过组件入口执行知识写入命令或覆盖存储位置。

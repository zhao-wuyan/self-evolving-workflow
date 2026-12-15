import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { InputError } from '../common.js';
import { normalizeExistingPathForCompare } from '../install/link-git.js';
import type { OmpCommandContext } from './contract.js';
import { loadRelease, readProjectHead, type PublishProgress } from '../openviking/assets.js';
import { isUnavailable, OpenVikingClient, OpenVikingError } from '../openviking/client.js';
import { connectionConfig, projectFile, readPolicy, readProject, replaceJson } from '../openviking/config.js';
import { experienceCommand } from '../openviking/experience.js';
import { readExperienceProfile } from '../openviking/experience-candidates.js';
import { gitText } from '../openviking/git.js';
import { initializeProject, inspectInitSkillRoots } from '../openviking/lifecycle.js';
import { defaultEvolutionPolicyPath } from '../openviking/policy.js';
import { previewSkillPublication, publishSkillPublication } from '../openviking/skill-publication.js';
import type { AssetBinding } from '../openviking/types.js';
import { readEvolveSessions, workflowId } from '../workflow-runtime.js';
import { runBundledOpenVikingPublication, runBundledOpenVikingSync } from './cli-bridge.js';
import {
  chooseSkillTarget, migrateSkillDirectory, planSkillDirectoryMigration, runLocalInitPostSteps, skillDirectoryMigrationPreviewLines, type SelectedSkillTarget,
} from './init.js';
import { projectSkillRootOf, projectSkillRoots, workflowHead, workflowPath, type ProjectSkillRoot } from '../workflow-skills.js';

const commandName = 'evolve-init openviking';
const progressKey = 'evolve-openviking';
const menuActions: Record<string, string> = {
  选择受管目录: 'config', 恢复会话: 'sync', '同步 Skill 基线': 'skills', 查看状态: 'status', 继续初始化: 'init',
};
const usage = `/${commandName} [init [策略文件] | config | skills [--force] | sync | finish <Session ID> | abandon <Session ID> | status | help]`;

const phaseOrder: Record<PublishProgress['phase'], [number, number]> = {
  prepare: [1, 6],
  git: [2, 6],
  check: [3, 6],
  upload: [4, 6],
  verify: [5, 6],
  finalize: [6, 6],
};

const initializationHints: Readonly<Record<string, string>> = {
  OPENVIKING_STAGED_CHANGES: '仓库中有已暂存、尚未提交的改动。为保护你的暂存内容，初始化已停止。\n请在 Git 面板查看“已暂存的更改”，确认后提交，或只取消暂存（保留文件内容），再重新初始化。\n也可运行 git diff --cached --name-status 查看文件列表；检查范围是整个仓库，不仅是 Skills。',
  OPENVIKING_MANAGED_DIRTY: 'Skills 目录中有未提交的修改，或有无法安全接管的文件。为避免覆盖本地内容，初始化已停止。\n请运行 git status --short 查看改动，确认需要保留的内容并提交后再试；不要直接丢弃文件。',
  OPENVIKING_MULTIPLE_SKILL_ROOTS: '检测到多个 Skill 目录。请在 /evolve-init 候选中选择「选择受管目录」，其他目录可以保留。',
  OPENVIKING_SKILLS_ROOT_MISMATCH: '本地受管目录与远端不一致。请在 OpenViking 菜单中选择「同步 Skill 基线」并核对目录迁移。',
  OPENVIKING_REFRESH_NOT_ALLOWED: '会话准备状态已变化，请重新选择要恢复的会话。',
  REVISION_CONFLICT: '会话在选择期间发生变化，请重新选择。',
  OPENVIKING_CONFIG_INVALID: 'OpenViking 连接配置缺失或无效。\n请检查 ~/.openviking/ovcli.conf 中的服务地址和 API key；如设置了 EVOLVE_OPENVIKING_CONFIG，请检查它指向的配置文件。不要把 API key 发到聊天中。',
  OPENVIKING_CONFIG_PATH: 'OpenViking 配置文件路径无效。\n请将 EVOLVE_OPENVIKING_CONFIG 设置为配置文件的绝对路径后再试。',
  OPENVIKING_POLICY_NOT_COMMITTED: '演进策略或它引用的回放文件尚未提交，无法建立可复现的初始化基线。\n请检查下方诊断信息中的文件，确认内容并提交后再试。',
  OPENVIKING_POLICY_FILE_REQUIRED: '找不到演进策略或它引用的回放文件。\n请检查下方文件路径并补齐文件；首次只同步资产时，可直接运行 /evolve-init openviking。',
  OPENVIKING_LOCAL_CHANGED: '初始化期间检测到本地文件变化，已停止以避免覆盖新内容。\n请检查并保留本地改动，待文件不再变化后重新初始化。',
  OPENVIKING_LOCAL_ADVANCED: '初始化期间 Git 提交发生了变化，无法安全应用原先准备的基线。\n请等待其他 Git 操作结束，再重新初始化并确认。',
  OPENVIKING_JOB_BUSY: '另一个 OpenViking 操作正在运行。\n请等待该操作结束后再试，不要删除锁文件或同时重复初始化。',
  OPENVIKING_RESULT_UNKNOWN: '未能确认 OpenViking 服务的处理结果，可能存在连接中断或超时。\n请先检查服务连接和项目状态；本地可能已建立基线，不要删除生成文件。连接恢复后重新运行 /evolve-init openviking 可恢复未完成的发布。',
  OPENVIKING_REMOTE_SKILLS_DRIFT: '远端 Skills 自上次同步以来已被更新（可能包含其他协作者的演进改动）。为避免误覆盖，默认已拦截。\n请先确认远端变更；如确定以当前 Git HEAD 覆盖远端 Skills 基线，请运行 /evolve-init openviking skills --force。',
  OPENVIKING_SKILLS_EMPTY: '当前 Git HEAD 中没有任何受管 Skills 文件，已拒绝发布空基线。',
  OPENVIKING_LOCAL_ASSET_CONFLICT: '本地 Skills 与远端 OpenViking 基线不一致（例如完成了目录迁移或随包升级）。\n若本地变更是预期操作，提交 Git 变更后请运行 /evolve-init openviking skills 同步远端技能基线。',
};

function initializationFailure(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  const code = detail.match(/^[A-Z][A-Z0-9_]+(?=[:\s]|$)/)?.[0];
  let hint = code ? initializationHints[code] : undefined;
  if (!hint && error instanceof OpenVikingError) {
    hint = error.status === 401 || error.status === 403
      ? 'OpenViking 服务拒绝了当前身份的请求。\n请检查 API key 是否有效，以及账号是否有项目访问权限；不要把密钥发到聊天中。'
      : 'OpenViking 服务未能完成请求。\n请检查服务是否可用，并让 Agent 根据下方诊断信息检查服务状态和项目配置。';
  }
  if (!hint && /[\u4e00-\u9fff]/.test(detail)) return `OpenViking 操作未完成\n${detail}`;
  hint ??= '操作遇到尚未确认原因的问题。\n请将下方诊断信息交给 Agent 排查，先保留本地文件，不要反复删除文件后重试。';
  return `OpenViking 操作未完成\n${hint}\n\n诊断信息：${detail}`;
}

function progressBar(current: number, total: number, width = 20) {
  const clamped = Math.max(0, Math.min(current, total));
  const ratio = total > 0 ? clamped / total : 0;
  const filled = Math.round(ratio * width);
  const percent = Math.round(ratio * 100);
  return `[${'█'.repeat(filled)}${'░'.repeat(width - filled)}] ${percent}% (${clamped}/${total})`;
}

function createProgressReporter(ctx: OmpCommandContext, title: string) {
  let lastPhase: string | undefined;
  let lastUpdate = 0;
  const render = (progress: PublishProgress) => {
    const now = Date.now();
    const boundary = progress.phase !== lastPhase || progress.current === undefined ||
      progress.total === undefined || progress.current === 0 || progress.current === progress.total;
    if (!boundary && now - lastUpdate < 60) return;
    lastPhase = progress.phase;
    lastUpdate = now;
    const [step, totalSteps] = phaseOrder[progress.phase];
    const detail = progress.current !== undefined && progress.total !== undefined
      ? `${progress.label}  ${progressBar(progress.current, progress.total)}`
      : progress.label;
    const statusLine = `OpenViking [${step}/${totalSteps}] ${detail}`;
    ctx.ui.setStatus?.(progressKey, statusLine);
    ctx.ui.setWorkingMessage?.(statusLine);
    ctx.ui.setWidget?.(progressKey, [
      `${title}  [${step}/${totalSteps}]`,
      detail,
    ], { placement: 'aboveEditor' });
  };
  const clear = () => {
    ctx.ui.setStatus?.(progressKey, undefined);
    ctx.ui.setWidget?.(progressKey, undefined);
    ctx.ui.setWorkingMessage?.();
  };
  return { render, clear };
}

function helpText() {
  return [
    'OpenViking 集成管理',
    '',
    `用法：${usage}`,
    '',
    '常用入口：',
    `  /${commandName}                  打开同步菜单，未初始化时引导配置（默认策略 ${defaultEvolutionPolicyPath}）`,
    `  /${commandName} config           选择受管目录或恢复自动识别`,
    `  /${commandName} sync             选择并恢复准备中的会话`,
    `  /${commandName} init [策略]      指定已有演进策略文件进行初始化`,
    `  /${commandName} skills [--force] 预览并将本地已提交的 Skills 基线（目录迁移/随包升级）同步到远端`,
    `  /${commandName} finish <Session ID> 在主会话确认接手已完成 Session 的待发布任务`,
    `  /${commandName} abandon <Session ID> 在主会话确认放弃本次待发布任务，保留本地成果`,
    `  /${commandName} status           查看当前项目的同步配置、远端版本与个人经验采集状态`,
    `  /${commandName} help             显示此帮助`,
    '',
    '说明：空策略只同步项目资产（Skills / 已批 Wiki / 共享记忆），不自动修改 Skill。',
    '单独管理个人经验（审阅、发布、检索）请使用 /evolve-experience。',
  ].join('\n');
}

function formatStatus(sections: Array<{ title: string; items: string[] }>, footer?: string) {
  const blocks = sections.map(({ title, items }) => [`▸ ${title}`, ...items.map(line => `  ${line}`)].join('\n'));
  if (footer) blocks.push(footer);
  return ['OpenViking 状态', '', ...blocks].join('\n\n');
}

function includesRoot(roots: readonly string[] | undefined, root: string): boolean {
  const target = normalizeExistingPathForCompare(root);
  return Boolean(roots?.some(item => normalizeExistingPathForCompare(item) === target));
}

async function handleStatus(root: string, ctx: OmpCommandContext) {
  const project = readProject(root);
  const profile = readExperienceProfile();
  const experienceLine = !profile
    ? '个人经验库未配置（未开启采集）'
    : includesRoot(profile.roots, root)
      ? '当前仓库已开启采集'
      : '当前仓库未开启采集';

  if (!project) {
    ctx.ui.notify(formatStatus([
      {
        title: '项目资产同步',
        items: [
          `项目目录：${root}`,
          '同步状态：未初始化（当前使用本地知识，未触网）',
        ],
      },
      {
        title: '个人经验采集',
        items: [experienceLine],
      },
    ], `提示：运行 /${commandName} 可一站式初始化项目资产同步，并按需开启个人经验采集。`), 'info');
    return;
  }

  let policyLine = project.evolution_policy ?? '未绑定（仅同步资产）';
  if (project.evolution_policy) {
    try {
      const policy = readPolicy(root, project.evolution_policy);
      policyLine = policy.targets.length
        ? `${project.evolution_policy}（${policy.targets.length} 个演进目标）`
        : `${project.evolution_policy}（空策略，仅同步资产）`;
    } catch (error) {
      policyLine = `${project.evolution_policy}（读取失败：${error instanceof Error ? error.message : String(error)}）`;
    }
  }

  if (project.enabled === false) {
    ctx.ui.notify(formatStatus([
      {
        title: '项目资产同步',
        items: [
          `项目目录：${root}`,
          `项目 ID：${project.project_id}`,
          '同步状态：已停用（当前使用本地知识）',
          `受管目录：${project.skills_root ?? '自动识别'}`,
          `演进策略：${policyLine}`,
        ],
      },
      {
        title: '个人经验采集',
        items: [experienceLine],
      },
    ]), 'info');
    return;
  }

  let endpoint = '未配置';
  try { endpoint = connectionConfig().url; } catch { /* handled during remote check */ }

  const progress = createProgressReporter(ctx, 'OpenViking 状态检查');
  try {
    progress.render({ phase: 'prepare', label: '正在读取远端项目版本' });
    const client = new OpenVikingClient();
    const { head } = await readProjectHead(client, project);
    const manifest = await loadRelease(client, project, head.release_id);
    const nextHint = !includesRoot(profile?.roots, root)
      ? '提示：当前仓库尚未开启个人经验采集，可运行 /evolve-experience enable 开启。'
      : undefined;
    ctx.ui.notify(formatStatus([
      {
        title: '服务连接',
        items: [
          `服务地址：${endpoint}`,
          `连接状态：已连通（账号 ${project.account_id} / 用户 ${project.user_id}）`,
        ],
      },
      {
        title: '项目资产同步',
        items: [
          `项目 ID：${project.project_id}`,
          `远端版本：${head.release_id.slice(0, 12)}（共 ${manifest.files.length} 个资产文件 · ${manifest.wiki.length} 条 Wiki · ${manifest.memory.length} 条共享记忆）`,
          `受管目录：${project.skills_root ?? '自动识别'}`,
          `演进策略：${policyLine}`,
          `故障策略：${project.failure_policy === 'fail' ? 'fail（离线报错）' : 'local（离线回退本地）'}`,
        ],
      },
      {
        title: '个人经验采集',
        items: [experienceLine],
      },
    ], nextHint), 'info');
  } catch (error) {
    if (project.failure_policy === 'fail' || !isUnavailable(error)) throw error;
    const reason = error instanceof Error ? error.message : 'OPENVIKING_UNAVAILABLE';
    ctx.ui.notify(formatStatus([
      {
        title: '服务连接',
        items: [
          `服务地址：${endpoint}`,
          `连接状态：不可用，已按 local 策略回退本地（${reason}）`,
        ],
      },
      {
        title: '项目资产同步',
        items: [
          `项目 ID：${project.project_id}`,
          `受管目录：${project.skills_root ?? '自动识别'}`,
          `演进策略：${policyLine}`,
        ],
      },
      {
        title: '个人经验采集',
        items: [experienceLine],
      },
    ]), 'warning');
  } finally {
    progress.clear();
  }
}

async function maybeEnableExperience(root: string, ctx: OmpCommandContext) {
  const profile = readExperienceProfile();
  if (includesRoot(profile?.roots, root)) return '已开启';
  const confirmed = await ctx.ui.confirm(
    '顺手开启当前仓库的个人经验采集？',
    [
      `项目：${root}`,
      '仅写入本机用户配置 ~/.evolve/experience.json，记录本仓库参与跨项目个人经验采集。',
      '不会自动发布任何经验；后续发布前仍需审阅并确认（/evolve-experience）。',
    ].join('\n'),
  );
  if (!confirmed) return '暂未开启（后续可运行 /evolve-experience enable）';
  try {
    await experienceCommand(root, 'enable', [], {});
    return '已开启（不会自动发布）';
  } catch (error) {
    return `未开启（${error instanceof Error ? error.message : String(error)}）`;
  }
}

async function handleSyncSkills(root: string, force: boolean, ctx: OmpCommandContext): Promise<void> {
  if (normalizeExistingPathForCompare(gitText(root, ['rev-parse', '--show-toplevel'])) !== normalizeExistingPathForCompare(root)) {
    throw new InputError('请从项目 Git 根目录运行此命令');
  }
  const progress = createProgressReporter(ctx, 'OpenViking Skills 基线同步');
  const preview = await (async () => {
    try {
      progress.render({ phase: 'prepare', label: '正在比对本地与远端 Skills 基线' });
      return await previewSkillPublication(root, { force });
    } finally {
      progress.clear();
    }
  })();

  if (preview.state === 'no_change') {
    ctx.ui.notify(`远端 OpenViking Skills 基线已是最新（版本 ${preview.base_release.slice(0, 12)}），无需发布。`, 'info');
    return;
  }

  const { diff } = preview;
  const confirmLines = [
    `项目：${root}`,
    `服务：${preview.destination!.url}`,
    `项目 ID：${preview.destination!.project.project_id}`,
    `基准版本：${preview.base_release.slice(0, 12)}`,
    `本地提交：${preview.source_commit.slice(0, 12)}`,
    ...(diff.root_migration
      ? [`目录迁移：${diff.root_migration.from}/ → ${diff.root_migration.to}/（迁移 ${diff.moved.length} 个文件，已有内容直接复用）`]
      : []),
    `变更汇总：迁移 ${diff.moved.length} · 新增 ${diff.added.length} · 修改 ${diff.modified.length} · 删除 ${diff.removed.length} · 未变 ${diff.unchanged}`,
    ...(preview.remote_drift
      ? ['', '⚠ 已启用 --force：远端 Skills 自上次同步以来已有变更，本次发布将按当前本地 HEAD 覆盖远端 Skills 基线。']
      : []),
    '',
    '仅更新远端 Skills 基线并刷新本地 materialized.json，原样保留远端已批 Wiki 与共享记忆。',
  ];
  if (!await ctx.ui.confirm('确认同步本地 Skills 基线到远端 OpenViking？', confirmLines.join('\n'))) {
    ctx.ui.notify('已取消，未发布远端 Skills 基线。', 'info');
    return;
  }

  const result = await (async () => {
    try {
      progress.render({ phase: 'prepare', label: '正在发布 Skills 基线到远端' });
      return await publishSkillPublication(root, preview.approval!, progress.render);
    } finally {
      progress.clear();
    }
  })();

  const lines = [
    result.replayed ? '远端 Skills 基线已同步（幂等重放）' : '远端 Skills 基线同步完成',
    '',
    `• 项目 ID：${preview.destination!.project.project_id}`,
    `• 资产版本：${result.release_id}`,
    `• Skills 文件：${result.files} 个`,
    ...(diff.root_migration ? [`• 目录迁移：${diff.root_migration.from}/ → ${diff.root_migration.to}/`] : []),
    '• 知识保留：远端 Wiki 与共享记忆已原样保留，本地 materialized.json 已更新。',
  ];
  if (result.rebound_preparing_sessions?.length) {
    const recovered = result.rebound_preparing_sessions.map(item => `${item.session_id}（revision=${item.orchestration_revision}）`).join('、');
    lines.push(`• 已重绑 ${recovered}，请在 /evolve-init 候选中选择「恢复会话」。`);
  }
  ctx.ui.notify(lines.join('\n'), 'info');
}

async function handlePublication(root: string, action: 'finish' | 'abandon', id: string, ctx: OmpCommandContext, generation: () => number): Promise<void> {
  if (ctx.agent?.kind !== 'main') throw new InputError('请在 OMP 主会话中确认此操作。');
  const [session] = readEvolveSessions(root, id);
  const assets = session?.openviking;
  const publication = assets?.publication;
  if (session?.status !== 'completed' || assets?.phase !== 'ready' || !publication) {
    throw new InputError(`Session ${id} 没有可接手的 OpenViking 收尾任务。`);
  }
  if (publication.state === 'published' || publication.state === 'no_change') {
    ctx.ui.notify(publication.release_id ? `Session ${id} 已发布：${publication.release_id}` : `Session ${id} 已收尾，无需发布。`, 'info');
    return;
  }
  if (publication.state === 'abandoned') {
    ctx.ui.notify(`Session ${id} 已放弃本次发布，本地成果已保留。`, 'info');
    return;
  }
  const abandon = action === 'abandon';
  if (abandon && publication.state !== 'pending') throw new InputError(`Session ${id} 当前为 ${publication.state}，只能放弃 pending 任务。`);
  const project = readProject(root);
  if (!project || project.project_id !== assets.project_id || !abandon && project.enabled === false) {
    throw new InputError(`Session ${id} 绑定的 OpenViking 项目未启用或不匹配。`);
  }
  const epoch = generation();
  const hostSession = ctx.sessionManager.getSessionId();
  const hostLeaf = ctx.sessionManager.getLeafId();
  const connection = abandon ? undefined : connectionConfig();
  const head = abandon ? undefined : workflowHead(root);
  if (!await ctx.ui.confirm(abandon ? '确认永久放弃本次 OpenViking 发布？' : '确认接手 OpenViking 发布？', [
    `项目：${root}`,
    ...(connection ? [`服务：${connection.url}（账号 ${project.account_id} / 用户 ${project.user_id}）`] : []),
    `项目 ID：${project.project_id}`,
    `Session：${id}（revision=${session.revision}）`,
    `固定版本：${assets.release_id}`,
    ...(publication.state === 'running' ? ['仅在确认原发布进程已中断后继续。'] : []),
    abandon ? '保留本地成果和完成回执，不上传，不更改同步设置。此任务无法恢复，后续会话仍可同步相关内容。'
      : '按项目策略回放 Skill，并同步已审批 Wiki 与明确共享的记忆。请先核对当前同步范围。',
  ].join('\n'))) {
    ctx.ui.notify('已取消，未更改发布任务。', 'info');
    return;
  }
  const current = abandon ? undefined : connectionConfig();
  if (generation() !== epoch || ctx.agent?.kind !== 'main' || !ctx.hasUI || ctx.sessionManager.getSessionId() !== hostSession ||
      ctx.sessionManager.getLeafId() !== hostLeaf || realpathSync(ctx.cwd) !== root || JSON.stringify(readProject(root)) !== JSON.stringify(project) ||
      !abandon && (workflowHead(root) !== head || current?.url !== connection?.url || current?.api_key !== connection?.api_key)) {
    throw new InputError('会话、项目或连接已变更，请重新确认。');
  }
  ctx.ui.setWorkingMessage?.(`正在${abandon ? '放弃' : '接手'} OpenViking 发布：${id}`);
  try {
    const result = await runBundledOpenVikingPublication(root, action, id, session.revision);
    if (result.exit_code !== 0) {
      if (result.stderr.includes('REVISION_CONFLICT')) throw new InputError(`Session ${id} 已变更，请运行 /evolve-status 重新核对发布状态。`);
      throw new InputError(result.stderr.trim() || `Session ${id} 操作未完成。`);
    }
    const { openviking } = JSON.parse(result.stdout) as { openviking: AssetBinding };
    const finished = openviking.publication;
    if (finished?.state === 'abandoned') ctx.ui.notify(`Session ${id} 已放弃本次发布，本地成果已保留。`, 'info');
    else if (finished?.state === 'published') ctx.ui.notify(`Session ${id} 已发布：${finished.release_id}`, 'info');
    else if (finished?.state === 'no_change') ctx.ui.notify(`Session ${id} 已收尾，无需发布。`, 'info');
    else throw new InputError(finished?.error ?? `Session ${id} 发布未完成。`);
  } finally {
    ctx.ui.setWorkingMessage?.();
  }
}

function trackedSkillRoots(root: string, head: string) {
  const paths = gitText(root, ['ls-tree', '-r', '--name-only', '-z', head, '--', ...projectSkillRoots]);
  const found = new Set(paths.split('\0').map(projectSkillRootOf));
  return projectSkillRoots.filter(path => found.has(path));
}

function menuGuard(root: string, ctx: OmpCommandContext, generation: () => number) {
  const epoch = generation();
  const session = ctx.sessionManager.getSessionId();
  const leaf = ctx.sessionManager.getLeafId();
  const profile = JSON.stringify(readProject(root));
  return () => {
    if (generation() !== epoch || !ctx.hasUI || ctx.agent?.kind !== 'main' || ctx.sessionManager.getSessionId() !== session ||
        ctx.sessionManager.getLeafId() !== leaf || realpathSync(ctx.cwd) !== root || JSON.stringify(readProject(root)) !== profile) {
      throw new InputError('会话或项目已变更，请重新选择。');
    }
  };
}

async function selectRoot(ctx: OmpCommandContext, roots: ProjectSkillRoot[], current?: ProjectSkillRoot, allowAuto = false) {
  if (!ctx.ui.select) throw new InputError('当前 OMP 不支持交互选择。');
  const options: Array<ProjectSkillRoot | 'auto'> = [...roots];
  if (allowAuto) options.push('auto');
  const labels = options.map(path => (path === 'auto' ? '自动识别' : path) + (allowAuto && path === (current ?? 'auto') ? '（当前）' : ''));
  const picked = await ctx.ui.select('选择 OpenViking 受管目录（其他目录保留在本地）', labels);
  return picked === undefined ? undefined : options[labels.indexOf(picked)];
}

async function configureRoot(root: string, ctx: OmpCommandContext, generation: () => number) {
  const project = readProject(root);
  if (!project) throw new InputError('项目尚未初始化。请在 /evolve-init 候选中选择 OpenViking。');
  const guard = menuGuard(root, ctx, generation);
  const file = projectFile(root);
  const previous = readFileSync(file);
  const head = workflowHead(root);
  const roots = trackedSkillRoots(root, head);
  if (!roots.length && !project.skills_root) throw new InputError('Git 中还没有 Skill 目录，请先提交需要同步的 Skills。');
  const choice = await selectRoot(ctx, roots, project.skills_root, true);
  if (!choice) return;
  if (choice === (project.skills_root ?? 'auto')) return ctx.ui.notify('受管目录未变。', 'info');
  guard();
  if (workflowHead(root) !== head) throw new InputError('Git 提交已变化，请重新选择目录。');
  if (choice === 'auto') delete project.skills_root;
  else project.skills_root = choice;
  replaceJson(file, previous, project);
  ctx.ui.notify(`受管目录已设为 ${project.skills_root ?? '自动识别'}。仅更新项目配置，未移动文件或发布。`, 'info');
}

async function recoverSession(root: string, ctx: OmpCommandContext, generation: () => number) {
  const project = readProject(root);
  if (!project || project.enabled === false) throw new InputError('当前项目未启用 OpenViking。');
  if (!ctx.ui.select) throw new InputError('当前 OMP 不支持交互选择。');
  const sessions = readEvolveSessions(root).filter(s => s.status === 'open' && s.openviking?.project_id === project.project_id &&
    s.openviking.phase === 'preparing' && !s.openviking.skill_commit && !s.runs.length);
  if (!sessions.length) return ctx.ui.notify('当前项目没有等待恢复的会话。', 'info');
  const guard = menuGuard(root, ctx, generation);
  const labels = sessions.map(s => `${s.id} · ${s.objective.split(/\r?\n/)[0].slice(0, 64)}`);
  const picked = await ctx.ui.select('恢复哪个会话？', labels);
  if (!picked) return;
  const session = sessions[labels.indexOf(picked)];
  if (!session) throw new InputError('未知的会话选项。');
  const id = workflowId(session.id, 'Session ID');
  const path = join(root, '.agent-memory', 'openviking', 'jobs', id, 'prepare.json');
  const refresh = !existsSync(path) || !JSON.parse(readFileSync(path, 'utf8')).skill_commit;
  const head = workflowHead(root);
  const connection = connectionConfig();
  const action = refresh ? '从最新远端版本重新准备' : '继续应用已准备的提交';
  if (!await ctx.ui.confirm(`恢复会话 ${id}？`, `${action}，可能更新本地 Git 和受管目录。不会发布。\n${root}\n${connection.url}`)) return;
  guard();
  const current = connectionConfig();
  if (workflowHead(root) !== head || connection.url !== current.url || connection.api_key !== current.api_key) {
    throw new InputError('Git 提交或连接已变更，请重新选择。');
  }
  ctx.ui.setWorkingMessage?.('正在恢复会话 ' + id);
  try {
    const result = await runBundledOpenVikingSync(root, id, session.revision, refresh);
    if (result.exit_code !== 0) throw new InputError(result.stderr.trim() || '会话同步失败。');
    const { openviking } = JSON.parse(result.stdout) as { openviking: AssetBinding };
    ctx.ui.notify(`会话 ${id} 已就绪，版本 ${openviking.release_id.slice(0, 12)}。`, 'info');
  } finally { ctx.ui.setWorkingMessage?.(); }
}

export async function handleOmpOpenViking(args: string, ctx: OmpCommandContext, generation: () => number): Promise<void> {
  if (ctx.agent && ctx.agent.kind !== 'main') return;
  if (!ctx.hasUI) throw new InputError('请在交互式 OMP 中运行此命令，或使用 evolve openviking CLI');
  try {
    let input = args.trim();
    if (input === 'help' || input === '--help' || input === '-h') {
      ctx.ui.notify(helpText(), 'info');
      return;
    }
    const root = realpathSync(ctx.cwd);
    if (!input && ctx.ui.select && readProject(root)) {
      const guard = menuGuard(root, ctx, generation);
      const picked = await ctx.ui.select('OpenViking', Object.keys(menuActions));
      if (!picked) return;
      guard();
      input = menuActions[picked];
      if (!input) throw new InputError(usage);
    }
    if (input === 'config') return await configureRoot(root, ctx, generation);
    if (input === 'sync') return await recoverSession(root, ctx, generation);
    if (input === 'status') {
      await handleStatus(root, ctx);
      return;
    }
    if (input === 'skills' || input.startsWith('skills ')) {
      const rest = input.slice('skills'.length).trim();
      if (rest && rest !== '--force' && rest !== '-f') throw new InputError(usage);
      try { await handleSyncSkills(root, Boolean(rest), ctx); }
      catch (error) {
        if (!(error instanceof InputError) || !error.message.startsWith('OPENVIKING_MULTIPLE_SKILL_ROOTS:') || !ctx.ui.select) throw error;
        await configureRoot(root, ctx, generation);
      }
      return;
    }
    const publication = /^(finish|abandon)\s+(\S+)$/.exec(input);
    if (publication) {
      await handlePublication(root, publication[1] === 'finish' ? 'finish' : 'abandon', workflowId(publication[2], 'Session ID'), ctx, generation);
      return;
    }
    const match = /^(?:init(?:\s+(.+))?)?$/.exec(input);
    if (!match || match[1]?.startsWith('--')) throw new InputError(usage);
    if (normalizeExistingPathForCompare(gitText(root, ['rev-parse', '--show-toplevel'])) !== normalizeExistingPathForCompare(root)) {
      throw new InputError('请从项目 Git 根目录运行此命令');
    }
    const base = workflowHead(root);
    const existing = readProject(root);
    const specified = match[1]?.replace(/^("|')(.*)\1$/, '$2');
    const policy = specified === undefined ? existing?.evolution_policy : workflowPath(specified);
    if (existing && policy !== existing.evolution_policy) throw new InputError('项目已初始化，请通过 Agent 管理策略，不要重跑 init 来切换策略');
    const session = ctx.sessionManager.getSessionId();
    const leaf = ctx.sessionManager.getLeafId();
    const connection = connectionConfig();
    const roots = existing ? [] : trackedSkillRoots(root, base);
    let skillChoice: SelectedSkillTarget | undefined;
    if (!existing) {
      if (roots.length > 1 && inspectInitSkillRoots(root, base).length !== 1) {
        const selected = await selectRoot(ctx, roots);
        if (selected && selected !== 'auto') skillChoice = { dir: selected + '/', reused: true, target: undefined };
      } else {
        skillChoice = await chooseSkillTarget(root, base, ctx, roots.length > 1 ? roots : []);
      }
    }
    const selectedRoot = roots.length > 1 && skillChoice ? projectSkillRootOf(skillChoice.dir) : undefined;
    if (!existing && !skillChoice) {
      ctx.ui.notify('已取消，未初始化项目。', 'info');
      return;
    }
    const migration = skillChoice?.previousDir
      ? planSkillDirectoryMigration(root, skillChoice.previousDir, skillChoice.dir, skillChoice.agentsDir, { openViking: true, policyPath: policy })
      : undefined;
    if (migration && (migration.oldDirTracked || migration.requiresCommit || migration.policy?.updatedTargets)) {
      ctx.ui.notify(
        '目录切换涉及已跟踪、自定义或已修改的 Skills，或需要改写演进策略；为保证 OpenViking 首次基线提交干净，请先运行 /evolve-init 完成目录切换并提交 Git 变更，再运行 /evolve-init openviking。',
        'info',
      );
      return;
    }
    const switchPrefix = migration
      ? `将先按下列清单从 ${skillChoice!.previousDir} 切换到 ${skillChoice!.dir}，随后`
      : '';
    const effect = existing
      ? '读取已有项目版本；若上次初始化未完成，会重试发布。'
      : skillChoice!.reused
        ? `会复用已有 ${skillChoice!.dir} 创建 Git 基线（含 .evolve/openviking.json），并向服务发布项目 Skills、经批准的 Wiki 和明确标记共享的记忆。未审批的 Wiki 保留在本地。Agent 定义不会上传到远端。`
        : skillChoice!.target === 'evolve'
          ? `${switchPrefix}会创建 Git 基线（含 .evolve/openviking.json、.evolve/skills/ 与 .evolve/agents/），并向服务发布项目 Skills、经批准的 Wiki 和明确标记共享的记忆。未审批的 Wiki 保留在本地；.evolve/agents/ 仅随本地 Git 基线提交，不上传到远端。`
          : `${switchPrefix}会创建 Git 基线（含 .evolve/openviking.json，将项目 Skills 安装到 ${skillChoice!.dir}），并向服务发布项目 Skills、经批准的 Wiki 和明确标记共享的记忆。未审批的 Wiki 保留在本地。Agent 定义仅本地安装到 ${skillChoice!.agentsDir ?? '.agents/agents/'}（OMP 插件自身已自带 agents/），不提交或上传。`;
    const policySummary = policy ?? (existing ? '未绑定（仅同步资产）' : `${defaultEvolutionPolicyPath}（若缺失则创建空策略，只同步资产）`);
    if (!await ctx.ui.confirm('确认初始化 OpenViking 项目资产？', [
      `项目：${root}`,
      `服务：${connection.url}`,
      `策略：${policySummary}`,
      ...(skillChoice
        ? (skillChoice.previousDir
          ? [`原 Skills 目录：${skillChoice.previousDir}`, `新 Skills 目录：${skillChoice.dir}（切换目录）`]
          : [`Skills 目录：${skillChoice.dir}${skillChoice.reused ? '（复用已有目录）' : ''}`])
        : []),
      ...(migration ? skillDirectoryMigrationPreviewLines(migration) : []),
      '',
      effect,
    ].join('\n'))) {
      ctx.ui.notify('已取消，未初始化项目。', 'info');
      return;
    }
    const current = connectionConfig();
    if (ctx.sessionManager.getSessionId() !== session || ctx.sessionManager.getLeafId() !== leaf || realpathSync(ctx.cwd) !== root ||
        workflowHead(root) !== base || JSON.stringify(readProject(root)) !== JSON.stringify(existing) ||
        current.url !== connection.url || current.api_key !== connection.api_key) {
      throw new InputError('会话、项目或连接已变更，请重新执行命令并确认');
    }
    const finishMigration = migration && migrateSkillDirectory(migration);
    const progress = createProgressReporter(ctx, 'OpenViking 项目初始化');
    const result = await (async () => {
      try {
        const requestedTarget = skillChoice?.reused ? undefined : skillChoice?.target;
        return await initializeProject(root, policy, undefined, undefined, requestedTarget, selectedRoot, progress.render);
      } finally { progress.clear(); }
    })();
    finishMigration?.();
    const statusTitle = 'recovered' in result && result.recovered ? '已恢复项目初始化' : result.existing ? '项目已初始化' : '项目初始化完成';
    const localWiki = 'local_only_wiki' in result ? result.local_only_wiki?.length : 0;
    const resolvedSkillsRoot = 'skills_root' in result ? result.skills_root : skillChoice?.dir.replace(/\/$/, '');
    const resolvedAgentsRoot = 'agents_root' in result ? result.agents_root : undefined;
    const post = existing ? undefined : await runLocalInitPostSteps(root, resolvedSkillsRoot, ctx);
    const experienceStatus = await maybeEnableExperience(root, ctx);
    const lines = [
      statusTitle,
      '',
      `• 项目 ID：${result.project.project_id}`,
      `• 资产版本：${result.head.release_id}`,
      '• 配置文件：.evolve/openviking.json',
      ...(resolvedSkillsRoot ? [`• Skills 目录：${resolvedSkillsRoot}/`] : []),
      ...(resolvedAgentsRoot ? [`• Agents 目录：${resolvedAgentsRoot}/（仅本地提交，不上传远端）`] : []),
      ...(post?.ignoreStatus ? [`• 忽略规则：${post.ignoreStatus}`] : []),
      ...(post?.linkStatus ? [`• 本地软链接：${post.linkStatus}`] : []),
      ...(post?.instructionsStatus ? [`• 引导规则：${post.instructionsStatus}`] : []),
      `• 个人经验：${experienceStatus}`,
    ];
    if (localWiki) lines.push(`• 本地保留：${localWiki} 条 Wiki 未匹配审批记录，已保留在本地，未上传。`);
    ctx.ui.notify(lines.join('\n'), 'info');
  } catch (error) {
    ctx.ui.notify(initializationFailure(error), 'error');
  }
}

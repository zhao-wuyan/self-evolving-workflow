import { spawn, execFile } from 'node:child_process';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from '../common.js';

const commands: Record<string, true> = { session: true, run: true, skill: true, experience: true, openviking: true, kb: true, code: true, history: true };
const skillActions: Record<string, true> = { list: true, install: true, sync: true, status: true, link: true, unlink: true, validate: true, inspect: true, workflows: true };
const codeActions: Record<string, true> = { build: true, sync: true, search: true, graph: true, callers: true, callees: true, trace: true };
const historyActions: Record<string, true> = { collect: true, list: true, search: true, show: true };

function hasOnlyEpisodicKind(argv: string[]): boolean {
  const kinds: string[] = [];
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (arg === '--kind') {
      const next = argv[++i];
      if (next === undefined) return false;
      kinds.push(next);
    } else if (arg.startsWith('--kind=')) {
      kinds.push(arg.slice('--kind='.length));
    }
  }
  return kinds.length > 0 && kinds.every(kind => kind === 'episodic');
}

export async function runBundledWorkflow(root: string, argv: unknown, signal?: AbortSignal, agentKind?: 'main' | 'sub') {
  if (!Array.isArray(argv) || !argv.length || argv.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
      !(Object.hasOwn(commands, argv[0]) || argv.length === 1 && (argv[0] === '--help' || argv[0] === '--version' || argv[0] === '-V'))) {
    throw new InputError('Supply a workflow control argv array (session/run/skill/code/history/kb/experience/openviking/--help/--version)');
  }
  if (argv[0] === 'session' && argv[1] === 'ui') {
    throw new InputError('OMP session ui cannot be launched from the non-interactive workflow tool; run evolve session ui in a terminal');
  }
  if (argv[0] === 'skill' && !Object.hasOwn(skillActions, argv[1] ?? 'list')) {
    throw new InputError('OMP supports Skill list/install/sync/status/link/unlink/validate/inspect/workflows');
  }
  if (argv[0] === 'code' && !Object.hasOwn(codeActions, argv[1] ?? '')) {
    throw new InputError('OMP supports Code Graph build/sync/search/graph/callers/callees/trace');
  }
  if (argv[0] === 'history' && !Object.hasOwn(historyActions, argv[1] ?? '')) {
    throw new InputError('OMP supports history collect/list/search/show');
  }
  if (argv[0] === 'experience' && !['status', 'search', 'get'].includes(argv[1])) {
    throw new InputError('OMP may only read personal experience (status/search/get)');
  }
  if (argv[0] === 'kb') {
    const isHarvest = argv[1] === 'harvest' && ['session', 'receipt', 'conversation', 'skill', 'pending'].includes(argv[2]);
    const isCandidatesShow = argv[1] === 'candidates' && argv[2] === 'show';
    const isWikiReview = argv[1] === 'propose' || argv[1] === 'changes';
    if (isWikiReview && argv.some((arg, i) => arg === '--global' || arg === '--scope=global' ||
        (arg === '--scope' && argv[i + 1] === 'global') || arg === '--apply' || arg.startsWith('--apply='))) {
      throw new InputError('OMP Wiki review is limited to the current project; use kb apply <change-id> for interactive approval');
    }
    const isReadOnlyKb = argv[1] === 'sources' || argv[1] === 'lint' || argv[1] === 'closeouts' || argv[1] === 'doctor' || argv[1] === 'analytics' || argv[1] === 'lineage' || argv[1] === 'topics';
    const isConflictsRead = argv[1] === 'conflicts' && argv[2] !== 'resolve';
    const isStoragePreview = argv[1] === 'storage' && !argv.slice(2).some(arg => arg === '--apply' || arg.startsWith('--apply='));
    const isFeedback = argv[1] === 'feedback';
    const isConsolidate = argv[1] === 'consolidate';
    const isReminders = argv[1] === 'reminders' && (argv[2] === undefined || argv[2] === 'ack' || argv[2].startsWith('-'));
    const isEpisodicWrite = (argv[1] === 'add' || argv[1] === 'update') && hasOnlyEpisodicKind(argv);
    if (argv[1] === 'ui' || argv[1] === 'mcp') {
      throw new InputError('OMP kb ui/mcp cannot be launched from the non-interactive workflow tool');
    } else if (argv[1] === 'conflicts' && !isConflictsRead) {
      throw new InputError('OMP kb conflicts supports read-only inspection only; resolving conflicts requires explicit authorization');
    } else if (argv[1] === 'add' || argv[1] === 'update') {
      if (!isEpisodicWrite) {
        throw new InputError('OMP kb add/update requires --kind episodic; Wiki publication requires explicit approval');
      }
    } else if (argv[1] === 'storage' && !isStoragePreview) {
      throw new InputError('OMP kb storage supports read-only preview only; --apply requires explicit authorization');
    } else if (!isHarvest && !isCandidatesShow && !isWikiReview && !isReadOnlyKb && !isConflictsRead && !isStoragePreview && !isFeedback && !isConsolidate && !isReminders) {
      throw new InputError('OMP knowledge closeout supports harvest, candidates show, propose, changes, closeouts, doctor, storage preview, feedback, sources, lint, analytics, conflicts, lineage, topics, consolidate, reminders, and episodic add/update only; publication requires explicit approval');
    }
  }
  if (argv[0] === 'openviking' && argv[1] !== 'policy') throw new InputError('OMP Agent may only manage OpenViking policy');
  if (argv[0] === 'openviking' && argv.slice(2).some(arg => !/^(?:--(?:entry|runner|scenarios|apply)(?:=|$))/.test(arg) && arg.startsWith('-'))) {
    throw new InputError('Invalid OpenViking policy option');
  }
  const rootEscapeFlags = ['--root', '--root-b64', '--db', '--wiki-root', '--component', '--component-context'];
  if (argv.some(arg => rootEscapeFlags.some(flag => arg === flag || arg.startsWith(`${flag}=`)))) {
    throw new InputError('The project root is fixed by the OMP context');
  }
  if (argv[0] === 'skill') {
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--') break;
      if (
        arg === '--path' || arg.startsWith('--path=')
        || arg === '--global' || arg.startsWith('--global=')
      ) {
        throw new InputError('OMP skill commands are restricted to the current project root');
      }
      if (arg === '--scope') {
        if ((argv[i + 1] ?? '').toLowerCase() !== 'project') {
          throw new InputError('OMP skill commands are restricted to the current project root');
        }
        i += 1;
      } else if (arg.startsWith('--scope=') && arg.slice('--scope='.length).toLowerCase() !== 'project') {
        throw new InputError('OMP skill commands are restricted to the current project root');
      }
    }
  }
  return runBundledCli(root, argv, signal, agentKind);
}

// 仅供已确认的交互命令调用，不扩大模型可传入的 argv 范围。
export function runBundledWikiApply(root: string, changeId: string, signal?: AbortSignal) {
  return runBundledCli(root, ['kb', 'apply', changeId, '--scope', 'project'], signal, 'main');
}

export function runBundledOpenVikingSync(root: string, session: string, revision: number, refresh: boolean) {
  return runBundledCli(root, ['openviking', 'sync', '--session', session, '--actor', 'omp-main',
    '--expected-orchestration-revision', String(revision), ...(refresh ? ['--refresh'] : [])]);
}

export function runBundledOpenVikingPublication(root: string, action: 'finish' | 'abandon', session: string, revision: number) {
  return runBundledCli(root, ['openviking', action, '--session', session, '--actor', 'omp-main',
    '--expected-orchestration-revision', String(revision), ...(action === 'abandon' ? ['--confirm'] : [])]);
}

async function runBundledCli(root: string, argv: string[], signal?: AbortSignal, agentKind?: 'main' | 'sub') {
  signal?.throwIfAborted();
  // OMP 的 process.execPath 是 omp.exe；只依赖 Node，不依赖全局 evolve。
  const node = /^node(?:\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : 'node';
  const cli = fileURLToPath(new URL('../workflow-cli.js', import.meta.url));
  const cliArgs = argv.length === 1 && (argv[0] === '--version' || argv[0] === '-V') ? argv : ['--root', root, ...argv];
  const child = spawn(node, [cli, ...cliArgs], {
    env: { ...process.env, EVOLVE_OMP_AGENT_KIND: agentKind ?? 'main',
      ...(/^omp(?:\.exe)?$/i.test(basename(process.execPath)) && !process.env.OMP_EXECUTABLE ? { OMP_EXECUTABLE: process.execPath } : {}) },
    cwd: root, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let stopped: Promise<void> | undefined;
  const stop = () => {
    if (!child.pid || stopped) return;
    const pid = child.pid;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    stopped = promise;
    if (process.platform === 'win32') {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, error => {
        if (error && child.exitCode === null) reject(error); else resolve();
      });
    } else {
      try { process.kill(-pid, 'SIGKILL'); resolve(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') resolve(); else reject(error); }
    }
  };
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  try {
    const exited = Promise.withResolvers<number | null>();
    child.once('error', exited.reject);
    child.once('close', exited.resolve);
    const exit_code = await exited.promise;
    if (stopped) await stopped;
    signal?.throwIfAborted();
    return { exit_code, stdout, stderr };
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

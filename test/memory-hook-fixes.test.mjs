import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MemoryStore, defaultMemoryDbPath } from '../dist/memory.js';
import {
  dismissMemoryHookJobs, enqueueMemoryHook, hasPendingMemoryHookJobs,
  memoryHookJobsPath, readMemoryHookJobs, restoreMemoryHookJobs,
} from '../dist/memory-hook-jobs.js';
import { buildSessionStartNotice, readReminders, recordConversationSignals, remindersPath } from '../dist/memory-reminders.js';

const modules = Object.fromEntries(['common', 'memory-hook-jobs', 'memory-reminders'].map(name =>
  [name, new URL(`../dist/${name}.js`, import.meta.url).href]));
const cli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
const time = '2026-11-16T00:00:00Z';
const row = (type, payload) => JSON.stringify({ timestamp: time, type, payload }) + '\n';
const message = (role, text, phase) => row('response_item', {
  type: 'message', role, phase,
  content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
});
const signal = (session, host = 'codex') => ({ host, session, messages: [{
  id: `${host}:${session}:1`, role: 'assistant',
  content: `根因是先保存 ${session} 的后台任务，再允许会话结束，这条约束需要保留。`,
}] });

async function waitFor(read, label) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(10);
  }
  assert.fail(label);
}

const childPrelude = `
import fs from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
const config = JSON.parse(process.argv[1]);
const { root, gates, modules } = config;
const notify = (type, fields = {}) => process.send?.({ type, ...fields });
const released = name => fs.existsSync(join(gates, name));
function gate(name, fields = {}) {
  notify('gate', { name, ...fields });
  const deadline = Date.now() + 4_000;
  while (!released(name)) {
    if (Date.now() >= deadline) throw new Error('Gate was not released: ' + name);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
async function asyncGate(name) {
  const deadline = Date.now() + 4_000;
  while (!released(name)) {
    if (Date.now() >= deadline) throw new Error('Gate was not released: ' + name);
    await delay(10);
  }
}
if (config.traceTransactions) {
  const { DatabaseSync } = await import(modules.common);
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function(sql, ...args) {
    if (/^BEGIN IMMEDIATE$/i.test(sql)) notify('transaction-attempt');
    return exec.call(this, sql, ...args);
  };
}
`;

async function fixture(t) {
  // worker 会规范化 root；测试闸门也使用真实路径，避免 macOS /var 软链绕过拦截。
  const base = realpathSync(await mkdtemp(join(tmpdir(), 'memory-hook-fixes-')));
  const root = join(base, "workspace's files");
  const home = join(base, 'home');
  const gates = join(base, 'gates');
  await Promise.all([root, home, gates].map(path => mkdir(path, { recursive: true })));
  const env = { ...process.env, HOME: home, USERPROFILE: home,
    CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude') };
  for (const key of Object.keys(env)) if (key.startsWith('AGENT_MEMORY_LLM_') ||
      ['EVOLVE_MODEL_PROVIDER', 'EVOLVE_OMP_AGENT_KIND', 'PI_SESSION_ID'].includes(key)) delete env[key];
  const children = new Set();
  const knownGates = new Set();
  const servers = new Set();

  function start(executable, args, options = {}) {
    const child = spawn(executable, args, { cwd: root, env: { ...env, ...options.env },
      windowsHide: true, shell: false, stdio: options.ipc ? ['pipe', 'pipe', 'pipe', 'ipc'] : 'pipe' });
    const handle = { child, messages: [], stdout: '', stderr: '', result: undefined };
    handle.closed = new Promise(resolve => {
      child.once('error', error => { handle.error = error; });
      child.once('close', (code, termSignal) => {
        handle.result = { code, signal: termSignal };
        resolve(handle.result);
      });
    });
    children.add(handle);
    child.stdout.on('data', chunk => { handle.stdout += chunk; });
    child.stderr.on('data', chunk => { handle.stderr += chunk; });
    child.on('message', item => {
      handle.messages.push(item);
      if (item.type === 'gate') knownGates.add(item.name);
    });
    child.stdin.end(options.input);
    return handle;
  }

  const source = (code, options = {}) => start(process.execPath, ['--input-type=module', '-e',
    childPrelude + '\ntry {\n' + code + '\n} catch (error) { console.error(error); process.exitCode = 1; }\nfinally { if (process.connected) process.disconnect(); }',
    JSON.stringify({ root, gates, modules, ...options.data })], { ...options, ipc: true });
  const release = async name => { knownGates.add(name); await writeFile(join(gates, name), ''); };
  const marker = (handle, predicate, label) => waitFor(() => {
    const item = handle.messages.find(predicate);
    if (!item && handle.result) assert.fail(`${label}: process closed ${JSON.stringify(handle.result)} ${handle.stderr}`);
    return item;
  }, label);
  const joined = async (handle, expectedCode = 0) => {
    await waitFor(() => handle.result, `Child did not close: ${handle.stderr}`);
    assert.ifError(handle.error);
    assert.equal(handle.result.code, expectedCode, handle.stderr + handle.stdout);
    assert.equal(handle.result.signal, null);
    return handle.stdout ? JSON.parse(handle.stdout) : undefined;
  };
  const invoke = async (args, input, overrides = {}) => joined(start(process.execPath,
    [cli, '--root', root, ...args], { input: input === undefined ? undefined : JSON.stringify(input), env: overrides }));

  t.after(async () => {
    for (const name of knownGates) await release(name);
    for (const handle of children) if (!handle.result) handle.child.kill();
    await Promise.all([...children].map(handle => handle.closed));
    const lock = join(memoryHookJobsPath(root), 'worker.lock');
    if (existsSync(lock)) {
      await waitFor(() => !existsSync(lock), 'Detached fixture worker did not release its lock');
    }
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(base, { recursive: true, force: true });
  });

  async function model() {
    const requests = [];
    const server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body);
      const prompt = input.messages.at(-1).content;
      const parsed = /\[([^\]]+)] \[user] \[[^\]]+]: ([\s\S]*?)(?=\n\n\[[^\]]+] \[(?:assistant|user)]|$)/.exec(prompt);
      requests.push({ input, sourceId: parsed?.[1], content: parsed?.[2] });
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify([
        { scene_name: 'project', memories: [{ type: 'work_fact', content: parsed?.[2], source_message_ids: [parsed?.[1]] }] },
      ]) } }] }));
    });
    servers.add(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { requests, env: { AGENT_MEMORY_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      AGENT_MEMORY_LLM_MODEL: 'hook-fix-fixture', AGENT_MEMORY_LLM_TIMEOUT_MS: '5000' } };
  }
  return { root, home, gates, env, source, marker, release, joined, invoke, model, start };
}

function inspectMemory(root, inspect) {
  const memory = new MemoryStore(defaultMemoryDbPath(root), { readOnly: true });
  try { return inspect(memory); } finally { memory.close(); }
}

async function savedTranscript(root, session, fact) {
  const path = join(root, `${session}.jsonl`);
  const content = row('session_meta', { id: session, cwd: root, source: 'cli' }) +
    row('event_msg', { type: 'task_started' }) + message('user', fact) + message('assistant', 'Saved.', 'final_answer');
  await writeFile(path, content);
  return { path, content, event: { hook_event_name: 'Stop', session_id: session, cwd: root, transcript_path: path } };
}

const workerSource = `
const jobs = await import(modules['memory-hook-jobs']);
const lockPath = join(jobs.memoryHookJobsPath(root), 'worker.lock');
if (config.pauseRecovery) {
  const remove = fs.rmSync;
  let paused = false;
  fs.rmSync = function(path, ...args) {
    if (path === lockPath && !paused) { paused = true; gate('stale-before-unlink'); }
    return remove.call(this, path, ...args);
  };
  syncBuiltinESMExports();
}
const result = await jobs.drainMemoryHookJobs(root, async () => {
  const active = join(root, 'active-worker');
  let owned = false;
  try { fs.writeFileSync(active, String(process.pid), { flag: 'wx' }); owned = true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; notify('overlap'); }
  notify('entered');
  try { await asyncGate(config.finishGate); }
  finally { if (owned) fs.rmSync(active); }
});
console.log(JSON.stringify(result));
`;

async function staleJob(f) {
  const saved = await savedTranscript(f.root, 'stale-session', 'Only one worker may extract a session at a time.');
  const { job } = await enqueueMemoryHook(f.root, 'codex', saved.event, { session: 'stale-session', path: saved.path });
  const dead = f.start(process.execPath, ['-e', '']);
  await f.joined(dead);
  assert.throws(() => process.kill(dead.child.pid, 0), error => error.code === 'ESRCH');
  await writeFile(join(memoryHookJobsPath(f.root), 'worker.lock'), JSON.stringify({ pid: dead.child.pid, token: 'dead-owner' }));
  return job;
}

test('stale worker recovery serializes the compare-unlink window across real processes', async t => {
  const f = await fixture(t);
  const job = await staleJob(f);
  const first = f.source(workerSource, { data: { pauseRecovery: true, finishGate: 'first-finish' } });
  await f.marker(first, item => item.type === 'gate', 'First worker did not reach stale unlink');
  const second = f.source(workerSource, { data: { traceTransactions: true, finishGate: 'second-finish' } });
  await f.marker(second, item => ['transaction-attempt', 'entered'].includes(item.type), 'Second worker did not attempt recovery');
  await f.release('stale-before-unlink');
  await f.marker(first, item => item.type === 'entered', 'First worker never entered extraction');
  await f.release('first-finish');
  await f.release('second-finish');
  const results = await Promise.all([f.joined(first), f.joined(second)]);
  assert.equal([...first.messages, ...second.messages].some(item => item.type === 'overlap'), false,
    'Two workers entered extraction while recovering the same stale lock');
  assert.equal(first.stderr.includes('ownership changed') || second.stderr.includes('ownership changed'), false);
  assert.equal(results.reduce((total, result) => total + result.processed, 0), 1);
  const finished = readMemoryHookJobs(f.root).find(item => item.id === job.id);
  assert.equal(finished.state, 'done');
  assert.equal(finished.attempts, 1);
  assert.equal(existsSync(join(memoryHookJobsPath(f.root), 'worker.lock')), false);
});

test('a claimant killed during stale recovery releases coordination for a replacement worker', async t => {
  const f = await fixture(t);
  await staleJob(f);
  const owner = f.source(workerSource, { data: { pauseRecovery: true, finishGate: 'killed-finish' } });
  await f.marker(owner, item => item.type === 'gate', 'Claimant did not reach recovery');
  owner.child.kill();
  await owner.closed;
  await f.release('replacement-finish');
  const replacement = f.source(workerSource, { data: { finishGate: 'replacement-finish' } });
  assert.equal((await f.joined(replacement)).processed, 1);
  assert.equal(readMemoryHookJobs(f.root)[0].state, 'done');
});

test('unconfigured background extraction fails visibly and retries the unchanged transcript after configuration', async t => {
  const f = await fixture(t);
  const saved = await savedTranscript(f.root, 'model-later', 'Use the isolated model endpoint for extraction.');
  assert.deepEqual(await f.invoke(['kb', 'codex-hook'], saved.event), {});
  assert.equal(inspectMemory(f.root, memory => memory.extractionOffset('codex', 'model-later')), 0);
  assert.equal(inspectMemory(f.root, memory => memory.list().results.length), 0);
  assert.deepEqual(await f.invoke(['kb', 'codex-hook', '--background'], saved.event), {});
  const failed = await waitFor(() => {
    const job = readMemoryHookJobs(f.root)[0];
    return job && ['done', 'failed'].includes(job.state) && job;
  }, 'Unconfigured worker did not settle');
  assert.equal(failed.state, 'failed', 'Missing model configuration must not become a completed extraction');
  assert.match(failed.last_error, /configur|base.?url|model/i);
  assert.equal(inspectMemory(f.root, memory => memory.extractionOffset('codex', 'model-later')), 0);
  assert.equal(inspectMemory(f.root, memory => memory.list().results.length), 0);
  const model = await f.model();
  assert.equal((await f.invoke(['kb', 'hook-jobs', 'retry', failed.id], undefined, model.env)).retried, 1);
  const done = await waitFor(() => {
    const job = readMemoryHookJobs(f.root)[0];
    assert.notEqual(job.state, 'failed', job.last_error);
    return job.state === 'done' && job;
  }, 'Configured retry did not complete');
  assert.equal(done.attempts, 2);
  assert.equal(done.last_error, undefined);
  assert.equal(model.requests.length, 1);
  inspectMemory(f.root, memory => {
    const [record] = memory.list().results;
    assert.equal(record.content, 'Use the isolated model endpoint for extraction.');
    assert.equal(memory.sources(record.id)[0].location.path, saved.path);
    assert.equal(memory.extractionOffset('codex', 'model-later'), Buffer.byteLength(saved.content));
  });
  await f.invoke(['kb', 'codex-hook', '--background'], saved.event, model.env);
  assert.equal(model.requests.length, 1);
  assert.equal(readMemoryHookJobs(f.root)[0].attempts, 2);
});

const reminderOperation = `
const reminders = await import(modules['memory-reminders']);
const target = reminders.remindersPath(root);
const read = fs.readFileSync;
let readPaused = false;
fs.readFileSync = function(path, ...args) {
  const value = read.call(this, path, ...args);
  if (path === target && !readPaused) { readPaused = true; gate(config.readGate); }
  return value;
};
syncBuiltinESMExports();
const result = config.operation === 'append'
  ? reminders.recordConversationSignals(root, config.signal)
  : reminders.acknowledgeReminders(root, config.exactId);
console.log(JSON.stringify(result));
`;

async function concurrentReminders(t, firstOperation, ackAll = false) {
  const f = await fixture(t);
  const [old] = recordConversationSignals(f.root, signal('old-session'));
  const operation = (name, readGate, traceTransactions = false) => f.source(reminderOperation, { data: {
    operation: name, readGate, traceTransactions, signal: signal('new-session', 'agy'),
    ...(ackAll ? {} : { exactId: old.id }),
  } });
  const first = operation(firstOperation, 'first-read');
  await f.marker(first, item => item.type === 'gate', 'First reminder operation did not read the store');
  const second = operation(firstOperation === 'ack' ? 'append' : 'ack', 'second-read', true);
  await f.marker(second, item => item.type === 'transaction-attempt' || item.type === 'gate',
    'Second reminder operation made no progress');
  await f.release('first-read');
  await f.joined(first);
  await f.release('second-read');
  await f.joined(second);
  const all = readReminders(f.root, true);
  assert.equal(all.length, 2, 'Concurrent acknowledgement must retain the newly appended reminder');
  assert.equal(all.find(item => item.id === old.id).acknowledged, true, 'Acknowledged reminder was resurrected');
  const next = all.find(item => item.session_id === 'new-session');
  assert.ok(next, 'New reminder was lost');
  assert.equal(Boolean(next.acknowledged), ackAll && firstOperation === 'append');
  assert.deepEqual(readReminders(f.root).map(item => item.session_id),
    ackAll && firstOperation === 'append' ? [] : ['new-session']);
}

test('exact-ID acknowledgement before append preserves the acknowledgement and the new reminder', async t => {
  await concurrentReminders(t, 'ack');
});

test('append before exact-ID acknowledgement preserves the new reminder and acknowledgement', async t => {
  await concurrentReminders(t, 'append');
});

test('ack-all applies to the serialized snapshot when append follows acknowledgement', async t => {
  await concurrentReminders(t, 'ack', true);
});

test('ack-all includes a reminder appended before the acknowledgement transaction', async t => {
  await concurrentReminders(t, 'append', true);
});

test('readers observe a complete old reminder payload until atomic replacement commits', async t => {
  const f = await fixture(t);
  recordConversationSignals(f.root, signal('old-session'));
  const before = await readFile(remindersPath(f.root), 'utf8');
  const writer = f.source(`
const reminders = await import(modules['memory-reminders']);
const target = reminders.remindersPath(root);
const rename = fs.renameSync;
const write = fs.writeFileSync;
fs.renameSync = function(from, to, ...args) {
  if (to === target) gate('before-commit');
  return rename.call(this, from, to, ...args);
};
fs.writeFileSync = function(path, data, ...args) {
  if (path !== target) return write.call(this, path, data, ...args);
  // 将直接覆盖的合法写入窗口停在半份内容，观察无锁读取者的真实行为。
  const bytes = Buffer.from(data);
  const middle = Math.floor(bytes.length / 2);
  const fd = fs.openSync(path, 'w');
  try {
    fs.writeSync(fd, bytes, 0, middle);
    gate('before-commit');
    fs.writeSync(fd, bytes, middle, bytes.length - middle);
  } finally { fs.closeSync(fd); }
};
syncBuiltinESMExports();
console.log(JSON.stringify(reminders.recordConversationSignals(root, config.signal)));
`, { data: { signal: signal('new-session', 'agy') } });
  await f.marker(writer, item => item.type === 'gate', 'Writer did not reach its commit');
  for (let index = 0; index < 10; index++) {
    assert.doesNotThrow(() => readReminders(f.root));
    assert.equal(await readFile(remindersPath(f.root), 'utf8'), before);
    assert.deepEqual(readReminders(f.root).map(item => item.session_id), ['old-session']);
  }
  await f.release('before-commit');
  await f.joined(writer);
  assert.deepEqual(readReminders(f.root).map(item => item.session_id), ['old-session', 'new-session']);
  assert.equal(JSON.parse(await readFile(remindersPath(f.root), 'utf8')).items.length, 2);
});

test('mixed-host and legacy reminders retain their source host and exact session in every host notice', async t => {
  const f = await fixture(t);
  recordConversationSignals(f.root, signal('agy-current', 'agy'));
  recordConversationSignals(f.root, signal('codex-current', 'codex'));
  recordConversationSignals(f.root, signal('legacy-agy', 'agy'));
  const stored = JSON.parse(await readFile(remindersPath(f.root), 'utf8'));
  const legacy = stored.items.find(item => item.session_id === 'legacy-agy');
  delete legacy.host;
  legacy.recommended_command = 'evolve closeout conversation legacy-agy --host agy --project fixture-project';
  await writeFile(remindersPath(f.root), JSON.stringify(stored));
  const notices = await f.joined(f.source(`
const { buildSessionStartNotice } = await import(modules['memory-reminders']);
console.log(JSON.stringify(['codex', 'agy'].map(host => buildSessionStartNotice(root, host))));
`));
  for (const notice of notices) {
    assert.ok(notice.includes('evolve kb harvest conversation agy-current --host agy --project <project-id>'), notice);
    assert.ok(notice.includes('evolve kb harvest conversation codex-current --host codex --project <project-id>'), notice);
    assert.ok(notice.includes('evolve kb harvest conversation legacy-agy --host agy --project fixture-project'), notice);
    assert.match(notice, /Defer `kb harvest` until explicit closeout/i);
    assert.doesNotMatch(notice, /evolve closeout conversation|<session-id>/);
  }
  const sameConvNotice = await f.joined(f.source(`
const { buildSessionStartNotice } = await import(modules['memory-reminders']);
console.log(JSON.stringify(buildSessionStartNotice(root, 'agy', 'agy-current')));
`));
  assert.ok(!sameConvNotice.includes('agy-current'), sameConvNotice);
  assert.ok(sameConvNotice.includes('codex-current'), sameConvNotice);
});

test('resolveStableHookPath collapses virtual stores and version-manager aliases only when realpath matches', async () => {
  const { resolveStableHookPath } = await import('../dist/memory-config.js');
  const makeDeps = (links, env = {}) => {
    const map = new Map(Object.entries(links).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      env,
      existsSync: (p) => map.has(p.toLowerCase()),
      realpathSync: (p) => {
        const hit = map.get(p.toLowerCase());
        if (!hit) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
        return hit;
      },
    };
  };

  // 1. mise (.mise virtual store + version hash -> latest)
  const miseReal = 'C:\\Users\\dev\\AppData\\Local\\mise\\installs\\npm-evolve\\93bec760\\node_modules\\.mise\\self-evolving-workflow@file+abc\\node_modules\\self-evolving-workflow\\dist\\workflow-cli.js';
  const miseVerOuter = 'C:\\Users\\dev\\AppData\\Local\\mise\\installs\\npm-evolve\\93bec760\\node_modules\\self-evolving-workflow\\dist\\workflow-cli.js';
  const miseLatest = 'C:\\Users\\dev\\AppData\\Local\\mise\\installs\\npm-evolve\\latest\\node_modules\\self-evolving-workflow\\dist\\workflow-cli.js';
  assert.equal(
    resolveStableHookPath(miseReal, makeDeps({
      [miseReal]: miseReal,
      [miseVerOuter]: miseReal,
      [miseLatest]: miseReal,
    })),
    miseLatest,
  );

  // 2. mise pinned older version: unwrap .mise store, but do NOT jump to latest when latest points elsewhere
  const miseOldReal = 'C:\\Users\\dev\\AppData\\Local\\mise\\installs\\npm-evolve\\1b4d37ed\\node_modules\\.mise\\self-evolving-workflow@file+old\\node_modules\\self-evolving-workflow\\dist\\workflow-cli.js';
  const miseOldOuter = 'C:\\Users\\dev\\AppData\\Local\\mise\\installs\\npm-evolve\\1b4d37ed\\node_modules\\self-evolving-workflow\\dist\\workflow-cli.js';
  assert.equal(
    resolveStableHookPath(miseOldReal, makeDeps({
      [miseOldReal]: miseOldReal,
      [miseOldOuter]: miseOldReal,
      [miseLatest]: miseReal,
    })),
    miseOldOuter,
  );

  // 3. pnpm global virtual store
  const pnpmReal = '/home/dev/.local/share/pnpm/global/5/.pnpm/self-evolving-workflow@0.12.0/node_modules/self-evolving-workflow/dist/workflow-cli.js';
  const pnpmStable = '/home/dev/.local/share/pnpm/global/5/node_modules/self-evolving-workflow/dist/workflow-cli.js';
  assert.equal(
    resolveStableHookPath(pnpmReal, makeDeps({ [pnpmReal]: pnpmReal, [pnpmStable]: pnpmReal })),
    pnpmStable,
  );

  // 4. Scoop (Windows)
  const scoopReal = 'C:\\Users\\dev\\scoop\\apps\\nodejs\\24.0.0\\node.exe';
  const scoopCurrent = 'C:\\Users\\dev\\scoop\\apps\\nodejs\\current\\node.exe';
  assert.equal(
    resolveStableHookPath(scoopReal, makeDeps({ [scoopReal]: scoopReal, [scoopCurrent]: scoopReal })),
    scoopCurrent,
  );

  // 5. Homebrew (macOS/Linux)
  const brewReal = '/opt/homebrew/Cellar/node/24.0.0/bin/node';
  const brewOpt = '/opt/homebrew/opt/node/bin/node';
  assert.equal(
    resolveStableHookPath(brewReal, makeDeps({ [brewReal]: brewReal, [brewOpt]: brewReal })),
    brewOpt,
  );

  // 6. fnm
  const fnmReal = '/home/dev/.local/share/fnm/node-versions/v24.0.0/installation/bin/node';
  const fnmDefault = '/home/dev/.local/share/fnm/aliases/default/bin/node';
  assert.equal(
    resolveStableHookPath(fnmReal, makeDeps({ [fnmReal]: fnmReal, [fnmDefault]: fnmReal })),
    fnmDefault,
  );

  // 7. nvm (POSIX)
  const nvmReal = '/home/dev/.nvm/versions/node/v24.0.0/bin/node';
  const nvmCurrent = '/home/dev/.nvm/current/bin/node';
  assert.equal(
    resolveStableHookPath(nvmReal, makeDeps({ [nvmReal]: nvmReal, [nvmCurrent]: nvmReal })),
    nvmCurrent,
  );

  // 8. nvm-windows
  const nvmWinReal = 'C:\\Users\\dev\\AppData\\Local\\nvm\\v24.0.0\\node.exe';
  const nvmWinSymlink = 'C:\\nvm4w\\nodejs\\node.exe';
  assert.equal(
    resolveStableHookPath(
      nvmWinReal,
      makeDeps(
        { [nvmWinReal]: nvmWinReal, [nvmWinSymlink]: nvmWinReal },
        { NVM_HOME: 'C:\\Users\\dev\\AppData\\Local\\nvm', NVM_SYMLINK: 'C:\\nvm4w\\nodejs' },
      ),
    ),
    nvmWinSymlink,
  );

  // 9. Plain local checkout or missing target stays unchanged
  const plain = '/workspace/self-evolving-workflow/dist/workflow-cli.js';
  assert.equal(resolveStableHookPath(plain, makeDeps({ [plain]: plain })), plain);
  assert.equal(resolveStableHookPath(plain, makeDeps({})), plain);
});

test('hook jobs can be dismissed without re-queuing unchanged transcripts and restored later', async t => {
  const { root, invoke } = await fixture(t);
  const transcriptA = join(root, 'session-a.jsonl');
  const transcriptB = join(root, 'session-b.jsonl');
  await writeFile(transcriptA, message('user', 'First session note'));
  await writeFile(transcriptB, message('user', 'Second session note'));

  const { job: jobA } = await enqueueMemoryHook(root, 'codex', { session_id: 'sess-a' }, { session: 'sess-a', path: transcriptA });
  const { job: jobB } = await enqueueMemoryHook(root, 'claude', { session_id: 'sess-b' }, { session: 'sess-b', path: transcriptB });
  assert.equal(hasPendingMemoryHookJobs(root), true);
  assert.ok(buildSessionStartNotice(root, 'codex')?.includes('pending or running'));

  // Dismiss single job by ID
  assert.equal(await dismissMemoryHookJobs(root, jobA.id), 1);
  let jobs = readMemoryHookJobs(root);
  const dismissedA = jobs.find(j => j.id === jobA.id);
  assert.equal(dismissedA?.state, 'dismissed');
  assert.ok(dismissedA?.dismissed_at);
  assert.equal(dismissedA?.generation, jobA.generation + 1);
  assert.equal(jobs.find(j => j.id === jobB.id)?.state, 'pending');

  // Re-enqueuing the same unchanged transcript keeps it dismissed
  const reEnqueueSame = await enqueueMemoryHook(root, 'codex', { session_id: 'sess-a' }, { session: 'sess-a', path: transcriptA });
  assert.equal(reEnqueueSame.queued, false);
  assert.equal(reEnqueueSame.job.state, 'dismissed');

  // Batch dismiss via CLI dismisses remaining pending job B and clears session-start notices
  const cliDismiss = await invoke(['kb', 'hook-jobs', 'dismiss']);
  assert.equal(cliDismiss.dismissed, 1);
  assert.equal(hasPendingMemoryHookJobs(root), false);
  const noticeAfterDismiss = buildSessionStartNotice(root, 'codex');
  assert.equal(noticeAfterDismiss?.includes('pending or running') ?? false, false);
  assert.equal(noticeAfterDismiss?.includes('Memory extraction failed') ?? false, false);

  // Doctor CLI reports dismissed_hook_jobs count
  const doctor = await invoke(['kb', 'doctor']);
  assert.equal(doctor.memory.dismissed_hook_jobs, 2);

  // Restore single job via helper moves it back to pending and clears dismissed_at
  assert.equal(await restoreMemoryHookJobs(root, jobA.id), 1);
  jobs = readMemoryHookJobs(root);
  const restoredA = jobs.find(j => j.id === jobA.id);
  assert.equal(restoredA?.state, 'pending');
  assert.equal(restoredA?.dismissed_at, undefined);
  assert.equal(jobs.find(j => j.id === jobB.id)?.state, 'dismissed');

  // Transcript mutation on dismissed job B naturally re-queues it
  await writeFile(transcriptB, message('user', 'Second session note') + message('user', 'New turn added'));
  const reEnqueueChanged = await enqueueMemoryHook(root, 'claude', { session_id: 'sess-b' }, { session: 'sess-b', path: transcriptB });
  assert.equal(reEnqueueChanged.queued, true);
  assert.equal(reEnqueueChanged.job.state, 'pending');
  assert.equal(reEnqueueChanged.job.dismissed_at, undefined);

  // Invalid IDs are rejected
  await assert.rejects(() => dismissMemoryHookJobs(root, 'not-a-sha256'), /exact hook job ID/i);
  await assert.rejects(() => restoreMemoryHookJobs(root, 'not-a-sha256'), /exact hook job ID/i);
});

test('injected AGENTS.md instructions and echoed reminders are ignored in signals, reminders, and existing polluted stores', async t => {
  const { root } = await fixture(t);
  const { detectEntrySignals, stripInjectedHostContext } = await import('../dist/memory-reminders.js');

  assert.equal(
    stripInjectedHostContext('# AGENTS.md instructions\n\n<INSTRUCTIONS>\n# Codex Code Guidelines\nNever do wrong instead; root cause 规范约束。\n</INSTRUCTIONS>'),
    '',
  );
  assert.equal(
    stripInjectedHostContext('# AGENTS.md instructions\n\n<INSTRUCTIONS>\nThese AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n</INSTRUCTIONS>\n\nPlease fix this bug.'),
    'Please fix this bug.',
  );
  assert.equal(
    stripInjectedHostContext('Update AGENTS.md instructions so instead of X we do Y.'),
    'Update AGENTS.md instructions so instead of X we do Y.',
  );

  assert.deepEqual(
    detectEntrySignals('user', '# AGENTS.md instructions <INSTRUCTIONS> Never use wrong approach instead of root cause 规范。'),
    [],
  );
  assert.deepEqual(
    detectEntrySignals('user', '[Evolve Knowledge & Self-Evolution Reminder]\n- Self-evolution signals (1): wrong approach\n这个提示什么意思？'),
    [],
  );

  // Direct recordConversationSignals rejects injected AGENTS.md and echoed Evolve reminder blocks
  const noneCreated = recordConversationSignals(root, {
    host: 'codex',
    session: '01a26f0e-cdd9-7103-a4dd-f75b84862dfb',
    messages: [
      {
        id: 'codex:1',
        role: 'user',
        timestamp: time,
        content: '# AGENTS.md instructions\n\n<INSTRUCTIONS>\n# Codex Code Guidelines\nWrong instead root cause 规范约束。\n</INSTRUCTIONS>',
      },
      {
        id: 'codex:2',
        role: 'user',
        timestamp: time,
        content: '[Evolve Knowledge & Self-Evolution Reminder]\n- Self-evolution signals (2): wrong instead\n这个提示什么意思？',
      },
    ],
  });
  assert.deepEqual(noneCreated, []);

  // Pre-existing polluted pending-reminders.json entries are filtered from readReminders and buildSessionStartNotice
  await mkdir(join(root, '.evolve'), { recursive: true });
  await writeFile(remindersPath(root), JSON.stringify({
    schema_version: 'evolve-reminders/1.0',
    items: [
      {
        id: 'polluted-1',
        kind: 'evolve_signal',
        session_id: '01a26f0e-cdd9-7103-a4dd-f75b84862dfb',
        host: 'codex',
        summary: '# AGENTS.md instructions <INSTRUCTIONS> # Codex Code Guidelines ## Code Quality Standards ### Code Quality - Follow p...',
        signals: ['user_correction'],
        evidence_ids: ['codex:1'],
        recommended_command: 'evolve kb harvest conversation 01a26f0e-cdd9-7103-a4dd-f75b84862dfb --host codex --project <project-id>',
        created_at: time,
      },
      {
        id: 'real-1',
        kind: 'evolve_signal',
        session_id: 'real-sess',
        host: 'codex',
        summary: '不对，这里漏掉了参数校验。',
        signals: ['user_correction'],
        evidence_ids: ['codex:real:1'],
        recommended_command: 'evolve kb harvest conversation real-sess --host codex --project <project-id>',
        created_at: time,
      },
    ],
  }));

  const active = readReminders(root);
  assert.deepEqual(active.map(r => r.id), ['real-1']);
  const notice = buildSessionStartNotice(root, 'codex');
  assert.ok(notice);
  assert.doesNotMatch(notice, /AGENTS\.md instructions/);
  assert.match(notice, /real-sess/);
});

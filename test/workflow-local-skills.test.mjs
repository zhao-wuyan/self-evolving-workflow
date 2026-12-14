import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { cli, fixture } from './evolve-workflow-support.mjs';
import { bindWorkflowSkill, readWorkflowMarkdown } from '../dist/workflow-skills.js';

function localFixture() {
  const base = mkdtempSync(join(tmpdir(), 'evolve-local-skills-'));
  const root = join(base, 'project');
  const home = join(base, 'home');
  mkdirSync(root); mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude') };
  const call = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
  const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  const packageRoot = join(home, '.claude/skills/ew-orchestrate/steps/ew-analyze');
  put(join(packageRoot, 'SKILL.md'), `---
name: ew-analyze
description: Local workflow fixture
required_links: [references/workflow.md]
contract:
  produces: []
  gates: {exit: []}
---
Read [workflow](references/workflow.md).
`);
  put(join(packageRoot, 'references/workflow.md'), '# Version one\n');
  return { root, home, call, put, packageRoot, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('global local skills run without Git, pin references across upgrades and complete after restart', () => {
  const f = localFixture();
  try {
    f.call('session', 'create', 'Local workflow', '--id', 'local', '--chain', 'ew-analyze,ew-analyze');
    const run = f.call('run', 'create', '--session', 'local');
    assert.match(run.skill_ref.commit, /^snapshot:[a-f0-9]{64}$/);
    assert.ok(existsSync(run.skill_entry_path));
    assert.equal(existsSync(join(f.root, '.git')), false);
    assert.deepEqual(readdirSync(f.root), ['.evolve']);
    f.put(join(f.packageRoot, 'references/workflow.md'), '# Version two\n');
    f.call('run', 'read', 'skill', run.run_id, '--session', 'local');
    const old = f.call('run', 'read', 'skill', run.run_id, 'references/workflow.md', '--from', 'SKILL.md', '--session', 'local');
    assert.equal(old.markdown, '# Version one\n');
    f.call('run', 'complete', run.run_id, '--session', 'local', '--summary', 'Verified local snapshot');
    const next = f.call('run', 'create', '--session', 'local');
    assert.notEqual(next.skill_ref.commit, run.skill_ref.commit);
    rmSync(f.packageRoot, { recursive: true });
    f.call('run', 'read', 'skill', next.run_id, '--session', 'local');
    assert.equal(f.call('run', 'read', 'skill', next.run_id, 'references/workflow.md', '--from', 'SKILL.md', '--session', 'local').markdown, '# Version two\n');
    f.call('run', 'complete', next.run_id, '--session', 'local', '--summary', 'Recovered after source removal');
    assert.equal(f.call('session', 'complete', '--session', 'local').status, 'completed');
  } finally { f.cleanup(); }
});

test('local snapshot tampering and symlink escapes fail closed', () => {
  const f = localFixture();
  try {
    const skill = f.call('skill', 'validate', 'ew-analyze');
    const file = join(f.root, skill.package_path, 'references/workflow.md');
    f.call('session', 'create', 'Tamper check', '--id', 'tamper', '--chain', 'ew-analyze');
    const run = f.call('run', 'create', '--session', 'tamper');
    f.call('run', 'read', 'skill', run.run_id, '--session', 'tamper');
    f.put(file, '# Tampered\n');
    assert.throws(() => f.call('run', 'read', 'skill', run.run_id, 'references/workflow.md', '--from', 'SKILL.md', '--session', 'tamper'), /integrity mismatch/);
    f.put(join(f.packageRoot, 'references/workflow.md'), '# New source\n');
    mkdirSync(join(f.home, 'outside'), { recursive: true });
    symlinkSync(join(f.home, 'outside'), join(f.packageRoot, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => f.call('skill', 'validate', 'ew-analyze'), /symbolic links/);
  } finally { f.cleanup(); }
});

test('auto keeps Git binding; explicit local mode uses uncommitted bytes without changing HEAD or index', () => {
  const f = fixture('evolve-local-compat-');
  try {
    f.write('.git/info/exclude', '.codegraph/\n');
    const head = f.git('rev-parse', 'HEAD');
    assert.equal(f.evolve('skill', 'validate', 'ew-analyze').commit, head);
    const source = f.evolve('skill', 'validate', 'ew-analyze').package_path + '/references/workflow.md';
    f.write(source, '# Uncommitted local workflow\n');
    f.write('.evolve/config.json', JSON.stringify({ workflowSkillSource: 'local' }));
    const before = f.git('status', '--porcelain=v1');
    f.open('local', 'ew-analyze');
    const run = f.next('local');
    assert.match(run.skill_ref.commit, /^snapshot:/);
    f.evolve('run', 'read', 'skill', run.run_id, '--session', 'local');
    assert.equal(f.evolve('run', 'read', 'skill', run.run_id, 'references/workflow.md', '--from', 'SKILL.md', '--session', 'local').markdown, '# Uncommitted local workflow\n');
    assert.equal(f.git('rev-parse', 'HEAD'), head);
    assert.equal(f.git('status', '--porcelain=v1'), before);
    assert.equal(f.git('diff', '--cached'), '');
  } finally { f.cleanup(); }
});

test('bundled skills are available without installation and strict Git remains opt-in', () => {
  const f = localFixture();
  try {
    rmSync(f.packageRoot, { recursive: true });
    const binding = f.call('skill', 'validate', 'ew-init');
    assert.match(binding.commit, /^snapshot:/);
    assert.ok(binding.required_links.includes('references/prepare.md'));
    f.put(join(f.root, '.evolve/config.json'), JSON.stringify({ workflowSkillSource: 'git' }));
    assert.throws(() => f.call('skill', 'validate', 'ew-init'), /Git could not read/);
  } finally { f.cleanup(); }
});

test('local validation and discovery keep upstream contract checks without requiring Git', () => {
  const f = localFixture();
  try {
    const workflows = f.call('skill', 'workflows');
    assert.ok(JSON.stringify(workflows).includes('ew-analyze'));
    f.put(join(f.packageRoot, 'agents/openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n');
    assert.throws(() => f.call('skill', 'validate', 'ew-analyze'), /Invocation parity mismatch/);
    f.put(join(f.packageRoot, 'agents/openai.yaml'), 'policy:\n  allow_implicit_invocation: true\n');
    const validated = f.call('skill', 'validate', 'ew-analyze', '--working-tree');
    assert.match(validated.commit, /^snapshot:/);
    assert.equal(validated.validated, true);
    assert.equal(existsSync(join(f.root, '.git')), false);
  } finally { f.cleanup(); }
});

test('snapshot Markdown cache cannot hide tampering in a long-lived process', () => {
  const f = localFixture();
  try {
    f.put(join(f.root, '.evolve/config.json'), JSON.stringify({ workflowSkillSource: 'local' }));
    f.put(join(f.root, 'skills/ew-orchestrate/steps/ew-analyze/SKILL.md'), readFileSync(join(f.packageRoot, 'SKILL.md')));
    f.put(join(f.root, 'skills/ew-orchestrate/steps/ew-analyze/references/workflow.md'), '# Pinned\n');
    const skill = bindWorkflowSkill(f.root, 'ew-analyze');
    assert.equal(readWorkflowMarkdown(f.root, skill, 'references/workflow.md').markdown, '# Pinned\n');
    f.put(join(f.root, skill.package_path, 'references/workflow.md'), '# Tampered\n');
    assert.throws(() => readWorkflowMarkdown(f.root, skill, 'references/workflow.md'), /integrity mismatch/);
  } finally { f.cleanup(); }
});


test('unborn business repository uses project local skill without making a commit', () => {
  const f = localFixture();
  try {
    execFileSync('git', ['init', '-q'], {cwd: f.root});
    const source = readFileSync(join(f.packageRoot, 'SKILL.md'), 'utf8');
    f.put(join(f.root, '.claude/skills/ew-orchestrate/steps/ew-analyze/SKILL.md'), source);
    f.put(join(f.root, '.claude/skills/ew-orchestrate/steps/ew-analyze/references/workflow.md'), '# Project override\n');
    f.call('session', 'create', 'Unborn project', '--id', 'unborn', '--chain', 'ew-analyze');
    const run = f.call('run', 'create', '--session', 'unborn');
    f.call('run', 'read', 'skill', run.run_id, '--session', 'unborn');
    assert.equal(f.call('run', 'read', 'skill', run.run_id, 'references/workflow.md', '--from', 'SKILL.md', '--session', 'unborn').markdown, '# Project override\n');
    assert.throws(() => execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {cwd: f.root, stdio:'pipe'}));
    assert.equal(execFileSync('git', ['ls-files'], {cwd:f.root,encoding:'utf8'}), '');
    const manifest = join(dirname(dirname(run.skill_entry_path)), 'manifest.json');
    f.put(manifest, '{}');
    assert.throws(() => f.call('run', 'read', 'skill', run.run_id, '--session', 'unborn'), /integrity mismatch/);
  } finally { f.cleanup(); }
});

test('committed business repo without committed skills discovers and validates local skills in auto mode', () => {
  const f = localFixture();
  try {
    execFileSync('git', ['init', '-q'], { cwd: f.root });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: f.root });
    execFileSync('git', ['config', 'user.name', 'Developer'], { cwd: f.root });
    f.put(join(f.root, 'README.md'), '# App\n');
    execFileSync('git', ['add', 'README.md'], { cwd: f.root });
    execFileSync('git', ['commit', '-q', '-m', 'init app'], { cwd: f.root });
    const all = f.call('skill', 'validate', '--all');
    assert.equal(all.failed, 0);
    assert.ok(all.passed > 0);
    assert.ok(all.results.some(item => item.command === 'ew-analyze' && item.ok));
  } finally { f.cleanup(); }
});

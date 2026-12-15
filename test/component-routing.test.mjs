import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const cli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
const bundledCodegraph = dirname(require.resolve('@colbymchenry/codegraph/package.json'));
function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'evolve-components-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const host = join(base, 'host'), component = join(base, 'component'), home = join(base, 'home');
  for (const p of [host, component, home]) mkdirSync(p);
  mkdirSync(join(host, '.evolve'));
  writeFileSync(join(host, 'dependencies.txt'), 'widgets=../component');
  writeFileSync(join(component, 'entry.ts'), 'export function componentOnlySymbol() { return 42; }');
  writeFileSync(join(host, '.evolve/config.json'), JSON.stringify({ components: { widgets: {
    root: '../component', context: 'local-debug', guards: [{ path: 'dependencies.txt',
      sha256: createHash('sha256').update(readFileSync(join(host, 'dependencies.txt'))).digest('hex') }],
  } } }));
  const run = (...args) => spawnSync(process.execPath, [cli, '--root', host, ...args], {
    encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, EVOLVE_CODEGRAPH_PATH: '' },
  });
  const routed = (...args) => run(...args, '--component', 'widgets', '--component-context', 'local-debug');
  return { host, component, run, routed };
}

test('routes are discoverable without indexing and require an explicit matching context', t => {
  const { host, component, run } = fixture(t);
  const list = run('code', 'roots');
  assert.equal(list.status, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout).components[0].root, component);
  const search = run('search', 'widgets', '--from', 'kb', '--mode', 'context');
  assert.equal(search.status, 0, search.stderr);
  assert.equal(search.stdout.includes(component), false);
  for (const args of [[], ['--component-context', 'ci']]) {
    const r = run('code', 'search', 'componentOnlySymbol', '--component', 'widgets', ...args);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /requires --component-context/);
  }
  assert.equal(existsSync(join(component, '.codegraph')), false);
  assert.equal(existsSync(join(host, '.codegraph')), false);
});

test('component build, search and symbol reads use the same root without changing host output defaults', t => {
  const { host, component, routed } = fixture(t);
  const build = routed('code', 'build');
  assert.equal(build.status, 0, build.stderr);
  const found = routed('code', 'search', 'componentOnlySymbol');
  assert.equal(found.status, 0, found.stderr);
  const hits = JSON.parse(found.stdout);
  assert.ok(hits.length);
  assert.equal(hits[0].component_root, component);
  const id = hits[0].node.id;
  const read = routed('kb', 'get', id);
  assert.equal(read.status, 0, read.stderr);
  assert.match(read.stdout, /return 42/);
  assert.match(read.stdout, /component_root/);
  const combined = routed('search', 'componentOnlySymbol', '--mode', 'context', '--from', 'code');
  assert.equal(combined.status, 0, combined.stderr);
  assert.equal(JSON.parse(combined.stdout).component_root, component);
  assert.equal(existsSync(join(host, '.codegraph')), false);
});

test('changed dependencies block stale routes and knowledge writes cannot be routed accidentally', t => {
  const { host, component, run, routed } = fixture(t);
  const write = routed('kb', 'add', 'do not write');
  assert.notEqual(write.status, 0);
  assert.equal(existsSync(join(component, '.evolve/memory.db')), false);
  writeFileSync(join(host, 'dependencies.txt'), 'widgets=remote-version');
  assert.equal(JSON.parse(run('code', 'roots').stdout).components[0].ready, false);
  const search = routed('code', 'search', 'componentOnlySymbol');
  assert.notEqual(search.status, 0);
  assert.match(search.stderr, /evidence changed/);
  assert.equal(existsSync(join(component, '.codegraph')), false);
});

test('component routes reject storage overrides and out-of-project evidence', t => {
  const { host, routed } = fixture(t);
  for (const args of [['--db', 'other.db'], ['--wiki-root', '.'], ['--scope', 'global']]) {
    const result = routed('kb', 'list', ...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /storage overrides/);
  }
  const config = join(host, '.evolve/config.json');
  const value = JSON.parse(readFileSync(config, 'utf8'));
  for (const badGuard of ['../component/entry.ts', '../component/missing.txt']) {
    value.components.widgets.guards[0].path = badGuard;
    writeFileSync(config, JSON.stringify(value));
    const result = routed('kb', 'list');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /inside the host project/);
  }
});

test('component search does not create component telemetry or collide with host codegraphPath', t => {
  const { host, component, run, routed } = fixture(t);
  const hostSdk = join(host, 'host-sdk');
  symlinkSync(bundledCodegraph, hostSdk, process.platform === 'win32' ? 'junction' : 'dir');
  const configPath = join(host, '.evolve/config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.codegraphPath = hostSdk;
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(host, 'host.ts'), 'export function hostOnlySymbol() { return 1; }');
  assert.equal(run('code', 'build').status, 0);
  assert.equal(routed('code', 'build').status, 0);

  const search = routed('search', 'componentOnlySymbol', '--scope', 'project');
  assert.equal(search.status, 0, search.stderr);
  const payload = JSON.parse(search.stdout);
  assert.equal(payload.component_root, component);
  assert.ok(payload.results.some(item => item.title === 'componentOnlySymbol'));
  const kbSearch = routed('kb', 'search', 'componentOnlySymbol', '--scope', 'project');
  assert.equal(kbSearch.status, 0, kbSearch.stderr);
  assert.equal(existsSync(join(component, '.evolve')), false);
});

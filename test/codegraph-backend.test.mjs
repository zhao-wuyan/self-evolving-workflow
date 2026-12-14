import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const cli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
const bundled = dirname(require.resolve('@colbymchenry/codegraph/package.json'));
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'evolve-codegraph-backend-')));
  const home = join(root, 'home');
  mkdirSync(home);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (sdkPath, ...args) => spawnSync(process.execPath, [cli, '--root', root, ...args], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, EVOLVE_CODEGRAPH_PATH: sdkPath ?? '' },
  });
  return { root, run };
}

test('code backend reports the bundled SDK without building an index', t => {
  const { root, run } = fixture(t);
  const result = run(undefined, 'code', 'backend');
  assert.equal(result.status, 0, result.stderr);
  const info = JSON.parse(result.stdout);
  assert.equal(info.source, 'bundled');
  assert.equal(info.version, '1.6.4');
  assert.equal(info.packageRoot, realpathSync(bundled));
  assert.equal(existsSync(join(root, '.codegraph')), false);
});

test('a local SDK path with spaces is used for build, search and incremental deletion', t => {
  const { root, run } = fixture(t);
  const sdkPath = join(root, 'local sdk');
  symlinkSync(bundled, sdkPath, process.platform === 'win32' ? 'junction' : 'dir');
  const source = join(root, 'entry.ts');
  writeFileSync(source, 'export function initialSymbol() { return 42; }\n');
  const backend = run(sdkPath, 'code', 'backend');
  assert.equal(backend.status, 0, backend.stderr);
  assert.equal(JSON.parse(backend.stdout).source, 'custom');
  const build = run(sdkPath, 'code', 'build');
  assert.equal(build.status, 0, build.stderr);
  const search = run(sdkPath, 'code', 'search', 'initialSymbol');
  assert.equal(search.status, 0, search.stderr);
  assert.match(search.stdout, /initialSymbol/);
  rmSync(source);
  const sync = run(sdkPath, 'code', 'sync');
  assert.equal(sync.status, 0, sync.stderr);
  const after = run(sdkPath, 'code', 'search', 'initialSymbol');
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(JSON.parse(after.stdout), []);
});

test('invalid explicit SDK paths fail without silently selecting the bundled version', t => {
  const { root, run } = fixture(t);
  for (const bad of ['relative-sdk', join(root, 'missing-sdk')]) {
    const result = run(bad, 'code', 'backend');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /EVOLVE_CODEGRAPH_PATH/);
  }
  const badPackage = join(root, 'wrong-package');
  mkdirSync(badPackage);
  writeFileSync(join(badPackage, 'package.json'), JSON.stringify({ name: 'unrelated', main: 'index.cjs' }));
  const marker = join(root, 'executed');
  writeFileSync(join(badPackage, 'index.cjs'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'bad');`);
  const result = run(badPackage, 'code', 'backend');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /@colbymchenry\/codegraph/);
  assert.equal(existsSync(marker), false);
});

test('an incompatible local SDK reports its missing API', t => {
  const { root, run } = fixture(t);
  const sdkPath = join(root, 'incompatible');
  mkdirSync(sdkPath);
  writeFileSync(join(sdkPath, 'package.json'), JSON.stringify({ name: '@colbymchenry/codegraph', version: '0.0.0', main: 'index.cjs' }));
  writeFileSync(join(sdkPath, 'index.cjs'), 'module.exports = {};');
  const result = run(sdkPath, 'code', 'backend');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing.*CodeGraph/i);
});


test('an already loaded SDK cannot silently switch within the same process', t => {
  const { root } = fixture(t);
  const moduleUrl = new URL('../dist/codegraph-sdk.js', import.meta.url).href;
  const script = `
    import { codeGraphBackend } from ${JSON.stringify(moduleUrl)};
    codeGraphBackend();
    process.env.EVOLVE_CODEGRAPH_PATH = ${JSON.stringify(bundled)};
    codeGraphBackend();
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, EVOLVE_CODEGRAPH_PATH: '' },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /changed after loading CodeGraph/);
});


test('project configuration selects a backend outside the CLI cwd and env overrides it', t => {
  const { root, run } = fixture(t);
  mkdirSync(join(root, '.evolve'));
  const config = join(root, '.evolve', 'config.json');
  writeFileSync(config, JSON.stringify({ codegraphPath: bundled }));
  const result = run(undefined, 'code', 'backend');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).source, 'custom');
  writeFileSync(join(root, 'entry.ts'), 'export function projectSelectedSymbol() { return 1; }');
  const build = run(undefined, 'code', 'build');
  assert.equal(build.status, 0, build.stderr);
  writeFileSync(config, JSON.stringify({ codegraphPath: join(root, 'missing') }));
  const invalid = run(undefined, 'code', 'backend');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /codegraphPath/);
  const override = run(bundled, 'code', 'backend');
  assert.equal(override.status, 0, override.stderr);
  writeFileSync(config, '{');
  assert.notEqual(run(undefined, 'code', 'backend').status, 0);
});

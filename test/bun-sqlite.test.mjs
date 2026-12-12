import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// OMP 内置知识工具在 omp.exe 的 Bun 里进程内执行；bun:sqlite 的 close() 不释放未回收的语句，
// 刚建好的 release 缓存目录因此在 Windows 上改名失败（EPERM），每次调用都留下一个 .release-* 目录。
test('bun:sqlite connections release their files on close so a release cache can be renamed', t => {
  const version = spawnSync('bun', ['--version'], { encoding: 'utf8' });
  if (version.error || version.status !== 0) return t.skip('bun is not installed');
  const run = spawnSync('bun', [fileURLToPath(new URL('./bun-sqlite-close.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

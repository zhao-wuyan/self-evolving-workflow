// 由 bun-sqlite.test.mjs 在 Bun 下运行：close() 之后缓存目录必须能立刻改名。句柄未释放时只有 Windows 会拒绝改名。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../dist/common.js';

const folder = mkdtempSync(join(tmpdir(), 'evolve-bun-sqlite-'));
const staging = join(folder, '.release-');
mkdirSync(staging);
const path = join(staging, 'index.db');
const writer = openDb(path);
writer.exec('CREATE TABLE entry (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
const insert = writer.prepare('INSERT INTO entry VALUES (?, ?)');
insert.run('release-cache', 'Deploy from the tagged commit');
// 同一 SQL 复用一条语句：出错和中途断开的迭代之后，再次 prepare 仍要读对。
assert.throws(() => writer.prepare('INSERT INTO entry VALUES (?, ?)').run('release-cache', 'Duplicate'), /UNIQUE/);
insert.run('wiki-entry', 'Publish the release notes');
writer.close();
const reader = openDb(path, true);
const rows = [{ body: 'Deploy from the tagged commit' }, { body: 'Publish the release notes' }];
const select = reader.prepare('SELECT body FROM entry ORDER BY id');
assert.deepEqual(select.all(), rows);
for (const row of reader.prepare('SELECT body FROM entry ORDER BY id').iterate()) break;
assert.deepEqual(select.all(), rows);
reader.close();
// 失败时句柄仍被本进程占用，目录删不掉；保留原始改名错误即可。
renameSync(staging, join(folder, 'faa4273'));
assert.deepEqual(readdirSync(folder), ['faa4273']);
rmSync(folder, { recursive: true, force: true });

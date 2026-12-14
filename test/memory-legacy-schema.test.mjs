import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { MemoryStore } from '../dist/memory.js';
import { DatabaseSync } from '../dist/common.js';

async function legacy(t, hierarchy = false) {
  const root = mkdtempSync(join(tmpdir(), 'evolve-legacy-schema-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'memory.db');
  const store = new MemoryStore(path);
  await store.create({ id: 'legacy-item', content: 'Legacy camera lifecycle evidence', type: 'work_fact', topic: 'camera' });
  if (hierarchy) {
    await store.create({ id: 'legacy-fuzzy', content: 'Camera lifecycle summary', type: 'work_fact', recordKind: 'fuzzy', tier: 'fuzzy', topic: 'camera' });
    store.linkFuzzyMembers('legacy-fuzzy', ['legacy-item'], { foldMembers: false });
  }
  store.close();
  const db = new DatabaseSync(path);
  db.exec('DROP INDEX IF EXISTS idx_memory_records_tier_topic');
  db.exec('DROP INDEX IF EXISTS idx_memory_records_occurred');
  db.exec('ALTER TABLE memory_records DROP COLUMN status');
  db.exec('ALTER TABLE memory_records DROP COLUMN superseded_by');
  db.close();
  return path;
}

test('old hierarchy databases support read-only get/search without schema mutation', async t => {
  const path = await legacy(t, true);
  const store = new MemoryStore(path, { readOnly: true });
  try {
    assert.equal(store.get('legacy-item').status, 'active');
    assert.equal(store.getExact('legacy-item').content, 'Legacy camera lifecycle evidence');
    assert.deepEqual(store.getParentFuzzyIds('legacy-item'), ['legacy-fuzzy']);
    assert.equal(store.get('legacy-fuzzy').fuzzyMemberCount, 1);
    assert.equal(store.getFuzzyMembers('legacy-fuzzy')[0].memberId, 'legacy-item');
    assert.deepEqual(store.getFuzzyCommitSnapshot('legacy-fuzzy').foldedMemberIds, ['legacy-item']);
    assert.equal(store.listTopics()[0].topic, 'camera');
    assert.ok((await store.search('camera', { trackUsage: false })).results.length);
  } finally { store.close(); }
  const db = new DatabaseSync(path, { readOnly: true });
  assert.equal(db.prepare('PRAGMA table_info(memory_records)').all().some(c => c.name === 'status'), false);
  db.close();
});

test('usage tracking migrates old lifecycle schema and preserves content and versions', async t => {
  const path = await legacy(t);
  const store = new MemoryStore(path, { readOnly: true });
  try {
    const before = store.get('legacy-item');
    store.recordHits(['legacy-item']);
    store.recordRead('legacy-item');
    const after = store.get('legacy-item');
    assert.equal(after.content, before.content);
    assert.equal(after.version, before.version);
    assert.equal(after.status, 'active');
  } finally { store.close(); }
  const db = new DatabaseSync(path, { readOnly: true });
  const usage = db.prepare('SELECT search_hits, read_count FROM memory_usage').get();
  assert.equal(usage.search_hits, 1);
  assert.equal(usage.read_count, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_records').get().n, 1);
  db.close();
});

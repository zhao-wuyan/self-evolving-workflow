import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cli } from './evolve-workflow-support.mjs';

test('graph preserves absent paths and relationship evidence in JSON and compact output', () => {
  const root = mkdtempSync(join(tmpdir(), 'evolve-graph-results-'));
  const call = (...args) => execFileSync(process.execPath, [cli, '--root', root, ...args], {encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();
  try {
    writeFileSync(join(root,'sample.js'), 'export function target() {}\nexport function caller() { target(); }\nexport function isolated() {}\n');
    call('code','build');
    const find = name => JSON.parse(call('code','search',name)).find(x => x.node.name===name).node.id;
    const from=find('caller'), to=find('target'), isolated=find('isolated');
    assert.equal(JSON.parse(call('code','graph',from,isolated)),null);
    assert.equal(JSON.parse(call('code','graph',from,isolated,'--verbose')),null);
    assert.equal(JSON.parse(call('code','trace',from,isolated)),null);
    assert.match(call('code','graph',from,isolated,'--format','compact'),/no path/);
    const path=JSON.parse(call('code','graph',from,to));
    assert.equal(path[0].edge,null);
    assert.equal(path[1].edge.kind,'calls');
    assert.equal(typeof path[1].edge.metadata.resolvedBy,'string');
    const neighbors=JSON.parse(call('code','graph',from,'--direction','callees'));
    assert.equal(neighbors[0].edge.kind,'calls');
    assert.equal(typeof neighbors[0].edge.metadata.confidence,'number');
    assert.match(call('code','graph',from,'--direction','callees','--format','compact'),/resolvedBy/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

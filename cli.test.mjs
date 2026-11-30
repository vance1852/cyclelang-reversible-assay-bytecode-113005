import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('./cli.mjs', import.meta.url).pathname;
const run = args => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'workshop-cli-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('命令行全流程：编译→正向→逆查→前走，产物齐全', async () => {
  await withDir(async dir => {
    const c = run(['compile', '--records', 'fixtures', '--target', 'T', '--out', dir]);
    assert.match(c, /可精确保证区间自 read 起/);
    const r = run(['run', '--plan', join(dir, 'plan.json'), '--records', 'fixtures', '--run', 'r1', '--out', dir]);
    assert.match(r, /确认 3 条/);
    const rev = run(['reverse', '--plan', join(dir, 'plan.json'), '--fragment', join(dir, 'fragment-r1.json'),
      '--records', 'fixtures', '--run', 'r1', '--before', 'clip', '--out', dir]);
    assert.match(rev, /"x":7/);
    const report = JSON.parse(await readFile(join(dir, 'reverse-r1-before-clip.json'), 'utf8'));
    assert.deepEqual(report.answer, { x: 7 });
    assert.deepEqual(report.anomalies.map(a => a.lost), [1]);
    assert.deepEqual(report.usedCells.map(u => u.kind), ['branch', 'loss']);
    const rep = run(['replay', '--plan', join(dir, 'plan.json'), '--fragment', join(dir, 'fragment-r1.json'),
      '--records', 'fixtures', '--run', 'r1', '--from', 'initial', '--out', dir]);
    assert.match(rep, /match/);
    const replay = JSON.parse(await readFile(join(dir, 'replay-r1-from-initial.json'), 'utf8'));
    assert.equal(replay.attestation.status, 'match');
    assert.deepEqual(replay.usedReads.map(u => u.value), [4]); // 已用观测取自读数记录
  });
});

test('换下一份脚本与端能力可继续生成产物', async () => {
  await withDir(async dir => {
    const prog2 = join(dir, 'prog2.txt');
    await writeFile(prog2, 'x = read fixed A; t = x; x = clip(x, 0, 6); x = add(x, 2); checkpoint finish(x, t);\n');
    const out1 = join(dir, 'o1');
    const out2 = join(dir, 'o2');
    run(['compile', '--records', 'fixtures', '--target', 'T', '--out', out1]);
    run(['compile', '--records', 'fixtures', '--program', prog2, '--cells', '0', '--reverse-steps', '9', '--out', out2]);
    const p1 = JSON.parse(await readFile(join(out1, 'plan.json'), 'utf8'));
    const p2 = JSON.parse(await readFile(join(out2, 'plan.json'), 'utf8'));
    assert.notEqual(p1.programHash, p2.programHash);
    assert.equal(p2.cells.length, 0); // 暂存别名免见证
    assert.equal(p2.target.cells, 0);
  });
});

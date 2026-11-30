import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compileProgram } from './compile.mjs';
import { runForward } from './forward.mjs';
import { reverseCheck } from './reverse.mjs';

const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
const fixtureSrc = await readFile('fixtures/program.txt', 'utf8');

function observerFromRecords(recs, run) {
  const reads = recs.events.filter(e => e.kind === 'read' && e.run === run);
  return specimen => {
    const ev = reads.find(e => e.ref.replace(/\d+$/, '') === specimen);
    return ev ? { ...recs.sources[ev.ref], ref: ev.ref } : null;
  };
}

function signedOf(run) {
  const ev = records.events.find(e => e.kind === 'signed' && e.run === run);
  return { pc: ev.pc, values: { x: ev.value } };
}

function setup(target) {
  const plan = compileProgram(fixtureSrc, { sources: records.sources, target });
  const fwd = runForward(plan, { run: 'r1', observe: observerFromRecords(records, 'r1') });
  return { plan, fwd };
}

test('端 T：从已签末帧逆推到剪裁之前，定位异常丢失并列出所用证据', () => {
  const { plan, fwd } = setup({ name: 'T', ...records.targets.T });
  const rep = reverseCheck(plan, { run: 'r1', signed: signedOf('r1'), cells: fwd.cells, readLog: fwd.readLog, beforePc: 'clip' });
  assert.equal(rep.answerExact, true);
  assert.deepEqual(rep.answer, { x: 7 });
  assert.deepEqual(rep.anomalies, [{ pc: 'clip', var: 'x', pre: 7, post: 6, lost: 1 }]);
  assert.deepEqual(rep.usedReads.map(r => [r.specimen, r.revision, r.value]), [['A', 1, 4]]);
  assert.deepEqual(rep.usedCells.map(c => [c.slot, c.kind, c.value]), [[0, 'branch', 1], [1, 'loss', 1]]);
  assert.deepEqual(rep.unprovable, []);
  assert.deepEqual(rep.guaranteed.segments, [{ fromPc: 'initial', toPc: 'finish' }]);
  assert.equal(rep.guaranteed.inverseOps, 3);
});

test('端 L：缺丢失量见证时不补零，明确给出仍可保证的值域与区间', () => {
  const { plan, fwd } = setup({ name: 'L', ...records.targets.L });
  const rep = reverseCheck(plan, { run: 'r1', signed: signedOf('r1'), cells: fwd.cells, readLog: fwd.readLog, beforePc: 'clip' });
  assert.equal(rep.answerExact, false);
  assert.equal(rep.answer.x.unknown, true);
  assert.notEqual(rep.answer.x, 0);
  assert.deepEqual(rep.answer.x.domain, [7, null]); // 走入分支且被剪裁到上界：至少为 7
  assert.deepEqual(rep.unprovable.map(u => u.reason), ['missing-witness:loss']);
  // 剪裁之后（含签名末帧）仍精确；原读数点经有证不可变读数重新锚定。
  assert.ok(rep.guaranteed.segments.some(s => s.fromPc === 'add' && s.toPc === 'finish'));
  assert.deepEqual(rep.reanchored, ['read']);
  assert.deepEqual(rep.usedReads.map(r => r.value), [4]);
});

test('逆向操作上限：查询早于可保证区间时明确说明', () => {
  const { plan, fwd } = setup({ name: 'T', ...records.targets.T });
  const rep = reverseCheck(plan, { run: 'r1', signed: signedOf('r1'), cells: fwd.cells, readLog: fwd.readLog, beforePc: 'clip', maxOps: 1 });
  assert.equal(rep.answer, null);
  assert.equal(rep.answerExact, false);
  assert.ok(rep.unprovable.some(u => u.reason === 'beyond-reverse-steps'));
  assert.deepEqual(rep.guaranteed.segments, [{ fromPc: 'add', toPc: 'finish' }]);
});

test('原读数被篡改时检出 read-mismatch', () => {
  const { plan, fwd } = setup({ name: 'T', ...records.targets.T });
  const badLog = fwd.readLog.map(e => ({ ...e, value: 99 }));
  const rep = reverseCheck(plan, { run: 'r1', signed: signedOf('r1'), cells: fwd.cells, readLog: badLog, beforePc: 'clip' });
  assert.ok(rep.unprovable.some(u => /read-mismatch/.test(u.reason)));
});

test('暂存别名方案：零见证单元也能精确逆推', () => {
  const src = 'x = read fixed A; t = x; x = clip(x, 0, 6); x = add(x, 2); checkpoint finish(x, t);';
  const plan = compileProgram(src, { sources: { A2: { revision: 2, value: 9 } }, target: { cells: 0, reverseSteps: 9 } });
  const fwd = runForward(plan, { run: 'r3', observe: () => ({ revision: 2, value: 9 }) });
  const rep = reverseCheck(plan, { run: 'r3', signed: { pc: 'finish', values: { x: 8, t: 9 } }, cells: fwd.cells, readLog: fwd.readLog, beforePc: 'clip' });
  assert.deepEqual(rep.answer, { x: 9, t: 9 });
  assert.deepEqual(rep.anomalies, [{ pc: 'clip', var: 'x', pre: 9, post: 6, lost: 3 }]);
  assert.deepEqual(rep.usedCells, []);
});

test('签帧与锚点不符、查询位置未知都会被拒绝', () => {
  const { plan, fwd } = setup({ name: 'T', ...records.targets.T });
  assert.throws(() => reverseCheck(plan, { run: 'r1', signed: { pc: 'elsewhere', values: { x: 8 } }, cells: fwd.cells, readLog: fwd.readLog, beforePc: 'clip' }), /锚点/);
  assert.throws(() => reverseCheck(plan, { run: 'r1', signed: signedOf('r1'), cells: fwd.cells, readLog: fwd.readLog, beforePc: 'nope' }), /复核位置/);
});

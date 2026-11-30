import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compileProgram } from './compile.mjs';
import { attestEvents, runForward } from './forward.mjs';

const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
const fixtureSrc = await readFile('fixtures/program.txt', 'utf8');

function observerFromRecords(recs, run) {
  const reads = recs.events.filter(e => e.kind === 'read' && e.run === run);
  return specimen => {
    const ev = reads.find(e => e.ref.replace(/\d+$/, '') === specimen);
    if (!ev) return null;
    return { ...recs.sources[ev.ref], ref: ev.ref };
  };
}

const planT = compileProgram(fixtureSrc, { sources: records.sources, target: { name: 'T', ...records.targets.T } });

test('正向 r1：剪裁饱和，见证单元记录分支与丢失量，事件与已签日志一致', () => {
  const r = runForward(planT, { run: 'r1', observe: observerFromRecords(records, 'r1') });
  assert.equal(r.finalState.x, 8);
  assert.deepEqual(r.cells, { 0: 1, 1: 1 }); // 分支=走入，丢失量=1
  assert.deepEqual(r.readLog, [{ run: 'r1', pc: 'read', specimen: 'A', revision: 1, value: 4 }]);
  const attest = attestEvents(r.events, records.events, 'r1');
  assert.equal(attest.missing.length, 0);
  assert.equal(attest.confirmed.length, 3); // read A1、emit start、signed finish=8
  assert.equal(r.signed.values.x, 8);
});

test('正向 r2：条件不满足，无丢失，末值同为 8', () => {
  const r = runForward(planT, { run: 'r2', observe: observerFromRecords(records, 'r2') });
  assert.equal(r.finalState.x, 8);
  assert.deepEqual(r.cells, { 0: 0, 1: 0 });
  assert.equal(r.readLog[0].revision, 2);
});

test('未登记的运行拒绝观测', () => {
  assert.throws(() => runForward(planT, { run: 'r9', observe: observerFromRecords(records, 'r9') }), /未登记/);
});

test('暂存别名方案的端到端正向', () => {
  const src = 'x = read fixed A; t = x; x = clip(x, 0, 6); x = add(x, 2); checkpoint finish(x, t);';
  const plan = compileProgram(src, { sources: { A2: { revision: 2, value: 9 } }, target: { cells: 0, reverseSteps: 9 } });
  const r = runForward(plan, { run: 'r3', observe: () => ({ revision: 2, value: 9 }) });
  assert.deepEqual(r.finalState, { x: 8, t: 9 });
  assert.deepEqual(r.cells, {});
});

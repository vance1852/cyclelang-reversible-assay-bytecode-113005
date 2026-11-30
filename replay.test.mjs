import test from 'node:test';
import assert from 'node:assert/strict';
import { compileProgram } from './compile.mjs';
import { runForward } from './forward.mjs';
import { replayForward } from './replay.mjs';

const SOURCES = { A1: { revision: 1, value: 4 }, B1: { revision: 1, value: 10 } };

function makeForward(src, target, run = 'r1') {
  const plan = compileProgram(src, { sources: SOURCES, target });
  const obs = specimen => (specimen === 'A' ? { revision: 1, value: 4 } : { revision: 1, value: 10 });
  const fwd = runForward(plan, { run, observe: obs });
  return { plan, fwd };
}

test('从中间锚点前走并与实际签帧核对', () => {
  const src = 'x = read fixed A; x = xor(x, 3); checkpoint mid(x); x = add(x, 2); checkpoint finish(x);';
  const { plan, fwd } = makeForward(src, { cells: 1, reverseSteps: 9 });
  assert.deepEqual(fwd.cells, { 0: 7 });
  const rep = replayForward(plan, {
    run: 'r1', fromPc: 'mid', signed: { pc: 'finish', values: { x: 9 } },
    cells: fwd.cells, readLog: fwd.readLog,
  });
  assert.equal(rep.finalState.x, 9);
  assert.equal(rep.attestation.status, 'match');
  assert.deepEqual(rep.usedReads, []); // mid 之后没有读数
});

test('无锚点的位置不能作为起点，并列出可用锚点', () => {
  const src = 'x = read fixed A; checkpoint mid(x); x = add(x, 2); checkpoint finish(x);';
  const { plan, fwd } = makeForward(src, { cells: 1, reverseSteps: 9 });
  assert.throws(
    () => replayForward(plan, { run: 'r1', fromPc: 'add', cells: fwd.cells, readLog: fwd.readLog }),
    /可用锚点|可从前走的位置/,
  );
});

test('正常复核不重新触发已用观测：后缀读数取自读数记录', () => {
  const src = 'x = read fixed A; checkpoint mid(x); z = read fixed B; x = add(x, z); checkpoint finish(x);';
  const { plan, fwd } = makeForward(src, { cells: 1, reverseSteps: 9 });
  const before = JSON.stringify(fwd.readLog);
  const rep = replayForward(plan, {
    run: 'r1', fromPc: 'mid', signed: { pc: 'finish', values: { x: 14 } },
    cells: fwd.cells, readLog: fwd.readLog,
  });
  assert.equal(rep.finalState.x, 14);
  assert.deepEqual(rep.usedReads.map(r => r.specimen), ['B']);
  assert.equal(rep.attestation.status, 'match');
  assert.equal(JSON.stringify(fwd.readLog), before); // 读数记录未被改动
});

test('独立新读值可用于前走但不回填记录', () => {
  const src = 'x = read fixed A; checkpoint mid(x); z = read fixed B; x = add(x, z); checkpoint finish(x);';
  const { plan, fwd } = makeForward(src, { cells: 1, reverseSteps: 9 });
  const before = JSON.stringify(fwd.readLog);
  const rep = replayForward(plan, {
    run: 'r3', fromPc: 'mid', cells: fwd.cells, readLog: fwd.readLog,
    newReadings: { B: { value: 5, revision: 3 } },
  });
  assert.equal(rep.finalState.x, 9); // 4 + 5
  assert.deepEqual(rep.newReads, [{ pc: 'read#2', specimen: 'B', value: 5 }]);
  assert.deepEqual(rep.usedReads, []);
  assert.equal(rep.attestation.status, 'no-signed-frame');
  assert.equal(JSON.stringify(fwd.readLog), before); // 新读不回填
});

test('缺少读数来源时明确报错', () => {
  const src = 'x = read fixed A; checkpoint mid(x); z = read fixed B; x = add(x, z); checkpoint finish(x);';
  const { plan, fwd } = makeForward(src, { cells: 1, reverseSteps: 9 });
  assert.throws(
    () => replayForward(plan, { run: 'r3', fromPc: 'mid', cells: fwd.cells, readLog: fwd.readLog }),
    /缺少读数/,
  );
});

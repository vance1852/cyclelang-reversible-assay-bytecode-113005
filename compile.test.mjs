import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compileProgram } from './compile.mjs';

const SOURCES = { A1: { revision: 1, value: 4 }, A2: { revision: 2, value: 5 } };
const fixtureSrc = await readFile('fixtures/program.txt', 'utf8');

test('端 T（2 单元）：条件剪裁需要分支与丢失量见证，全程可保证', () => {
  const plan = compileProgram(fixtureSrc, { sources: SOURCES, target: { name: 'T', cells: 2, reverseSteps: 6 } });
  assert.deepEqual(plan.cells.map(c => c.kind), ['branch', 'loss']);
  assert.deepEqual(plan.cells.map(c => c.pc), ['clip', 'clip']);
  const cond = plan.steps.find(s => s.pc === 'clip');
  assert.equal(cond.inverse.branchSlot, 0);
  assert.equal(cond.inverse.then.undo[0].lossSlot, 1);
  assert.equal(plan.coverage.guaranteedFromPc, 'read');
  assert.deepEqual(plan.coverage.unprovable, []);
});

test('端 L（1 单元）：只能保住分支见证，剪裁之前不再保证精确', () => {
  const plan = compileProgram(fixtureSrc, { sources: SOURCES, target: { name: 'L', cells: 1, reverseSteps: 4 } });
  assert.deepEqual(plan.cells.map(c => c.kind), ['branch']);
  const cond = plan.steps.find(s => s.pc === 'clip');
  assert.equal(cond.inverse.branchSlot, 0);
  assert.equal(cond.inverse.then.undo[0].lossSlot, null);
  assert.equal(plan.coverage.guaranteedFromPc, 'add');
  assert.deepEqual(plan.coverage.unprovable, [{ pc: 'clip', reason: 'missing-witness:loss' }]);
});

test('暂存别名有证不可变时剪裁免见证', () => {
  const src = 'x = read fixed A; t = x; x = clip(x, 0, 6); x = add(x, 2); checkpoint finish(x, t);';
  const plan = compileProgram(src, { sources: { A2: { revision: 2, value: 9 } }, target: { cells: 0, reverseSteps: 9 } });
  const clip = plan.steps.find(s => s.pc === 'clip');
  assert.equal(clip.inverse.undo[0].alias, 't');
  assert.equal(plan.cells.length, 0);
  assert.equal(plan.coverage.guaranteedFromPc, 'read');
});

test('值域可证条件恒真时免分支见证', () => {
  const src = 'x = read fixed A; x = xor(x, 1); if x >= 7 then x = clip(x, 0, 6); checkpoint finish(x);';
  const plan = compileProgram(src, { sources: { A1: { revision: 1, value: 9 } }, target: { cells: 1, reverseSteps: 9 } });
  const cond = plan.steps.find(s => s.pc === 'clip');
  assert.equal(cond.inverse.provable, 'always');
  assert.deepEqual(plan.cells.map(c => c.kind), ['loss']);
});

test('剪裁前值可直接重用有证不可变的原读数', () => {
  const src = 'x = read fixed A; if x >= 7 then x = clip(x, 0, 6); checkpoint finish(x);';
  const plan = compileProgram(src, { sources: { A1: { revision: 1, value: 9 } }, target: { cells: 0, reverseSteps: 9 } });
  const cond = plan.steps.find(s => s.pc === 'clip');
  assert.equal(cond.inverse.then.undo[0].readPc, 'read');
  assert.equal(plan.cells.length, 0);
});

test('覆盖写：旧值有下游使用时需要保留单元，容量不足则不可证明', () => {
  const src = 'x = read fixed A; x = xor(x, 3); emit peek(x); x = add(10, 1); checkpoint finish(x);';
  const rich = compileProgram(src, { sources: SOURCES, target: { cells: 1, reverseSteps: 9 } });
  const save = rich.cells.find(c => c.kind === 'save');
  assert.equal(save.var, 'x');
  const poor = compileProgram(src, { sources: SOURCES, target: { cells: 0, reverseSteps: 9 } });
  const over = poor.steps.find(s => s.pc === 'add');
  assert.equal(over.inverse.saveSlot, null);
  assert.deepEqual(poor.coverage.unprovable, [{ pc: 'add', reason: 'missing-witness:save' }]);
});

test('逆向操作上限截断可保证区间', () => {
  const src = 'x = read fixed A; x = xor(x, 1); x = add(x, 2); x = xor(x, 4); x = add(x, 8); checkpoint finish(x);';
  const plan = compileProgram(src, { sources: SOURCES, target: { cells: 0, reverseSteps: 2 } });
  assert.equal(plan.coverage.guaranteedFromPc, 'xor#2');
  assert.ok(plan.coverage.unprovable.some(u => u.reason === 'beyond-reverse-steps'));
});

test('缺少锚点、未登记读数、未定义先使用都会被拒绝', () => {
  assert.throws(() => compileProgram('x = read fixed A;', { sources: SOURCES, target: { cells: 0, reverseSteps: 1 } }), /锚点/);
  assert.throws(() => compileProgram('x = read fixed B; checkpoint finish(x);', { sources: SOURCES, target: { cells: 0, reverseSteps: 1 } }), /未登记/);
  assert.throws(() => compileProgram('x = add(y, 1); checkpoint finish(x);', { sources: SOURCES, target: { cells: 0, reverseSteps: 1 } }), /未定义先使用/);
});

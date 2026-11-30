import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { evalChain, evalExpr, extractChain, parseProgram, tokenize } from './lang.mjs';

test('解析 fixtures 规程并派生步位置', async () => {
  const src = await readFile('fixtures/program.txt', 'utf8');
  const { steps } = parseProgram(src);
  assert.deepEqual(steps.map(s => s.pc), ['read', 'start', 'xor', 'clip', 'add', 'finish']);
  assert.deepEqual(steps.map(s => s.kind), ['read', 'emit', 'assign', 'cond', 'assign', 'checkpoint']);
  assert.equal(steps[0].specimen, 'A');
  assert.equal(steps[3].cond.op, '>=');
  assert.equal(steps[5].name, 'finish');
});

test('标签与同名步的位置去重', () => {
  const { steps } = parseProgram('x = read fixed A; x = clip(x, 0, 6); x = clip(x, 0, 5); mark: checkpoint done(x);');
  assert.deepEqual(steps.map(s => s.pc), ['read', 'clip', 'clip#2', 'mark']);
});

test('链式结构提取与求值，剪裁捕获丢失量', () => {
  const expr = { k: 'call', op: 'add', args: [{ k: 'call', op: 'xor', args: [{ k: 'var', name: 'x' }, { k: 'num', v: 3 }] }, { k: 'num', v: 1 }] };
  const links = extractChain(expr, 'x');
  assert.deepEqual(links.map(l => l.op), ['add', 'xor']);
  assert.equal(evalExpr(expr, { x: 4 }), 8);
  const clip = { k: 'call', op: 'clip', args: [{ k: 'var', name: 'x' }, { k: 'num', v: 0 }, { k: 'num', v: 6 }] };
  const r = evalChain(clip, 'x', { x: 9 });
  assert.equal(r.value, 6);
  assert.equal(r.losses[0].delta, 3);
  assert.equal(extractChain({ k: 'var', name: 'y' }, 'x'), null);
});

test('异或拒绝负数，加法拒绝越界', () => {
  const xor = { k: 'call', op: 'xor', args: [{ k: 'var', name: 'x' }, { k: 'num', v: 1 }] };
  assert.throws(() => evalExpr(xor, { x: -1 }), /非负/);
  const add = { k: 'call', op: 'add', args: [{ k: 'var', name: 'x' }, { k: 'num', v: 1 }] };
  assert.throws(() => evalExpr(add, { x: Number.MAX_SAFE_INTEGER }), /安全整数/);
});

test('词法拒绝非法字符', () => {
  assert.throws(() => tokenize('x = x @ 1;'), /无法识别/);
});

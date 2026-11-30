// analyze.mjs — 静态分析：值域（区间）推导、活性分析、逐步可逆性判定。
// 判定规则：
//   xor/add 以常数或锚点变量为参 —— 可逆；
//   clip —— 值域落在剪裁区间内则可证无操作，否则优先重用有证不可变的
//           暂存别名或原读数，再不行则需要丢失量见证；
//   条件赋值 —— 值域可证条件恒真/恒假则免见证，否则需要分支见证；
//   覆盖写 —— 旧值有下游使用才需要恢复：别名、原读数、或保留单元。

import { countVar, exprVars, extractChain } from './lang.mjs';

export const INF = Infinity;

function domOf(node, doms) {
  switch (node.k) {
    case 'num': return [node.v, node.v];
    case 'var': {
      const d = doms.get(node.name);
      if (!d) throw new Error(`变量 ${node.name} 未定义先使用`);
      return d;
    }
    case 'call': {
      const ds = node.args.map(a => domOf(a, doms));
      if (node.op === 'add') return [ds[0][0] + ds[1][0], ds[0][1] + ds[1][1]];
      if (node.op === 'clip') {
        const lo = ds[1][0];
        const hi = ds[2][0];
        const cl = v => Math.min(Math.max(v, lo), hi);
        return [cl(ds[0][0]), cl(ds[0][1])];
      }
      const [a, b] = ds;
      if (a[0] === a[1] && b[0] === b[1]) {
        const v = Number(BigInt(a[0]) ^ BigInt(b[0]));
        return [v, v];
      }
      if (a[0] < 0 || b[0] < 0) return [-INF, INF];
      const bits = h => (h === INF ? INF : h <= 0 ? 0 : Math.floor(Math.log2(h)) + 1);
      const m = Math.max(bits(a[1]), bits(b[1]));
      return [0, m === INF ? INF : 2 ** m - 1];
    }
  }
  throw new Error('未知表达式');
}

export function condCertainty(cond, doms) {
  const a = domOf(cond.left, doms);
  const b = domOf(cond.right, doms);
  switch (cond.op) {
    case '>=': if (a[0] >= b[1]) return true; if (a[1] < b[0]) return false; return null;
    case '<=': if (a[1] <= b[0]) return true; if (a[0] > b[1]) return false; return null;
    case '>': if (a[0] > b[1]) return true; if (a[1] <= b[0]) return false; return null;
    case '<': if (a[1] < b[0]) return true; if (a[0] >= b[1]) return false; return null;
    case '==':
      if (a[0] === a[1] && b[0] === b[1]) return a[0] === b[0];
      if (a[1] < b[0] || b[1] < a[0]) return false;
      return null;
    case '!=':
      if (a[0] === a[1] && b[0] === b[1]) return a[0] !== b[0];
      if (a[1] < b[0] || b[1] < a[0]) return true;
      return null;
  }
  throw new Error('未知比较 ' + cond.op);
}

// readDomain(specimen) -> [lo, hi]；返回每步之前的变量值域。
export function analyzeDomains(steps, readDomain) {
  const before = [];
  const doms = new Map();
  steps.forEach((s, i) => {
    before.push(new Map(doms));
    if (s.kind === 'read') {
      doms.set(s.target, readDomain(s.specimen));
    } else if (s.kind === 'assign') {
      doms.set(s.target, domOf(s.expr, doms));
    } else if (s.kind === 'cond') {
      domOf(s.cond.left, doms);
      domOf(s.cond.right, doms);
      const t = domOf(s.expr, doms);
      const old = doms.get(s.target) ?? [-INF, INF];
      doms.set(s.target, [Math.min(old[0], t[0]), Math.max(old[1], t[1])]);
    }
    void i;
  });
  return { before };
}

function writesVar(step) {
  return step.kind === 'read' || step.kind === 'assign' || step.kind === 'cond' ? step.target : null;
}

export function analyzeLiveness(steps) {
  const liveAfter = new Array(steps.length);
  let live = new Set();
  for (let i = steps.length - 1; i >= 0; i--) {
    liveAfter[i] = new Set(live);
    const s = steps[i];
    const w = writesVar(s);
    if (w) live.delete(w);
    if (s.kind === 'assign') exprVars(s.expr, live);
    if (s.kind === 'cond') {
      exprVars(s.cond.left, live);
      exprVars(s.cond.right, live);
      exprVars(s.expr, live);
    }
    if (s.kind === 'emit' || s.kind === 'checkpoint') for (const a of s.args) live.add(a);
  }
  return liveAfter;
}

// 在 j 步 t = target 复制，且 target 在 (j,i) 内、t 在 (j,末尾] 内均不被重写，
// 且 t 进入终点锚点 —— 则 t 是有证不可变的暂存别名。
function findAlias(target, i, steps, anchorVars) {
  for (let j = i - 1; j >= 0; j--) {
    const s = steps[j];
    if (s.kind !== 'assign' || s.expr.k !== 'var' || s.expr.name !== target) continue;
    const t = s.target;
    if (!anchorVars.has(t) || t === target) continue;
    let ok = true;
    for (let k = j + 1; k < i && ok; k++) {
      const w = writesVar(steps[k]);
      if (w === target || w === t) ok = false;
    }
    for (let k = i + 1; k < steps.length && ok; k++) {
      if (writesVar(steps[k]) === t) ok = false;
    }
    if (ok) return t;
  }
  return null;
}

// target 在 i 之前最近一次写入若是 read fixed，则该原读数有证不可变，可重用。
function lastReadPc(target, i, steps) {
  for (let j = i - 1; j >= 0; j--) {
    if (writesVar(steps[j]) === target) return steps[j].kind === 'read' ? steps[j].pc : null;
  }
  return null;
}

function everWritten(target, i, steps) {
  for (let j = i - 1; j >= 0; j--) if (writesVar(steps[j]) === target) return true;
  return false;
}

function inverseForWrite(target, expr, i, steps, before, liveAfter, anchorVars) {
  const uses = countVar(expr, target);
  if (uses > 1) {
    throw new Error(`第 ${i + 1} 步（${steps[i].pc}）：目标变量 ${target} 在表达式中出现多次，无法判定逆运算`);
  }
  if (uses === 1) {
    const links = extractChain(expr, target);
    const undo = [];
    const needs = [];
    let clips = 0;
    links.forEach((link, li) => {
      if (link.op === 'clip') {
        clips++;
        if (clips > 1) throw new Error(`第 ${i + 1} 步（${steps[i].pc}）：一条链中至多一个剪裁`);
        const lo = link.others[0].v;
        const hi = link.others[1].v;
        const d = before[i].get(target) ?? [-INF, INF];
        if (d[0] >= lo && d[1] <= hi) { undo.push({ op: 'clip', lo, hi, noop: true }); return; }
        const alias = findAlias(target, i, steps, anchorVars);
        if (alias) { undo.push({ op: 'clip', lo, hi, alias }); return; }
        const readPc = lastReadPc(target, i, steps);
        if (readPc) { undo.push({ op: 'clip', lo, hi, readPc }); return; }
        needs.push({ kind: 'loss', link: li });
        undo.push({ op: 'clip', lo, hi, loss: true });
        return;
      }
      const other = link.others[0];
      if (other.k === 'num') { undo.push({ op: link.op, arg: other.v }); return; }
      const v = other.name;
      if (anchorVars.has(v)) undo.push({ op: link.op, argVar: v });
      else {
        needs.push({ kind: 'retain', var: v });
        undo.push({ op: link.op, argVar: v, retain: true });
      }
    });
    return { inverse: { type: 'chain', undo }, needs };
  }
  // 覆盖写：旧值无下游使用则丢弃；否则依次尝试别名、原读数、保留单元。
  if (!liveAfter[i].has(target) || !everWritten(target, i, steps)) {
    return { inverse: { type: 'drop' }, needs: [] };
  }
  const alias = findAlias(target, i, steps, anchorVars);
  if (alias) return { inverse: { type: 'alias', var: alias }, needs: [] };
  const readPc = lastReadPc(target, i, steps);
  if (readPc) return { inverse: { type: 'readlog', readPc }, needs: [] };
  return { inverse: { type: 'saved', var: target }, needs: [{ kind: 'save', var: target }] };
}

export function analyzeInverses(steps, before, liveAfter, anchorVars) {
  return steps.map((s, i) => {
    switch (s.kind) {
      case 'read':
        return { inverse: { type: 'source', specimen: s.specimen }, needs: [] };
      case 'emit':
      case 'checkpoint':
        return { inverse: { type: 'noop' }, needs: [] };
      case 'assign':
        return inverseForWrite(s.target, s.expr, i, steps, before, liveAfter, anchorVars);
      case 'cond': {
        const certain = condCertainty(s.cond, before[i]);
        const thenInv = inverseForWrite(s.target, s.expr, i, steps, before, liveAfter, anchorVars);
        if (certain === true) return { inverse: { type: 'cond', provable: 'always', then: thenInv.inverse }, needs: thenInv.needs };
        if (certain === false) return { inverse: { type: 'cond', provable: 'never' }, needs: [] };
        return {
          inverse: { type: 'cond', branch: true, then: thenInv.inverse },
          needs: [{ kind: 'branch' }, ...thenInv.needs],
        };
      }
    }
    throw new Error('未知语句 ' + s.kind);
  });
}

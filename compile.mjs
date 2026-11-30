// compile.mjs — 回放编译器：把诊断程序与端能力（保留单元数、逆向操作上限）
// 编成一份方案产物。方案声明每步的逆运算、见证单元分配、以及可精确保证的区间。

import { createHash } from 'node:crypto';
import { parseProgram } from './lang.mjs';
import { analyzeDomains, analyzeInverses, analyzeLiveness } from './analyze.mjs';

export function programHash(source) {
  return createHash('sha256').update(String(source)).digest('hex');
}

const KIND_ORDER = { branch: 0, loss: 1, retain: 2, save: 3 };

function finalizeInverse(inv, needs) {
  switch (inv.type) {
    case 'chain':
      return {
        type: 'chain',
        undo: inv.undo.map((u, li) => {
          if (u.op === 'clip') {
            if (u.noop || u.alias || u.readPc) return u;
            const need = needs.find(n => n.kind === 'loss' && n.link === li);
            return { op: 'clip', lo: u.lo, hi: u.hi, lossSlot: need ? need.slot : null };
          }
          if (u.retain) {
            const need = needs.find(n => n.kind === 'retain' && n.var === u.argVar);
            return { op: u.op, argVar: u.argVar, retain: true, retainSlot: need ? need.slot : null };
          }
          return u;
        }),
      };
    case 'cond': {
      const out = { type: 'cond' };
      if (inv.provable) out.provable = inv.provable;
      if (inv.branch) {
        const need = needs.find(n => n.kind === 'branch');
        out.branchSlot = need ? need.slot : null;
      }
      if (inv.then) out.then = finalizeInverse(inv.then, needs);
      return out;
    }
    case 'saved': {
      const need = needs.find(n => n.kind === 'save' && n.var === inv.var);
      return { type: 'saved', var: inv.var, saveSlot: need ? need.slot : null };
    }
    default:
      return inv;
  }
}

function inverseResolved(inv) {
  switch (inv.type) {
    case 'chain':
      return inv.undo.every(u => {
        if (u.op === 'clip') return u.noop || u.alias || u.readPc || u.lossSlot != null;
        return u.arg !== undefined || !u.retain || u.retainSlot != null;
      });
    case 'cond':
      if (inv.provable) return !inv.then || inverseResolved(inv.then);
      return inv.branchSlot != null && inverseResolved(inv.then);
    case 'saved':
      return inv.saveSlot != null;
    case 'unprovable':
      return false;
    default:
      return true;
  }
}

function unresolvedReason(inv) {
  switch (inv.type) {
    case 'chain': {
      const u = inv.undo.find(x => (x.op === 'clip' && !(x.noop || x.alias || x.readPc || x.lossSlot != null))
        || (x.op !== 'clip' && x.retain && x.retainSlot == null));
      return u.op === 'clip' ? 'missing-witness:loss' : 'missing-witness:retain';
    }
    case 'cond':
      if (!inv.provable && inv.branchSlot == null) return 'missing-witness:branch';
      return unresolvedReason(inv.then);
    case 'saved':
      return 'missing-witness:save';
    case 'unprovable':
      return inv.reason;
    default:
      return 'unknown';
  }
}

// source: 程序文本；sources: 已登记读数 {ref: {revision, value}}；
// target: {name?, cells, reverseSteps} 端能力。
export function compileProgram(source, { sources = {}, target } = {}) {
  if (!target || !Number.isInteger(target.cells) || !Number.isInteger(target.reverseSteps)
    || target.cells < 0 || target.reverseSteps < 0) {
    throw new Error('端能力需要非负整数 cells 与 reverseSteps');
  }
  const { steps } = parseProgram(source);
  const ckpts = steps.map((s, i) => (s.kind === 'checkpoint' ? i : -1)).filter(i => i >= 0);
  if (!ckpts.length) throw new Error('程序缺少 checkpoint 终点锚点');
  const anchorStep = ckpts[ckpts.length - 1];
  const anchorVars = new Set(steps[anchorStep].args);

  const readDomain = specimen => {
    const re = new RegExp(`^${specimen}\\d+$`);
    const vals = Object.entries(sources).filter(([ref]) => re.test(ref)).map(([, s]) => s.value);
    if (!vals.length) throw new Error(`读数未登记：${specimen}`);
    return [Math.min(...vals), Math.max(...vals)];
  };

  const { before } = analyzeDomains(steps, readDomain);
  const liveAfter = analyzeLiveness(steps);
  const analyzed = analyzeInverses(steps, before, liveAfter, anchorVars);

  // 每步的见证需求（带上步号与 pc），slot 待分配。
  const perStep = analyzed.map((a, i) => ({
    inverse: a.inverse,
    needs: a.needs.map(n => ({ ...n, step: i, pc: steps[i].pc, slot: null })),
  }));

  // 中间检查点（非终点）是声明式保留，优先占用单元，装不下即失败。
  const reserved = [];
  for (const ci of ckpts.slice(0, -1)) {
    for (const v of steps[ci].args) reserved.push({ kind: 'checkpoint', var: v, step: ci, pc: steps[ci].pc });
  }
  if (reserved.length > target.cells) {
    throw new Error(`声明的检查点需要 ${reserved.length} 个保留单元，超出端能力 ${target.cells}`);
  }
  let budget = target.cells - reserved.length;

  // 见证分配：离签名末端越近越优先（逆向从末帧向回走），同步内 branch < loss < retain < save。
  const allNeeds = perStep.flatMap(p => p.needs);
  const sorted = [...allNeeds].sort((a, b) => b.step - a.step || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  for (const n of sorted) {
    if (budget > 0) { budget--; n.slot = -1; } // 标记已获容量，编号稍后统一
  }

  const cells = reserved.map((n, k) => ({ slot: k, kind: 'checkpoint', step: n.step, pc: n.pc, var: n.var }));
  for (const n of sorted) {
    if (n.slot === -1) {
      n.slot = cells.length;
      cells.push({ slot: n.slot, kind: n.kind, step: n.step, pc: n.pc, ...(n.var ? { var: n.var } : {}), ...(n.link != null ? { link: n.link } : {}) });
    } else {
      n.slot = null;
    }
  }

  const finalInverses = perStep.map(p => finalizeInverse(p.inverse, p.needs));

  // 可精确保证的区间：从末端向回，首个未解决见证或超出逆向步数之处为界。
  const compute = s => s.kind === 'assign' || s.kind === 'cond';
  const unprovable = [];
  let guaranteedFrom = 0;
  let ops = 0;
  let blocked = false;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (!compute(s)) continue;
    const inv = finalInverses[i];
    const resolved = inverseResolved(inv);
    if (!resolved) unprovable.push({ pc: s.pc, reason: unresolvedReason(inv) });
    if (ops + 1 > target.reverseSteps) {
      if (!blocked) { blocked = true; guaranteedFrom = i + 1; unprovable.push({ pc: s.pc, reason: 'beyond-reverse-steps' }); }
      continue;
    }
    if (!resolved) {
      if (!blocked) { blocked = true; guaranteedFrom = i + 1; }
      continue;
    }
    ops++;
  }
  const guaranteedFromPc = steps[guaranteedFrom] ? steps[guaranteedFrom].pc : steps[anchorStep].pc;

  const finalSteps = steps.map((s, i) => ({ ...s, inverse: finalInverses[i] }));

  return {
    version: 1,
    programHash: programHash(source),
    target: { name: target.name ?? null, cells: target.cells, reverseSteps: target.reverseSteps },
    steps: finalSteps,
    cells,
    anchor: { step: anchorStep, pc: steps[anchorStep].pc, vars: steps[anchorStep].args },
    coverage: { guaranteedFromPc, inverseOps: ops, unprovable },
  };
}

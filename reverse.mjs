// reverse.mjs — 逆向检查：从已签末帧向回走，按方案逐步逆运算。
// 见证（分支/丢失量/保留单元）与有证不可变的原读数、暂存别名用于恢复精确值；
// 恢复不出的位置明确标注不可知及其可保证的值域，绝不以补零代替。

const INF = Infinity;

const unknow = (domain, reason, extra = {}) => ({ unknown: true, domain, reason, ...extra });
const isU = v => typeof v !== 'number';

export function dom2json(d) {
  if (!d) return null;
  return [d[0] === -INF ? null : d[0], d[1] === INF ? null : d[1]];
}

function jsonify(v) {
  if (!isU(v)) return v;
  const out = { unknown: true, domain: dom2json(v.domain), reason: v.reason };
  if (v.possibilities) out.possibilities = v.possibilities;
  return out;
}

// 条件对目标变量值域的收紧（taken 分支成立时）。
function refineByCond(domain, cond, target) {
  if (!domain || !cond || cond.left.k !== 'var' || cond.left.name !== target || cond.right.k !== 'num') return domain;
  const r = cond.right.v;
  let [lo, hi] = domain;
  switch (cond.op) {
    case '>=': lo = Math.max(lo, r); break;
    case '>': lo = Math.max(lo, r + 1); break;
    case '<=': hi = Math.min(hi, r); break;
    case '<': hi = Math.min(hi, r - 1); break;
    case '==': lo = Math.max(lo, r); hi = Math.min(hi, r); break;
    default: return domain;
  }
  return lo <= hi ? [lo, hi] : domain;
}

export function reverseCheck(plan, { run, signed, cells = {}, readLog = [], beforePc, maxOps } = {}) {
  if (!signed || signed.pc !== plan.anchor.pc) {
    throw new Error(`签帧与方案锚点不符：期望 ${plan.anchor.pc}，实际 ${signed?.pc ?? '无'}`);
  }
  const limit = maxOps ?? plan.target.reverseSteps;
  const q = plan.steps.findIndex(s => s.pc === beforePc);
  if (q < 0) throw new Error(`未找到复核位置 ${beforePc}；可选：${plan.steps.map(s => s.pc).join(', ')}`);

  const usedReads = [];
  const usedCells = [];
  const unprovable = [];
  const anomalies = [];
  const reanchored = [];
  const cellDef = new Map(plan.cells.map(c => [c.slot, c]));

  const ctx = {
    speculative: false,
    cell(slot, step) {
      if (slot == null) return undefined;
      const v = cells[slot];
      const def = cellDef.get(slot);
      usedCells.push({ slot, kind: def?.kind ?? '?', pc: def?.pc ?? step?.pc ?? null, value: v ?? null });
      return v;
    },
    findRead(pc) {
      const logged = readLog.find(e => e.run === run && e.pc === pc);
      if (logged) usedReads.push(logged);
      return logged;
    },
    noteUnprovable(entry) { if (!ctx.speculative) unprovable.push(entry); },
    noteAnomaly(entry) { if (!ctx.speculative) anomalies.push(entry); },
  };

  function undoLink(link, v, state, step) {
    if (link.op === 'add' || link.op === 'xor') {
      let k;
      if (link.arg !== undefined) k = link.arg;
      else if (link.retainSlot != null) k = ctx.cell(link.retainSlot, step);
      else k = state[link.argVar];
      if (typeof k !== 'number') return isU(v) ? v : unknow(null, `arg-unknown:${link.argVar ?? ''}`);
      if (!isU(v)) return link.op === 'add' ? v - k : Number(BigInt(v) ^ BigInt(k));
      if (!v.domain) return v;
      return link.op === 'add'
        ? { ...v, domain: [v.domain[0] - k, v.domain[1] - k] }
        : { ...v, domain: [0, INF] };
    }
    // clip
    if (link.noop) return v;
    if (link.alias) {
      const a = state[link.alias];
      if (typeof a !== 'number') return isU(v) ? v : unknow(null, `alias-unknown:${link.alias}`);
      if (!isU(v) && a !== v) ctx.noteAnomaly({ pc: step.pc, var: step.target, pre: a, post: v, lost: a - v });
      return a;
    }
    if (link.readPc) {
      const logged = ctx.findRead(link.readPc);
      if (!logged) {
        ctx.noteUnprovable({ pc: step.pc, var: step.target, reason: 'readlog-missing' });
        return isU(v) ? v : unknow(null, 'readlog-missing');
      }
      if (!isU(v) && logged.value !== v) ctx.noteAnomaly({ pc: step.pc, var: step.target, pre: logged.value, post: v, lost: logged.value - v });
      return logged.value;
    }
    if (link.lossSlot != null) {
      const d = ctx.cell(link.lossSlot, step);
      if (typeof d !== 'number' || isU(v)) return isU(v) ? v : unknow(null, 'cell-missing');
      const pre = v + d;
      if (d !== 0) ctx.noteAnomaly({ pc: step.pc, var: step.target, pre, post: v, lost: d });
      return pre;
    }
    // 无丢失量见证：按输出在剪裁区间内的位置判定。
    if (isU(v)) return v;
    if (link.lo < v && v < link.hi) return v; // 内部：未饱和，可证恒等
    const domain = v === link.hi ? [link.hi, INF] : v === link.lo ? [-INF, link.lo] : null;
    if (!domain) {
      ctx.noteUnprovable({ pc: step.pc, var: step.target, reason: 'clip-output-out-of-range' });
      return unknow(null, 'clip-output-out-of-range');
    }
    ctx.noteUnprovable({ pc: step.pc, var: step.target, reason: 'missing-witness:loss', domain: dom2json(domain) });
    return unknow(domain, 'missing-witness:loss');
  }

  function undoChain(step, inv, state) {
    let v = state[step.target];
    if (v === undefined) v = unknow(null, 'not-retained');
    for (const link of inv.undo) v = undoLink(link, v, state, step);
    return { ...state, [step.target]: v };
  }

  function undoWrite(step, inv, state) {
    switch (inv.type) {
      case 'chain':
        return undoChain(step, inv, state);
      case 'cond':
        return undoCond(step, inv, state);
      case 'alias': {
        const a = state[inv.var];
        if (typeof a === 'number') return { ...state, [step.target]: a };
        ctx.noteUnprovable({ pc: step.pc, var: step.target, reason: `alias-unknown:${inv.var}` });
        return { ...state, [step.target]: unknow(null, `alias-unknown:${inv.var}`) };
      }
      case 'saved': {
        const v = inv.saveSlot != null ? ctx.cell(inv.saveSlot, step) : undefined;
        if (typeof v === 'number') return { ...state, [step.target]: v };
        const reason = inv.saveSlot == null ? 'missing-witness:save' : 'cell-missing';
        ctx.noteUnprovable({ pc: step.pc, var: step.target, reason });
        return { ...state, [step.target]: unknow(null, reason) };
      }
      case 'readlog': {
        const logged = ctx.findRead(inv.readPc);
        if (logged) return { ...state, [step.target]: logged.value };
        ctx.noteUnprovable({ pc: step.pc, var: step.target, reason: 'readlog-missing' });
        return { ...state, [step.target]: unknow(null, 'readlog-missing') };
      }
      case 'drop': {
        ctx.noteUnprovable({ pc: step.pc, var: step.target, reason: 'dropped: 覆盖前值无下游使用，未保留' });
        return { ...state, [step.target]: unknow(null, 'dropped') };
      }
      default: {
        const reason = inv.reason ?? 'unprovable';
        ctx.noteUnprovable({ pc: step.pc, var: step.target, reason });
        return { ...state, [step.target]: unknow(null, reason) };
      }
    }
  }

  // 分支见证缺失时，对 taken 分支做一次试探性逆推，用于给出可能性与值域。
  function tryUndo(then, post, state, step) {
    ctx.speculative = true;
    try {
      const st = undoWrite(step, then, { ...state, [step.target]: post });
      const v = st[step.target];
      return isU(v) ? { domain: v.domain ?? null } : { value: v };
    } finally {
      ctx.speculative = false;
    }
  }

  function undoCond(step, inv, state) {
    if (inv.provable === 'never') return state;
    const takenPath = () => {
      const st = undoWrite(step, inv.then, state);
      const v = st[step.target];
      if (isU(v) && v.domain) {
        return { ...st, [step.target]: { ...v, domain: refineByCond(v.domain, step.cond, step.target) } };
      }
      return st;
    };
    if (inv.provable === 'always') return takenPath();
    const b = inv.branchSlot != null ? ctx.cell(inv.branchSlot, step) : undefined;
    if (b === 1) return takenPath();
    if (b === 0) return state;
    // 分支未知：给出两分支的可能性与值域，绝不补零。
    const post = state[step.target];
    const taken = tryUndo(inv.then, post, state, step);
    if (taken.value !== undefined && taken.value === post) return state; // 两分支殊途同归
    const possibilities = [{ branch: 'not-taken', value: jsonify(post) }];
    possibilities.push(taken.value !== undefined
      ? { branch: 'taken', value: taken.value }
      : { branch: 'taken', domain: dom2json(refineByCond(taken.domain, step.cond, step.target)) });
    // 值域包络：每种可能性贡献 [lo, hi]（JSON 中 null 表示无界）。
    const lows = [];
    const highs = [];
    for (const p of possibilities) {
      if (typeof p.value === 'number') { lows.push(p.value); highs.push(p.value); }
      else if (p.domain) { lows.push(p.domain[0] ?? -INF); highs.push(p.domain[1] ?? INF); }
      else { lows.push(-INF); highs.push(INF); }
    }
    const hull = [Math.min(...lows), Math.max(...highs)];
    ctx.noteUnprovable({ pc: step.pc, var: step.target, reason: 'missing-witness:branch', possibilities });
    return { ...state, [step.target]: unknow(hull, 'missing-witness:branch', { possibilities }) };
  }

  // ---- 主循环：从锚点向回走 ----
  const frames = new Map();
  let state = {};
  for (const v of plan.anchor.vars) {
    const val = signed.values?.[v];
    state[v] = typeof val === 'number' ? val : unknow(null, '签帧缺少变量 ' + v);
  }
  frames.set(plan.anchor.step + 1, { ...state });
  let ops = 0;
  let halted = null;
  for (let i = plan.anchor.step; i >= 0; i--) {
    const s = plan.steps[i];
    const inv = s.inverse;
    if (inv.type === 'noop') { frames.set(i, { ...state }); continue; }
    if (inv.type === 'source') {
      const logged = ctx.findRead(s.pc);
      if (!logged) {
        unprovable.push({ pc: s.pc, var: s.target, reason: 'readlog-missing' });
      } else {
        const cur = state[s.target];
        if (typeof cur === 'number') {
          if (cur !== logged.value) unprovable.push({ pc: s.pc, var: s.target, reason: `read-mismatch: 逆推 ${cur} ≠ 登记 ${logged.value}` });
        } else {
          // 有证不可变的原读数：即使中段不可证明，读数点本身重新锚定为精确值。
          state = { ...state, [s.target]: logged.value };
          frames.set(i + 1, { ...state });
          reanchored.push(s.pc);
        }
      }
      const pre = { ...state };
      delete pre[s.target];
      frames.set(i, pre);
      continue;
    }
    if (ops + 1 > limit) {
      halted = { pc: s.pc, reason: 'beyond-reverse-steps', limit };
      unprovable.push(halted);
      break;
    }
    ops++;
    state = undoWrite(s, inv, state);
    frames.set(i, { ...state });
  }

  const framePc = f => (f === 0 ? 'initial' : f > plan.anchor.step ? plan.anchor.pc : plan.steps[f].pc);
  const exactAt = f => frames.has(f) && Object.values(frames.get(f)).every(v => typeof v === 'number');
  const segments = [];
  for (let f = 0, n = plan.anchor.step + 1; f <= n; f++) {
    if (!exactAt(f)) continue;
    let g = f;
    while (g + 1 <= n && exactAt(g + 1)) g++;
    segments.push({ fromPc: framePc(f), toPc: framePc(g) });
    f = g;
  }

  const answerFrame = frames.get(q);
  const answer = answerFrame
    ? Object.fromEntries(Object.entries(answerFrame).map(([k, v]) => [k, jsonify(v)]))
    : null;

  return {
    run,
    query: { beforePc },
    answer,
    answerExact: answerFrame ? Object.values(answerFrame).every(v => typeof v === 'number') : false,
    anomalies,
    usedReads,
    usedCells,
    unprovable,
    reanchored,
    guaranteed: { segments, inverseOps: ops, limit },
    signedAnchor: { pc: signed.pc, values: signed.values },
  };
}

// forward.mjs — 本地正向执行：按编译方案运行诊断程序，
// 填充见证单元（分支/丢失量/保留/检查点），记录已用观测（readLog）与事件。

import { countVar, evalChain, evalCond, evalExpr } from './lang.mjs';

// observe(specimen, {run, pc}) -> {revision, value, ref?} 或 null。
export function runForward(plan, { run, observe }) {
  const state = {};
  const frames = [{ ...state }];
  const cells = {};
  const readLog = [];
  const events = [];
  const fillsAt = new Map();
  for (const c of plan.cells) {
    if (!fillsAt.has(c.step)) fillsAt.set(c.step, []);
    fillsAt.get(c.step).push(c);
  }

  const execWrite = (s, i) => {
    if (countVar(s.expr, s.target) === 1) {
      const r = evalChain(s.expr, s.target, state);
      for (const c of fillsAt.get(i) ?? []) {
        if (c.kind === 'loss') cells[c.slot] = r.losses.length ? r.losses[0].delta : 0;
      }
      state[s.target] = r.value;
    } else {
      state[s.target] = evalExpr(s.expr, state);
      for (const c of fillsAt.get(i) ?? []) if (c.kind === 'loss') cells[c.slot] = 0;
    }
  };

  plan.steps.forEach((s, i) => {
    for (const c of fillsAt.get(i) ?? []) {
      if (c.kind === 'save') cells[c.slot] = state[c.var];
    }
    switch (s.kind) {
      case 'read': {
        const obs = observe(s.specimen, { run, pc: s.pc });
        if (!obs) throw new Error(`读数未登记：${s.specimen}（运行 ${run}，步 ${s.pc}）`);
        readLog.push({ run, pc: s.pc, specimen: s.specimen, revision: obs.revision, value: obs.value });
        events.push({ kind: 'read', ref: obs.ref ?? `${s.specimen}${obs.revision}`, run });
        state[s.target] = obs.value;
        break;
      }
      case 'assign':
        execWrite(s, i);
        break;
      case 'cond': {
        const taken = evalCond(s.cond, state);
        for (const c of fillsAt.get(i) ?? []) if (c.kind === 'branch') cells[c.slot] = taken ? 1 : 0;
        if (taken) execWrite(s, i);
        else for (const c of fillsAt.get(i) ?? []) if (c.kind === 'loss') cells[c.slot] = 0;
        break;
      }
      case 'emit':
        events.push({ kind: 'emit', key: s.name, run });
        break;
      case 'checkpoint':
        if (i === plan.anchor.step) {
          const values = {};
          for (const v of s.args) values[v] = state[v];
          events.push({ kind: 'signed', pc: s.name, ...(s.args.length === 1 ? { value: values[s.args[0]] } : {}), values, run });
        }
        break;
    }
    for (const c of fillsAt.get(i) ?? []) {
      if (c.kind === 'retain' || c.kind === 'checkpoint') cells[c.slot] = state[c.var];
    }
    frames.push({ ...state });
  });

  const signedEv = events.find(e => e.kind === 'signed');
  const signed = signedEv ? { pc: signedEv.pc, values: signedEv.values } : null;
  return { run, frames, finalState: state, cells, readLog, events, signed };
}

// 把本地产生的事件与记录中的已签日志核对（read/emit/signed 逐条匹配）。
export function attestEvents(actual, logged, run) {
  const want = logged.filter(e => e.run === run);
  const confirmed = [];
  const missing = [];
  for (const ev of actual) {
    const m = want.find(w => w.kind === ev.kind
      && (ev.ref === undefined || w.ref === ev.ref)
      && (ev.key === undefined || w.key === ev.key)
      && (ev.pc === undefined || w.pc === ev.pc)
      && (ev.value === undefined || w.value === ev.value));
    (m ? confirmed : missing).push(ev);
  }
  return { confirmed, missing };
}

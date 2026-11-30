// replay.mjs — 维修站前走复核：载入实际签帧、保留片（见证单元）与读数记录，
// 从指定锚点向前重放。已用的观测一律取自 readLog，不重新触发；
// 独立新读值经 newReadings 显式提供，且不回填读数记录。

import { evalChain, evalCond, evalExpr, countVar } from './lang.mjs';

export function replayForward(plan, { run, fromPc, signed = null, cells = {}, readLog = [], newReadings = {} } = {}) {
  let startStep;
  let state;
  let attestation = { status: 'no-signed-frame' };
  if (fromPc === 'initial') {
    startStep = 0;
    state = {};
  } else if (fromPc === plan.anchor.pc) {
    if (!signed || signed.pc !== plan.anchor.pc) throw new Error(`缺少锚点 ${plan.anchor.pc} 的签帧`);
    state = { ...signed.values };
    startStep = plan.anchor.step + 1;
    attestation = { status: 'match', expected: signed.values, actual: { ...signed.values }, note: '起点即签帧' };
  } else {
    const ci = plan.steps.findIndex(s => s.kind === 'checkpoint' && s.pc === fromPc);
    if (ci < 0 || ci === plan.anchor.step) {
      const available = ['initial', ...plan.steps.filter(s => s.kind === 'checkpoint').map(s => s.pc)];
      throw new Error(`步 ${fromPc} 没有可用锚点；可从前走的位置：${available.join(', ')}`);
    }
    state = {};
    for (const c of plan.cells.filter(c => c.step === ci && c.kind === 'checkpoint')) {
      const v = cells[c.slot];
      if (typeof v !== 'number') throw new Error(`保留片缺少锚点变量 ${c.var}（单元 ${c.slot}）`);
      state[c.var] = v;
    }
    startStep = ci + 1;
  }

  const usedReads = [];
  const newReads = [];
  const events = [];
  const checkpointChecks = [];

  for (let i = startStep; i < plan.steps.length; i++) {
    const s = plan.steps[i];
    switch (s.kind) {
      case 'read': {
        const logged = readLog.find(e => e.run === run && e.pc === s.pc);
        if (logged) {
          usedReads.push(logged);
          state[s.target] = logged.value;
        } else if (newReadings[s.specimen] && typeof newReadings[s.specimen].value === 'number') {
          // 独立新读：使用但不回填 readLog。
          state[s.target] = newReadings[s.specimen].value;
          newReads.push({ pc: s.pc, specimen: s.specimen, value: newReadings[s.specimen].value });
        } else {
          throw new Error(`复核缺少读数：${s.specimen}（步 ${s.pc}，已用观测与新读值均不可得）`);
        }
        events.push({ kind: 'read', ref: `${s.specimen}@replay`, run });
        break;
      }
      case 'assign':
      case 'cond': {
        const write = () => {
          state[s.target] = countVar(s.expr, s.target) === 1
            ? evalChain(s.expr, s.target, state).value
            : evalExpr(s.expr, state);
        };
        if (s.kind === 'assign') write();
        else if (evalCond(s.cond, state)) write();
        break;
      }
      case 'emit':
        events.push({ kind: 'emit', key: s.name, run });
        break;
      case 'checkpoint':
        if (i === plan.anchor.step) {
          const actual = {};
          for (const v of s.args) actual[v] = state[v];
          events.push({ kind: 'signed', pc: s.name, values: actual, run });
          if (signed && signed.pc === s.pc) {
            const diffs = s.args.filter(v => signed.values?.[v] !== actual[v]);
            attestation = diffs.length
              ? { status: 'mismatch', expected: signed.values, actual, diffs }
              : { status: 'match', expected: signed.values, actual };
          }
        } else {
          for (const c of plan.cells.filter(c => c.step === i && c.kind === 'checkpoint')) {
            checkpointChecks.push({ pc: s.pc, var: c.var, retained: cells[c.slot] ?? null, recomputed: state[c.var], match: cells[c.slot] === state[c.var] });
          }
        }
        break;
    }
  }

  return { run, fromPc, finalState: state, events, usedReads, newReads, checkpointChecks, attestation };
}

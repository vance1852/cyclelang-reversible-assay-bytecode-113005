// cli.mjs — 命令行入口：compile / run / reverse / replay。
// 产物：plan.json（编译方案）、fragment-<run>.json（保留片与读数记录）、
//       reverse-<run>-before-<pc>.json（逆查报告）、replay-<run>-from-<pc>.json（前走报告）。
// 可换用另一份脚本（--program）与端能力（--cells/--reverse-steps）继续生成产物。

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readInput } from './input.mjs';
import { compileProgram } from './compile.mjs';
import { attestEvents, runForward } from './forward.mjs';
import { reverseCheck } from './reverse.mjs';
import { replayForward } from './replay.mjs';

function parseOpts(args) {
  const o = { _: [] };
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const k = args[i].slice(2);
      o[k] = args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[++i] : true;
    } else o._.push(args[i]);
  }
  return o;
}

const loadJson = async p => JSON.parse(await readFile(p, 'utf8'));
const writeJson = async (dir, name, obj) => {
  await mkdir(dir, { recursive: true });
  const p = join(dir, name);
  await writeFile(p, JSON.stringify(obj, null, 2) + '\n');
  return p;
};

function observerFromRecords(records, run) {
  const reads = records.events.filter(e => e.kind === 'read' && e.run === run);
  return specimen => {
    const ev = reads.find(e => e.ref.replace(/\d+$/, '') === specimen);
    if (!ev) return null;
    const src = records.sources[ev.ref];
    return { revision: src.revision, value: src.value, ref: ev.ref };
  };
}

function signedFromRecords(records, run, plan) {
  const ev = records.events.find(e => e.kind === 'signed' && e.run === run && e.pc === plan.anchor.pc);
  if (!ev) return null;
  return { pc: ev.pc, values: ev.values ?? { [plan.anchor.vars[0]]: ev.value } };
}

function parseNewReadings(list) {
  const out = {};
  for (const item of list ?? []) {
    const [specimen, rest] = item.split('=');
    const [value, revision] = String(rest).split(':');
    out[specimen] = { value: Number(value), revision: revision === undefined ? null : Number(revision) };
  }
  return out;
}

async function resolveTarget(o, records) {
  if (o.target) {
    const t = records.targets[o.target];
    if (!t) throw new Error(`未知目标 ${o.target}；可选：${Object.keys(records.targets).join(', ')}`);
    return { name: o.target, ...t };
  }
  if (o.cells !== undefined && o['reverse-steps'] !== undefined) {
    return { name: null, cells: Number(o.cells), reverseSteps: Number(o['reverse-steps']) };
  }
  throw new Error('需要 --target <名称> 或 --cells N --reverse-steps M');
}

async function cmdCompile(o) {
  const recordsDir = o.records ?? 'fixtures';
  const { source, records } = await readInput(recordsDir);
  const program = o.program ? await readFile(o.program, 'utf8') : source.toString('utf8');
  const target = await resolveTarget(o, records);
  const plan = compileProgram(program, { sources: records.sources, target });
  const out = o.out ?? 'out';
  const p = await writeJson(out, 'plan.json', plan);
  console.log(`方案已写入 ${p}`);
  console.log(`程序 ${plan.programHash.slice(0, 12)}… 目标 ${plan.target.name ?? '自定义'}（cells=${plan.target.cells}, reverseSteps=${plan.target.reverseSteps}）`);
  console.log(`保留单元 ${plan.cells.length}/${plan.target.cells}：${plan.cells.map(c => `${c.slot}:${c.kind}@${c.pc}`).join(' ') || '无'}`);
  console.log(`可精确保证区间自 ${plan.coverage.guaranteedFromPc} 起；不可证明：${plan.coverage.unprovable.map(u => `${u.pc}(${u.reason})`).join(' ') || '无'}`);
}

async function cmdRun(o) {
  const plan = await loadJson(o.plan);
  const { records } = await readInput(o.records ?? 'fixtures');
  const run = o.run;
  const result = runForward(plan, { run, observe: observerFromRecords(records, run) });
  const attest = attestEvents(result.events, records.events, run);
  const fragment = {
    programHash: plan.programHash,
    target: plan.target,
    run,
    cells: result.cells,
    readLog: result.readLog,
    events: result.events,
    finalState: result.finalState,
    signed: result.signed,
  };
  const p = await writeJson(o.out ?? 'out', `fragment-${run}.json`, fragment);
  console.log(`保留片已写入 ${p}`);
  console.log(`末态 ${JSON.stringify(result.finalState)} 见证单元 ${JSON.stringify(result.cells)}`);
  console.log(`与已签日志核对：确认 ${attest.confirmed.length} 条，未在记录中 ${attest.missing.length} 条`);
}

async function cmdReverse(o) {
  const plan = await loadJson(o.plan);
  const fragment = await loadJson(o.fragment);
  const { records } = await readInput(o.records ?? 'fixtures');
  const run = o.run ?? fragment.run;
  const signed = signedFromRecords(records, run, plan) ?? fragment.signed;
  const report = reverseCheck(plan, {
    run,
    signed,
    cells: fragment.cells,
    readLog: fragment.readLog,
    beforePc: o.before,
    maxOps: o['reverse-steps'] !== undefined ? Number(o['reverse-steps']) : undefined,
  });
  const p = await writeJson(o.out ?? 'out', `reverse-${run}-before-${o.before}.json`, report);
  console.log(`逆查报告已写入 ${p}`);
  console.log(`查询 ${o.before} 之前：${JSON.stringify(report.answer)}（精确=${report.answerExact}）`);
  console.log(`异常丢失：${report.anomalies.map(a => `${a.pc} 丢失 ${a.lost}（${a.pre}→${a.post}）`).join('；') || '无'}`);
  console.log(`采用原读数：${report.usedReads.map(r => `${r.specimen}@${r.revision}=${r.value}`).join(' ') || '无'}`);
  console.log(`采用暂存：${report.usedCells.map(c => `${c.slot}:${c.kind}=${c.value}`).join(' ') || '无'}`);
  console.log(`不可证明：${report.unprovable.map(u => `${u.pc}(${u.reason})`).join(' ') || '无'}`);
  console.log(`仍可保证：${report.guaranteed.segments.map(s => `${s.fromPc}..${s.toPc}`).join('，') || '无'}`);
}

async function cmdReplay(o) {
  const plan = await loadJson(o.plan);
  const fragment = await loadJson(o.fragment);
  const { records } = await readInput(o.records ?? 'fixtures');
  const run = o.run ?? fragment.run;
  const signed = signedFromRecords(records, run, plan);
  const report = replayForward(plan, {
    run,
    fromPc: o.from,
    signed,
    cells: fragment.cells,
    readLog: fragment.readLog,
    newReadings: parseNewReadings(o.new ? [].concat(o.new) : []),
  });
  const p = await writeJson(o.out ?? 'out', `replay-${run}-from-${o.from}.json`, report);
  console.log(`前走报告已写入 ${p}`);
  console.log(`末态 ${JSON.stringify(report.finalState)} 核对 ${report.attestation.status}`);
  console.log(`采用原读数：${report.usedReads.map(r => `${r.specimen}@${r.revision}=${r.value}`).join(' ') || '无'}；新读值：${report.newReads.map(r => `${r.specimen}=${r.value}`).join(' ') || '无'}`);
}

const USAGE = `用法：
  node cli.mjs compile --records fixtures [--program 程序文件] (--target T | --cells N --reverse-steps M) [--out 目录]
  node cli.mjs run --plan 方案.json --records fixtures --run r1 [--out 目录]
  node cli.mjs reverse --plan 方案.json --fragment 保留片.json --records fixtures [--run r1] --before 步名 [--reverse-steps N] [--out 目录]
  node cli.mjs replay --plan 方案.json --fragment 保留片.json --records fixtures [--run r1] --from 锚点 [--new B=10[:修订]] [--out 目录]`;

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  const o = parseOpts(rest);
  switch (cmd) {
    case 'compile': return cmdCompile(o);
    case 'run': return cmdRun(o);
    case 'reverse': return cmdReverse(o);
    case 'replay': return cmdReplay(o);
    default:
      console.log(USAGE);
      if (cmd) throw new Error(`未知命令 ${cmd}`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(err => { console.error('失败：' + err.message); process.exit(1); });
}

// lang.mjs — 诊断表达式语言：词法、解析、求值与链式结构分析。
// 语句：外部已登记读数（read fixed）、赋值（异或/加法/有限区间剪裁/局部暂存复制）、
// 条件赋值（if … then …）、可观察事件（emit）、检查点锚点（checkpoint）。

const CMPS = ['>=', '<=', '==', '!=', '>', '<'];
const PUNCT = new Set(['(', ')', ',', ';', ':', '=']);
const CALLS = new Set(['xor', 'add', 'clip']);

export function tokenize(source) {
  const s = String(source);
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
    if (c === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++;
      tokens.push({ t: 'ident', v: s.slice(i, j) });
      i = j; continue;
    }
    if (/[0-9]/.test(c) || (c === '-' && /[0-9]/.test(s[i + 1] ?? ''))) {
      let j = i + 1;
      while (j < s.length && /[0-9]/.test(s[j])) j++;
      tokens.push({ t: 'num', v: Number(s.slice(i, j)) });
      i = j; continue;
    }
    const two = s.slice(i, i + 2);
    if (CMPS.includes(two)) { tokens.push({ t: 'cmp', v: two }); i += 2; continue; }
    if (PUNCT.has(c)) { tokens.push({ t: 'punct', v: c }); i++; continue; }
    throw new Error(`无法识别的字符 ${JSON.stringify(c)}（位置 ${i}）`);
  }
  return tokens;
}

class Cursor {
  constructor(tokens) { this.tokens = tokens; this.i = 0; }
  peek() { return this.tokens[this.i]; }
  next() { return this.tokens[this.i++]; }
  expect(t, v) {
    const tok = this.next();
    if (!tok || tok.t !== t || (v !== undefined && tok.v !== v)) {
      throw new Error(`期望 ${v ?? t}，实际 ${tok ? tok.v : '输入结束'}`);
    }
    return tok;
  }
  accept(t, v) {
    const tok = this.peek();
    if (tok && tok.t === t && (v === undefined || tok.v === v)) { this.i++; return tok; }
    return null;
  }
}

function parseExpr(cur) {
  const tok = cur.next();
  if (!tok) throw new Error('期望表达式，实际输入结束');
  if (tok.t === 'num') return { k: 'num', v: tok.v };
  if (tok.t === 'ident') {
    if (CALLS.has(tok.v) && cur.accept('punct', '(')) {
      const args = [parseExpr(cur)];
      while (cur.accept('punct', ',')) args.push(parseExpr(cur));
      cur.expect('punct', ')');
      const need = tok.v === 'clip' ? 3 : 2;
      if (args.length !== need) throw new Error(`${tok.v} 需要 ${need} 个参数，实际 ${args.length}`);
      if (tok.v === 'clip') {
        if (args[1].k !== 'num' || args[2].k !== 'num') throw new Error('clip 的剪裁边界必须是数字字面量');
        if (args[1].v > args[2].v) throw new Error('clip 的下界不能大于上界');
      }
      return { k: 'call', op: tok.v, args };
    }
    return { k: 'var', name: tok.v };
  }
  throw new Error(`期望表达式，实际 ${tok.v}`);
}

function parseArgs(cur) {
  const args = [];
  if (cur.peek() && cur.peek().v !== ')') {
    args.push(cur.expect('ident').v);
    while (cur.accept('punct', ',')) args.push(cur.expect('ident').v);
  }
  return args;
}

function parseStmt(cur, label) {
  const tok = cur.peek();
  if (!tok || tok.t !== 'ident') throw new Error(`期望语句，实际 ${tok ? tok.v : '输入结束'}`);
  if (tok.v === 'emit' || tok.v === 'checkpoint') {
    const kind = cur.next().v;
    const name = cur.expect('ident').v;
    cur.expect('punct', '(');
    const args = parseArgs(cur);
    cur.expect('punct', ')');
    cur.expect('punct', ';');
    return { kind, label, name, args };
  }
  if (tok.v === 'if') {
    cur.next();
    const left = parseExpr(cur);
    const op = cur.expect('cmp').v;
    const right = parseExpr(cur);
    cur.expect('ident', 'then');
    const target = cur.expect('ident').v;
    cur.expect('punct', '=');
    const expr = parseExpr(cur);
    cur.expect('punct', ';');
    return { kind: 'cond', label, cond: { left, op, right }, target, expr };
  }
  const target = cur.next().v;
  cur.expect('punct', '=');
  if (cur.accept('ident', 'read')) {
    cur.expect('ident', 'fixed');
    const specimen = cur.expect('ident').v;
    cur.expect('punct', ';');
    return { kind: 'read', label, target, specimen };
  }
  const expr = parseExpr(cur);
  cur.expect('punct', ';');
  return { kind: 'assign', label, target, expr };
}

function defaultPc(step) {
  if (step.kind === 'emit' || step.kind === 'checkpoint') return step.name;
  if (step.kind === 'read') return 'read';
  return step.expr.k === 'call' ? step.expr.op : 'copy';
}

function assignPcs(steps) {
  const seen = new Map();
  steps.forEach((s, i) => {
    s.i = i;
    const base = s.label ?? defaultPc(s);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    s.pc = n === 1 ? base : `${base}#${n}`;
    delete s.label;
  });
}

export function parseProgram(source) {
  const cur = new Cursor(tokenize(source));
  const steps = [];
  while (cur.peek()) {
    let label = null;
    if (cur.peek()?.t === 'ident' && cur.tokens[cur.i + 1]?.v === ':') {
      label = cur.next().v;
      cur.expect('punct', ':');
    }
    steps.push(parseStmt(cur, label));
  }
  if (!steps.length) throw new Error('程序为空');
  assignPcs(steps);
  return { steps };
}

// ---- 表达式结构 ----

export function countVar(node, name) {
  if (node.k === 'var') return node.name === name ? 1 : 0;
  if (node.k === 'num') return 0;
  return node.args.reduce((n, a) => n + countVar(a, name), 0);
}

export function exprVars(node, into = new Set()) {
  if (node.k === 'var') into.add(node.name);
  if (node.k === 'call') for (const a of node.args) exprVars(a, into);
  return into;
}

// 若 expr 中 target 恰好出现一次且沿单一调用链嵌套，返回自外向内的链节；
// 否则返回 null（覆盖写或不支持的自引用形式）。
export function extractChain(expr, target) {
  if (countVar(expr, target) !== 1) return null;
  const links = [];
  let node = expr;
  while (node.k === 'call') {
    const idx = node.args.findIndex(a => countVar(a, target) === 1);
    links.push({ op: node.op, others: node.args.filter((_, j) => j !== idx) });
    node = node.args[idx];
  }
  return links;
}

// ---- 求值 ----

export function applyOp(op, a) {
  if (op === 'xor') {
    if (a[0] < 0 || a[1] < 0) throw new Error('异或仅支持非负整数');
    return Number(BigInt(a[0]) ^ BigInt(a[1]));
  }
  if (op === 'add') {
    const r = a[0] + a[1];
    if (!Number.isSafeInteger(r)) throw new Error('加法结果超出安全整数范围');
    return r;
  }
  if (op === 'clip') return Math.min(Math.max(a[0], a[1]), a[2]);
  throw new Error('未知运算 ' + op);
}

export function evalExpr(node, state) {
  switch (node.k) {
    case 'num': return node.v;
    case 'var': {
      const v = state[node.name];
      if (typeof v !== 'number') throw new Error(`变量 ${node.name} 当前不可知`);
      return v;
    }
    case 'call': return applyOp(node.op, node.args.map(x => evalExpr(x, state)));
  }
  throw new Error('未知表达式');
}

export function evalCond(cond, state) {
  const a = evalExpr(cond.left, state);
  const b = evalExpr(cond.right, state);
  switch (cond.op) {
    case '>=': return a >= b;
    case '<=': return a <= b;
    case '>': return a > b;
    case '<': return a < b;
    case '==': return a === b;
    case '!=': return a !== b;
  }
  throw new Error('未知比较 ' + cond.op);
}

// 沿链求值并捕获剪裁丢失量（delta = 剪裁前 - 剪裁后）。
export function evalChain(expr, target, state) {
  const links = extractChain(expr, target);
  if (!links) throw new Error(`表达式不是关于 ${target} 的链式结构`);
  const base = state[target];
  if (typeof base !== 'number') throw new Error(`变量 ${target} 当前不可知`);
  let value = base;
  const losses = [];
  for (let k = links.length - 1; k >= 0; k--) {
    const { op, others } = links[k];
    if (op === 'clip') {
      const lo = evalExpr(others[0], state);
      const hi = evalExpr(others[1], state);
      const clipped = applyOp('clip', [value, lo, hi]);
      losses.unshift({ op: 'clip', lo, hi, delta: value - clipped });
      value = clipped;
    } else {
      value = applyOp(op, [value, evalExpr(others[0], state)]);
    }
  }
  return { value, losses };
}

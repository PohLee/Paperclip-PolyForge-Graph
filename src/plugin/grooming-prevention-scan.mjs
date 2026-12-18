import { groomingKernel } from './trusted-pack-adapters.mjs';

// Dependency-free reference scanner for lint prevention rules, so the host can re-run the
// installed rule on the approved samples instead of trusting a report that it fires. The rule
// text and sample contents come from the signed install and scan observations, never from the
// caller. This mirrors runtime/grooming-prevention.mjs, which Graph does not bundle. A rule
// whose scanner adapter is not registered here stays on the attested report.

const { requireThat, present, isObject, GroomingBlocked } = groomingKernel;

function blankSource(code, { strings }) {
  let out = '', i = 0;
  const n = code.length;
  const keep = ch => (ch === '\n' || ch === '\r' ? ch : ' ');
  while (i < n) {
    const c = code[i], d = code[i + 1];
    if (c === '/' && d === '/') { while (i < n && code[i] !== '\n') { out += ' '; i++; } continue; }
    if (c === '/' && d === '*') {
      out += '  '; i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) { out += keep(code[i]); i++; }
      if (i < n) { out += '  '; i += 2; }
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      out += c; i++;
      while (i < n && code[i] !== c && (c === '`' || code[i] !== '\n')) {
        if (code[i] === '\\' && i + 1 < n) { out += strings ? keep(code[i]) + keep(code[i + 1]) : code[i] + code[i + 1]; i += 2; continue; }
        out += strings ? keep(code[i]) : code[i]; i++;
      }
      if (i < n && code[i] === c) { out += c; i++; }
      continue;
    }
    out += c; i++;
  }
  return out;
}

const lineOf = (code, index) => code.slice(0, index).split('\n').length;
const escapeRe = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const extname = file => { const base = file.split('/').pop(); const dot = base.lastIndexOf('.'); return dot > 0 ? base.slice(dot) : ''; };

function importedBindings(code, moduleName) {
  const objects = new Set(), named = new Map();
  const clause = (text, onNamed) => {
    const braces = text.match(/\{([^}]*)\}/);
    const rest = text.replace(/\{[^}]*\}/, '');
    const star = rest.match(/\*\s*as\s+([A-Za-z_$][\w$]*)/);
    if (star) objects.add(star[1]);
    else for (const part of rest.split(',')) if (/^\s*[A-Za-z_$][\w$]*\s*$/.test(part)) objects.add(part.trim());
    for (const item of (braces?.[1] ?? '').split(',').map(x => x.trim()).filter(Boolean)) onNamed(item);
  };
  for (const m of code.matchAll(/\bimport\s+([^'";]+?)\s+from\s*(['"])([^'"]+)\2/g)) {
    if (m[3] !== moduleName) continue;
    clause(m[1], item => { const [imported, local = imported] = item.split(/\s+as\s+/); named.set(local.trim(), imported.trim()); });
  }
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*|\{[^}]*\})\s*=\s*require\s*\(\s*(['"])([^'"]+)\2\s*\)/g)) {
    if (m[3] !== moduleName) continue;
    if (m[1].startsWith('{')) clause(m[1], item => { const [imported, local = imported] = item.split(/\s*:\s*/); named.set(local.trim(), imported.trim()); });
    else objects.add(m[1]);
  }
  return { objects, named };
}

/**
 * Reports a call of `forbidCall.method` only in a file that imports `forbidCall.module`, after
 * blanking comments and string contents. It is not a parser: see the limits in
 * docs/grooming-closure.md.
 */
export const patternScanAdapter = Object.freeze({
  id: 'polyforge-pattern-scan',
  parseRule(text) {
    let rule;
    try { rule = JSON.parse(text); } catch { throw new GroomingBlocked('prevention_rule_invalid', 'The rule file is not valid JSON'); }
    requireThat(isObject(rule) && rule.kind === 'polyforge-pattern-rule' && rule.version === 1 && present(rule.ruleId) &&
      isObject(rule.forbidCall) && present(rule.forbidCall.module) && /^[A-Za-z_$][\w$]*$/.test(rule.forbidCall.method ?? ''),
    'A pattern rule needs kind polyforge-pattern-rule, a ruleId and forbidCall { module, method }');
    return { extensions: ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.tsx'], message: 'Do not call ' + rule.forbidCall.method, ...rule };
  },
  scan(ruleText, files) {
    const rule = this.parseRule(ruleText);
    const { module: moduleName, method } = rule.forbidCall;
    const diagnostics = [];
    for (const file of files) {
      if (!rule.extensions.includes(extname(file.path))) continue;
      const text = file.content.replace(/\r\n/g, '\n');
      const { objects, named } = importedBindings(blankSource(text, { strings: false }), moduleName);
      const code = blankSource(text, { strings: true });
      const hits = [];
      for (const object of objects)
        for (const m of code.matchAll(new RegExp('(?<![\\w$.])' + escapeRe(object) + '\\s*\\.\\s*' + escapeRe(method) + '\\s*\\(', 'g'))) hits.push(m.index);
      for (const [local, imported] of named)
        if (imported === method) for (const m of code.matchAll(new RegExp('(?<![\\w$.])' + escapeRe(local) + '\\s*\\(', 'g'))) hits.push(m.index);
      for (const index of hits.sort((a, b) => a - b))
        diagnostics.push({ ruleId: rule.ruleId, path: file.path, line: lineOf(code, index), message: rule.message });
    }
    return diagnostics;
  },
});

const adapters = new Map([[patternScanAdapter.id, patternScanAdapter]]);
/** Register a host-trusted adapter in code. Ledger events and proposals can never add one. */
export function registerScannerAdapter(adapter) {
  requireThat(isObject(adapter) && present(adapter.id) && typeof adapter.scan === 'function', 'A scanner adapter needs an id and scan()');
  requireThat(!adapters.has(adapter.id), 'Scanner adapter ' + adapter.id + ' is already registered');
  adapters.set(adapter.id, Object.freeze(adapter));
  return adapter;
}
export const scannerAdapter = id => adapters.get(id);

export const sameDiagnostic = (expected, found) => found.ruleId === expected.ruleId && (expected.line === undefined || found.line === expected.line) &&
  (expected.path === undefined || found.path === expected.path);

/**
 * Prove a rule on its own samples: each violating sample must produce every expected diagnostic
 * and nothing else, each correct sample none. Pure and read-only.
 */
export function validateRule({ adapter, ruleText, violating, correct }) {
  requireThat(adapter && typeof adapter.scan === 'function' && present(ruleText) && Array.isArray(violating) && violating.length && Array.isArray(correct) && correct.length,
    'Rule validation needs an adapter, the rule text and at least one violating and one correct sample');
  const violatingResults = violating.map(sample => {
    const diagnostics = adapter.scan(ruleText, [sample]);
    const expect = (sample.expect ?? []).map(x => ({ ...x, path: sample.path }));
    const missing = expect.filter(x => !diagnostics.some(d => sameDiagnostic(x, d)));
    const unexpected = diagnostics.filter(d => !expect.some(x => sameDiagnostic(x, d)));
    return { id: sample.id, path: sample.path, diagnostics, hit: expect.length > 0 && !missing.length, unexpected: unexpected.length };
  });
  const correctResults = correct.map(sample => {
    const diagnostics = adapter.scan(ruleText, [sample]);
    return { id: sample.id, path: sample.path, diagnostics, clean: diagnostics.length === 0 };
  });
  return { kind: 'prevention-validation', adapter: adapter.id, violating: violatingResults, correct: correctResults,
    passed: violatingResults.every(r => r.hit && r.unexpected === 0) && correctResults.every(r => r.clean) };
}

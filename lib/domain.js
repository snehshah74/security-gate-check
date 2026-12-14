'use strict';
// Stage 1 gate check: log source ingestion and parser validation.
// A customer sends its source inventory, a batch of sample events and its kickoff notes. This file does every check:
// credentials and scopes, parsing, the field mapping to a common schema, timestamps, volume and delay, detection coverage,
// response permissions and environment context. The model only reads the notes and proposes field mappings;
// nothing it says reaches the result without passing validate().

const C = require('./catalog'); const S = require('./sample');
const ORDER = ['missing credential', 'broken parser', 'timestamp or schema issue', 'incomplete or late data'];
const MAX = { sources: 60, lines: 3000, perSource: 300, notes: 80 };

const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n || 120);
const idOf = s => clean(s, 40).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
const pct = x => Math.round(x * 100);
const num = v => { const n = parseFloat(String(v == null ? '' : v).replace(/[,_\s]/g, '')); return isFinite(n) ? n : null; };
const fmt = n => n == null ? '' : Math.round(n).toLocaleString('en-US');

function splitCSV(text) {
  text = String(text || '').replace(/^﻿/, ''); const first = text.split(/\r?\n/)[0] || '';
  const cnt = c => first.split(c).length - 1; const d = [',', '\t', '|'].sort((a, b) => cnt(b) - cnt(a))[0];
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === undefined) { row.push(cur); if (row.some(x => x.trim())) rows.push(row); break; }
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === d) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some(x => x.trim())) rows.push(row); row = []; }
    else cur += c;
  }
  return rows;
}

// Reads a field by dot path ("a.b.0.c"); "x+y" joins two fields with a space.
function getPath(ev, path) {
  if (!path || !ev) return undefined;
  if (path.includes('+')) { const v = path.split('+').map(p => getPath(ev, p.trim())); return v.every(filled) ? v.join(' ') : undefined; }
  let cur = ev;
  for (const k of String(path).split('.')) { if (cur == null || typeof cur !== 'object') return undefined; cur = Array.isArray(cur) ? (/^\d+$/.test(k) ? cur[+k] : undefined) : cur[k]; }
  return cur;
}
const filled = v => v !== undefined && v !== null && typeof v !== 'object' && !(typeof v === 'string' && !v.trim());
// Every leaf path in an event, with one example value. Arrays are read at their first item.
function leaves(ev, pre, out, depth) {
  out = out || {}; pre = pre || ''; depth = depth || 0;
  if (depth > 5 || ev == null) return out;
  if (Array.isArray(ev)) { if (ev.length) leaves(ev[0], pre + '0.', out, depth + 1); return out; }
  for (const k of Object.keys(ev)) {
    if (!pre && (k[0] === '_' || k === 'raw')) continue;
    const v = ev[k], p = pre + k;
    if (v && typeof v === 'object') leaves(v, p + '.', out, depth + 1); else if (!(p in out)) out[p] = clean(v, 60);
  }
  return out;
}

// A time value to { ms, zone }. zone is false when the value has no time zone. null when it cannot be read.
function timeOf(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  if (/^\d{10}(\d{3})?(\.\d+)?$/.test(s)) { const n = parseFloat(s), ms = n > 1e12 ? n : n * 1000; return ms > 946684800000 && ms < 4102444800000 ? { ms, zone: true } : null; }
  let m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (m) { const z = m[3] ? (m[3].toUpperCase() === 'Z' ? 'Z' : m[3].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')) : 'Z'; const ms = Date.parse(m[1] + 'T' + m[2] + z); return isNaN(ms) ? null : { ms, zone: !!m[3] }; }
  return null;
}
const median = a => { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y), i = b.length >> 1; return b.length % 2 ? b[i] : (b[i - 1] + b[i]) / 2; };

function categoryOf(text, vendor) {
  const t = clean(text).toLowerCase();
  for (const [re, c] of C.CATEGORY_WORDS) if (re.test(t)) return c;
  return vendor ? vendor.category : 'other';
}
const hasScope = (granted, need) => granted.some(g => { g = g.toLowerCase(); const n = need.toLowerCase(); return g === n || g.endsWith('/' + n) || n.endsWith('/' + g); });
const noCredential = a => !a || /^(pending|tbd|todo|none yet|not (yet )?(provided|created)|missing|n\/a|-)$/i.test(a);

function parseKV(raw) {
  const o = {}; let n = 0; const re = /([A-Za-z_][\w.-]*)=("([^"]*)"|\S*)/g; let m;
  while ((m = re.exec(raw))) { o[m[1]] = m[3] !== undefined ? m[3] : m[2]; n++; }
  return n >= 3 ? o : null;
}

// Reads the three inputs. Empty inputs mean the built-in sample.
function prepare(body) {
  body = body || {};
  const same = (k, v) => String(body[k] || '').replace(/\r/g, '').trim() === v.trim();
  const isSample = !['inventory', 'samples', 'notes'].some(k => String(body[k] || '').trim()) || (same('inventory', S.INVENTORY) && same('samples', S.SAMPLES) && same('notes', S.NOTES));
  const inv = isSample ? S.INVENTORY : String(body.inventory || ''), smp = isSample ? S.SAMPLES : String(body.samples || ''), nts = isSample ? S.NOTES : String(body.notes || '');
  const rows = splitCSV(inv); if (rows.length < 2) return { error: 'Add a source inventory with a header row and at least one source.' };
  const head = rows[0].map(h => clean(h).toLowerCase().replace(/[^a-z0-9]+/g, '_'));
  const col = (...names) => head.findIndex(h => names.some(n => h === n || h.startsWith(n)));
  const ix = { id: col('source_id', 'source', 'id', 'name'), product: col('product', 'vendor', 'tool'), category: col('category', 'type', 'kind'), connection: col('connection', 'method', 'transport'),
    auth: col('auth', 'credential'), scopes: col('scopes', 'permissions', 'roles'), expected: col('expected'), observed: col('observed', 'received'), owner: col('owner', 'contact') };
  if (ix.product < 0 && ix.id < 0) return { error: 'The inventory needs a "product" or "source_id" column.' };
  const warnings = [], sources = [], seen = new Set();
  for (const r of rows.slice(1, MAX.sources + 1)) {
    const g = i => i >= 0 ? clean(r[i]) : '';
    const product = g(ix.product) || g(ix.id); let id = idOf(g(ix.id) || product); if (!id) continue;
    while (seen.has(id)) id += '_2'; seen.add(id);
    const vendor = C.VENDORS.find(v => v.match.test(product)) || null;
    const category = categoryOf(g(ix.category), vendor);
    sources.push({ id, product, category, kind: category === 'ticketing' ? 'response' : 'log', vendor, connection: g(ix.connection), auth: g(ix.auth),
      scopes: g(ix.scopes).split(/[;|]/).map(s => clean(s)).filter(Boolean), expected: num(g(ix.expected)), observed: num(g(ix.observed)), owner: g(ix.owner) || 'Customer contact', events: [], failed: [] });
  }
  if (rows.length - 1 > MAX.sources) warnings.push('Only the first ' + MAX.sources + ' sources were read.');
  if (!sources.length) return { error: 'No sources found in the inventory.' };
  const byId = new Map(sources.map(s => [s.id, s])); let received = 0;
  const lines = String(smp).split(/\r?\n/).filter(l => l.trim());
  if (lines.length > MAX.lines) warnings.push('Only the first ' + MAX.lines + ' sample lines were read.');
  let notJSON = 0, unknown = new Set();
  for (const l of lines.slice(0, MAX.lines)) {
    let o; try { o = JSON.parse(l); } catch (e) { notJSON++; continue; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) { notJSON++; continue; }
    const s = byId.get(idOf(o._source)); if (!s) { unknown.add(clean(o._source, 30) || '(none)'); continue; }
    if (s.events.length + s.failed.length >= MAX.perSource) continue;
    const r = timeOf(o._received); if (r) received = Math.max(received, r.ms);
    if (typeof o.raw === 'string') {
      const kv = parseKV(o.raw);
      if (kv) s.events.push(Object.assign({ _received: o._received }, kv)); else s.failed.push(clean(o.raw, 80));
    } else s.events.push(o);
  }
  if (notJSON) warnings.push(notJSON + ' sample line' + (notJSON > 1 ? 's were' : ' was') + ' not a JSON object and ' + (notJSON > 1 ? 'were' : 'was') + ' skipped.');
  if (unknown.size) warnings.push('Samples name sources that are not in the inventory: ' + Array.from(unknown).slice(0, 5).join(', ') + '.');
  const asOfIn = timeOf(body.checked_at);
  const asOf = asOfIn ? asOfIn.ms : isSample ? Date.parse(S.AS_OF) : received || Date.now();
  const noteLines = String(nts).split(/\r?\n/).map(l => clean(l, 300)).filter(Boolean).slice(0, MAX.notes).map((text, i) => ({ line: i + 1, text }));
  return { ctx: { sources, byId, lines: noteLines, asOf, isSample, warnings } };
}

// Picks, for each common field, whichever path covers more events: the catalog's or the agent's.
function fieldMap(src, proposed) {
  const cls = C.CLASSES[src.category]; if (!cls) return {};
  const out = {}, n = src.events.length || 1;
  const cover = (f, p) => p ? src.events.filter(e => { const v = getPath(e, p); return f === 'time' ? filled(v) && !!timeOf(v) : filled(v); }).length / n : 0;
  for (const f of cls.required.concat(cls.optional)) {
    const a = src.vendor && src.vendor.map ? src.vendor.map[f] : '', b = proposed && proposed[f];
    const ca = cover(f, a), cb = cover(f, b);
    if (b && cb > ca) out[f] = { path: b, coverage: cb, from: 'agent' }; else if (a) out[f] = { path: a, coverage: ca, from: 'catalog' };
  }
  return out;
}

// All checks for one source. Issues are listed in gate order; the first is what stops the gate.
function inspect(src, proposed, asOf) {
  const issues = [], add = (type, text, fix) => issues.push({ type, text, fix });
  const cls = C.CLASSES[src.category], n = src.events.length, tried = n + src.failed.length;
  const out = { id: src.id, product: src.product, category: src.category, kind: src.kind, known: !!src.vendor, owner: src.owner, events: n, unparsed: src.failed.length, mapping: {}, missing: [], time: null, volume: null, distinct: {} };
  const syslog = /syslog/i.test(src.connection + ' ' + src.auth);
  if (src.kind === 'response') { if (noCredential(src.auth)) add('missing credential', 'No credential yet.', 'Ask ' + src.owner + ' to create the integration user for ' + src.product + '.'); return finish(out, issues); }
  if (!cls) { add('timestamp or schema issue', 'Category "' + src.category + '" has no event class in the common schema.', 'Set the category to identity, vpn, edr, siem, cloud, email or firewall.'); return finish(out, issues); }
  // 1. Credential and read scopes.
  if (!syslog && noCredential(src.auth)) { add('missing credential', 'No credential yet (' + (src.auth || 'blank') + ').', 'Ask ' + src.owner + ' to create the ' + src.product + ' credential and share it through the agreed secure channel.'); return finish(out, issues); }
  if (!syslog && src.vendor) { const miss = src.vendor.read.filter(s => !hasScope(src.scopes, s)); out.missing_scopes = miss; if (miss.length) add('missing credential', 'Missing read scope' + (miss.length > 1 ? 's: ' : ': ') + miss.join(', ') + '.', 'Ask ' + src.owner + ' to grant ' + miss.join(' and ') + ' to the ' + (src.auth || 'credential').toLowerCase() + '.'); }
  if (!tried) { add('incomplete or late data', 'No sample events have arrived.', 'Confirm the connector is running and send a fresh sample from ' + src.product + '.'); return finish(out, issues); }
  // 2. Parsing.
  if (src.failed.length && src.failed.length / tried > 0.05) add('broken parser', src.failed.length + ' of ' + tried + ' sample lines did not parse, for example "' + src.failed[0] + '".', 'Check for lines cut short in transit (message size or framing on the syslog path), then re-test the parser.');
  // 3. Field mapping and timestamps.
  out.mapping = fieldMap(src, proposed);
  out.missing = cls.required.filter(f => !out.mapping[f] || out.mapping[f].coverage < 0.9);
  if (!src.vendor && !Object.values(out.mapping).some(m => m.from === 'agent')) add('timestamp or schema issue', 'No field mapping yet for this in-house or unknown source.', 'Map its fields to the common schema (' + cls.label + ': ' + cls.required.join(', ') + ').');
  else if (out.missing.length) add('timestamp or schema issue', 'Required fields not mapped in most events: ' + out.missing.join(', ') + '.', 'Map these fields or confirm ' + src.product + ' sends them.');
  const tm = out.mapping.time;
  if (tm && n) {
    const vals = src.events.map(e => timeOf(getPath(e, tm.path))), ok = vals.filter(Boolean), naive = ok.filter(v => !v.zone).length;
    const future = ok.filter(v => v.ms > asOf + 5 * 60000).length;
    const lags = src.events.map((e, i) => { const r = timeOf(e._received), t = vals[i]; return r && t && t.zone ? (r.ms - t.ms) / 60000 : null; }).filter(x => x != null);
    out.time = { read: ok.length, naive, unreadable: n - ok.length, future, median_delay_min: lags.length ? Math.round(median(lags)) : null, example: clean(getPath(src.events[0], tm.path), 40) };
    if (naive / n > 0.5) add('timestamp or schema issue', 'Times have no time zone (for example "' + out.time.example + '"), so they cannot be lined up with other sources.', 'Have the device send a time zone, or set the source\'s time zone in the connector.');
    if ((n - ok.length) / n > 0.1) add('timestamp or schema issue', (n - ok.length) + ' of ' + n + ' times could not be read.', 'Check the time format the parser expects.');
    if (future) add('timestamp or schema issue', future + ' event' + (future > 1 ? 's are' : ' is') + ' dated in the future.', 'Check the source clock and its time zone.');
    if (out.time.median_delay_min > 60) add('incomplete or late data', 'Events arrive a median ' + fmtMin(out.time.median_delay_min) + ' after they happen.', 'Confirm the polling interval, or agree this delay as known for ' + src.product + ' and note it in the gate sign-off.');
  }
  // 4. Volume.
  if (src.expected > 0 && src.observed != null) {
    out.volume = { expected: src.expected, observed: src.observed, ratio: src.observed / src.expected };
    if (out.volume.ratio < 0.5) add('incomplete or late data', 'Received ' + fmt(src.observed) + ' of the ' + fmt(src.expected) + ' events a day the customer expects (' + pct(out.volume.ratio) + '%).', 'Confirm every account, region and tenant is connected.');
  }
  for (const f of ['cloud_account', 'region']) if (out.mapping[f]) out.distinct[f] = Array.from(new Set(src.events.map(e => clean(getPath(e, out.mapping[f].path), 40)).filter(Boolean))).slice(0, 10);
  return finish(out, issues);
}
const fmtMin = m => m >= 90 ? (Math.round(m / 6) / 10) + ' hours' : m + ' minutes';
function finish(out, issues) {
  issues.sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type));
  out.issues = issues; out.status = issues.length ? 'blocked' : 'ready'; out.blocker = issues.length ? issues[0].type : null;
  return out;
}

// Checks a reading of the notes and the agent's mappings. Anything not backed by the inventory, the samples or a note line is rejected.
function validate(ctx, d) {
  d = d && typeof d === 'object' ? d : {};
  const rejected = [], rej = (what, why) => rejected.push({ what: clean(what, 120), why }), arr = x => Array.isArray(x) ? x.slice(0, 80) : [];
  const lineOf = v => { const n = parseInt(v, 10); return ctx.lines.some(l => l.line === n) ? n : null; };
  const src = v => ctx.byId.get(idOf(v)) || ctx.sources.find(s => s.product.toLowerCase() === clean(v).toLowerCase()) || null;
  const proposed = {}, mappings = [];
  for (const m of arr(d.mappings)) {
    if (!m || typeof m !== 'object') continue;
    const s = src(m.source), f = clean(m.field, 30), p = clean(m.path, 100);
    if (!s || s.kind !== 'log') { rej('mapping for ' + m.source, 'not a log source in the inventory'); continue; }
    const cls = C.CLASSES[s.category]; if (!cls || !cls.required.concat(cls.optional).includes(f)) { rej(s.id + '.' + f, 'not a field of the ' + (cls ? cls.label : s.category) + ' class'); continue; }
    if (!s.events.some(e => filled(getPath(e, p)))) { rej(s.id + '.' + f + ' = ' + p, 'that path is not in any ' + s.id + ' sample'); continue; }
    (proposed[s.id] = proposed[s.id] || {})[f] = p; mappings.push({ source: s.id, field: f, path: p });
  }
  const useCases = [];
  for (const u of arr(d.use_cases)) {
    if (!u || typeof u !== 'object') continue;
    const uc = C.USE_CASES.find(x => x.id === clean(u.use_case)), line = lineOf(u.line);
    if (!uc) { rej('use case ' + u.use_case, 'not in the use case catalog'); continue; }
    if (!line) { rej('use case ' + uc.id, 'cites no note line'); continue; }
    const ss = []; for (const x of arr(u.sources)) { const s = src(x); if (s && s.kind === 'log' && uc.categories.includes(s.category)) ss.push(s.id); else rej(uc.id + ' source ' + x, 'not an inventory source of a kind this use case needs'); }
    useCases.push({ id: uc.id, line, sources: Array.from(new Set(ss)) });
  }
  const response = [];
  for (const r of arr(d.response)) {
    if (!r || typeof r !== 'object') continue;
    const s = src(r.source), a = clean(r.action, 40), line = lineOf(r.line);
    if (!s || !s.vendor) { rej('response ' + a + ' on ' + r.source, 'not a known product in the inventory'); continue; }
    if (!(a in s.vendor.actions)) { rej('response ' + a + ' on ' + s.id, s.product + ' has no such action in the catalog'); continue; }
    if (!line) { rej('response ' + a, 'cites no note line'); continue; }
    if (!response.some(x => x.source === s.id && x.action === a)) response.push({ source: s.id, action: a, line });
  }
  const context = [];
  for (const c of arr(d.context)) {
    if (!c || typeof c !== 'object') continue;
    const type = clean(c.type, 20), value = clean(c.value, 80), line = lineOf(c.line);
    if (!C.CONTEXT_TYPES[type]) { rej('context ' + value, 'unknown type ' + type); continue; }
    if (!line || !value || !ctx.lines[line - 1].text.toLowerCase().includes(value.toLowerCase())) { rej('context ' + value, 'that value is not written in the cited note line'); continue; }
    if (!context.some(x => x.value.toLowerCase() === value.toLowerCase())) context.push({ type, value, line });
  }
  let gate = null;
  if (d.gate_date && typeof d.gate_date === 'object') {
    const t = Date.parse(clean(d.gate_date.date, 10) + 'T00:00:00Z'), line = lineOf(d.gate_date.line);
    if (isNaN(t) || !line) rej('gate date', 'not a date with a note line');
    else { const dt = new Date(t), mon = dt.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }), day = dt.getUTCDate(), txt = ctx.lines[line - 1].text.toLowerCase();
      const forms = [mon.toLowerCase() + ' ' + day, dt.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }).toLowerCase() + ' ' + day, (dt.getUTCMonth() + 1) + '/' + day, dt.toISOString().slice(0, 10)];
      if (forms.some(f => new RegExp('(^|\\D)' + f.replace(/[/.-]/g, '\\$&') + '(\\D|$)').test(txt))) gate = { ms: t, line }; else rej('gate date ' + d.gate_date.date, 'that date is not written in line ' + line); }
  }
  const assumptions = arr(d.assumptions).map(a => a && typeof a === 'object' ? { text: clean(a.text, 240), line: lineOf(a.line) } : null).filter(a => a && a.text);
  const questions = arr(d.questions).slice(0, 25).map(q => q && typeof q === 'object' ? { question: clean(q.question, 300), line: lineOf(q.line) } : { question: clean(q, 300), line: null }).filter(q => q.question);
  return { proposed, mappings, useCases, response, context, gate, assumptions, questions, summary: clean(d.summary, 400), rejected };
}

const addBusinessDays = (ms, k) => { let d = new Date(ms); d.setUTCHours(0, 0, 0, 0); while (k > 0) { d = new Date(d.getTime() + 864e5); if (d.getUTCDay() % 6) k--; } return d.getTime(); };
const day = ms => new Date(ms).toISOString().slice(0, 10);

// Builds the full gate report from a reading of the notes (the agent's, the stored sample reading, or the keyword rules).
function build(ctx, draft, source) {
  const v = validate(ctx, draft);
  const checks = ctx.sources.map(s => inspect(s, v.proposed[s.id], ctx.asOf)), byId = new Map(checks.map(c => [c.id, c]));
  const logs = checks.filter(c => c.kind === 'log'), ready = logs.filter(c => c.status === 'ready');
  // Detection coverage: a use case is covered when one of its sources is ready and maps every field it needs.
  const useCases = v.useCases.map(u => {
    const uc = C.USE_CASES.find(x => x.id === u.id);
    const cands = (u.sources.length ? u.sources : logs.filter(c => uc.categories.includes(c.category)).map(c => c.id)).map(id => byId.get(id));
    const good = cands.filter(c => c.status === 'ready' && uc.fields.every(f => c.mapping[f] && c.mapping[f].coverage >= 0.9));
    let why = '';
    if (good.length) why = 'Covered by ' + good.map(c => c.product).join(' and ') + '.';
    else if (!cands.length) why = 'No ' + uc.categories.join(' or ') + ' source is in the inventory.';
    else why = cands.map(c => c.status !== 'ready' ? c.product + ': blocked by ' + c.blocker : c.product + ': does not map ' + uc.fields.filter(f => !(c.mapping[f] && c.mapping[f].coverage >= 0.9)).join(', ')).join('; ') + '.';
    return { id: u.id, label: uc.label, line: u.line, sources: cands.map(c => c.id), status: good.length ? 'covered' : 'gap', why };
  });
  const response = v.response.map(r => { const s = ctx.byId.get(r.source), need = s.vendor.actions[r.action], ok = hasScope(s.scopes, need) && !noCredential(s.auth);
    return { source: r.source, product: s.product, action: r.action, label: C.ACTION_LABEL[r.action] || r.action, line: r.line, status: ok ? 'ready' : 'needs scope', needs: ok ? '' : need, owner: s.owner }; });
  const allValues = ctx.sources.map(s => s.events.map(e => JSON.stringify(e)).join('\n').toLowerCase());
  const context = v.context.map(c => { const where = ctx.sources.filter((s, i) => allValues[i].includes(c.value.toLowerCase())).map(s => s.id); return Object.assign({ label: C.CONTEXT_TYPES[c.type], seen: where.length > 0, where }, c); });
  // RAID log. Owners come from the inventory; due dates are proposals, two business days from the check.
  const due = day(addBusinessDays(ctx.asOf, 2)), raid = [];
  for (const c of checks) for (const i of c.issues) raid.push({ type: 'Issue', item: c.product + ': ' + i.text, action: i.fix, owner: c.owner, due, stops_gate: i === c.issues[0], category: i.type });
  for (const u of useCases.filter(u => u.status === 'gap')) raid.push({ type: 'Risk', item: u.label + ' (note line ' + u.line + ') is not covered. ' + u.why, action: 'Clears when the sources above are ready.', owner: 'Delivery lead', due: v.gate ? day(v.gate.ms) : due });
  for (const r of response.filter(r => r.status !== 'ready')) raid.push({ type: 'Dependency', item: 'To ' + r.label + ' in ' + r.product + ' (note line ' + r.line + '), the integration needs ' + r.needs + '.', action: 'Ask ' + r.owner + ' to grant ' + r.needs + ' before Stage 2.', owner: r.owner, due });
  for (const a of v.assumptions) raid.push({ type: 'Assumption', item: a.text + (a.line ? ' (note line ' + a.line + ')' : ''), action: 'Confirm with the customer.', owner: 'Delivery lead', due });
  // Questions: the agent's, then the ones the checks raise.
  const questions = v.questions.map(q => Object.assign({ from: 'agent' }, q));
  for (const c of context.filter(c => !c.seen)) questions.push({ question: c.label + ' "' + c.value + '" does not appear in any sample event. Is the name exactly as written, and is the source that would log it connected?', line: c.line, from: 'check' });
  for (const r of response.filter(r => r.status !== 'ready')) questions.push({ question: 'To ' + r.label + ' in ' + r.product + ', we need ' + r.needs + ' granted to the integration. Can ' + r.owner + ' add it?', line: r.line, from: 'check' });
  const used = new Set([].concat(v.useCases.map(u => u.line), v.response.map(r => r.line), v.context.map(c => c.line), v.questions.map(q => q.line), v.assumptions.map(a => a.line), v.gate ? [v.gate.line] : []).filter(Boolean));
  const unused = ctx.lines.filter(l => !used.has(l.line));
  for (const l of unused) questions.push({ question: 'Note line ' + l.line + ' did not become a check: "' + l.text + '". What should we do with it?', line: l.line, from: 'unused' });
  const mapping_rows = [];
  for (const c of logs) for (const [f, m] of Object.entries(c.mapping)) mapping_rows.push({ source: c.id, field: f, path: m.path, coverage: Math.round(m.coverage * 100) / 100, from: m.from, required: (C.CLASSES[c.category] || { required: [] }).required.includes(f) });
  const byType = {}; logs.filter(c => c.blocker).forEach(c => { byType[c.blocker] = (byType[c.blocker] || 0) + 1; });
  const gaps = useCases.filter(u => u.status === 'gap').length;
  const gate = { call: ready.length === logs.length && logs.length ? 'GO' : 'NO-GO', ready: ready.length, total: logs.length, blockers: logs.length - ready.length, by_type: byType,
    date: v.gate ? day(v.gate.ms) : null, days_left: v.gate ? Math.round((v.gate.ms - ctx.asOf) / 864e5) : null, checked: new Date(ctx.asOf).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' };
  const summary = (gate.call === 'GO' ? 'Go for Stage 1: all ' + gate.total + ' log sources are connected, normalized and on time.' : 'No-go for Stage 1: ' + gate.ready + ' of ' + gate.total + ' log sources are ready. ')
    + (gate.blockers ? ORDER.filter(t => byType[t]).map(t => byType[t] + ' ' + t).join(', ') + '.' : '') + (gaps ? ' ' + gaps + ' requested detection' + (gaps > 1 ? 's are' : ' is') + ' not covered yet.' : '');
  return { source, gate, summary: summary.replace(/\s+/g, ' ').trim(), agent_summary: v.summary, sources: checks, use_cases: useCases, response, context, raid, questions, mapping_rows, mappings: v.mappings, rejected: v.rejected, warnings: ctx.warnings,
    counts: { sources: ctx.sources.length, log_sources: logs.length, ready: ready.length, blockers: gate.blockers, gaps, response_needs: response.filter(r => r.status !== 'ready').length, questions: questions.length, note_lines: ctx.lines.length, unused_lines: unused.length } };
}

// Without a model: the sample gets its stored reading; other input gets keyword matching and catalog mappings only.
function keywordReading(ctx) {
  const use_cases = [];
  for (const l of ctx.lines) for (const u of C.USE_CASES) if (u.words.test(l.text)) use_cases.push({ use_case: u.id, line: l.line });
  return { use_cases };
}
function base(ctx) {
  const r = ctx.isSample ? build(ctx, S.READING, 'sample') : build(ctx, keywordReading(ctx), 'rules');
  r.note = ctx.isSample ? 'A stored reading of the sample notes, so the page works without a model key.' : 'No model ran, so the notes were matched by keywords only and in-house sources have no field mapping.';
  return r;
}

// One checklist CSV for the customer and the delivery team.
function toCSV(r) {
  const q = v => { v = String(v == null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const rows = [['source', 'product', 'status', 'stops the gate', 'issue', 'fix', 'owner']];
  for (const c of r.sources) { if (!c.issues.length) rows.push([c.id, c.product, c.status, '', '', '', c.owner]); c.issues.forEach((i, k) => rows.push([c.id, c.product, c.status, k === 0 ? 'yes' : '', i.text, i.fix, c.owner])); }
  return rows.map(x => x.map(q).join(',')).join('\n') + '\n';
}
function mappingCSV(r) { return 'source,common_field,source_path,coverage,from,required\n' + r.mapping_rows.map(m => [m.source, m.field, m.path, m.coverage, m.from, m.required ? 'yes' : ''].join(',')).join('\n') + '\n'; }

module.exports = { ORDER, MAX, prepare, inspect, validate, build, base, keywordReading, fieldMap, getPath, leaves, timeOf, parseKV, splitCSV, toCSV, mappingCSV, hasScope };

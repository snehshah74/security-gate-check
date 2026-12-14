'use strict';
// The agent reads the customer's kickoff notes and its sources, then drafts what the gate check needs from a person:
// which detections the customer asked for, which response actions, which environment context, and a field mapping for
// any in-house source the catalog does not know. It runs check_plan (code runs every gate check), fixes what was
// rejected, then submits. The server rebuilds the report from the submission through validate(), so an invented source,
// field path, use case or note line never reaches the gate call, the checklist or the RAID log.
const { makeClient } = require('./llm'); const D = require('./domain'); const C = require('./catalog');

const MAPPING = { type: 'object', properties: { source: { type: 'string' }, field: { type: 'string', description: 'A common schema field of the source\'s class' }, path: { type: 'string', description: 'Dot path in the sample events, from inspect_source' } }, required: ['source', 'field', 'path'] };
const USE = { type: 'object', properties: { use_case: { type: 'string', enum: C.USE_CASES.map(u => u.id) }, sources: { type: 'array', items: { type: 'string' }, description: 'Source ids the note names; leave empty if it names none' }, line: { type: 'integer' } }, required: ['use_case', 'line'] };
const RESP = { type: 'object', properties: { source: { type: 'string' }, action: { type: 'string', description: 'An action listed for that source by get_sources' }, line: { type: 'integer' } }, required: ['source', 'action', 'line'] };
const CTXT = { type: 'object', properties: { type: { type: 'string', enum: Object.keys(C.CONTEXT_TYPES) }, value: { type: 'string', description: 'Copied exactly from the note line' }, line: { type: 'integer' } }, required: ['type', 'value', 'line'] };
const PLAN = { mappings: { type: 'array', items: MAPPING }, use_cases: { type: 'array', items: USE }, response: { type: 'array', items: RESP }, context: { type: 'array', items: CTXT },
  gate_date: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD' }, line: { type: 'integer' } } } };

const TOOLS = [
  { name: 'get_sources', description: 'The customer\'s source inventory: id, product, category, connection, whether the catalog knows the product, its common schema class and required fields, and the response actions it supports.', input_schema: { type: 'object', properties: {} } },
  { name: 'get_notes', description: 'The kickoff notes, one numbered line each. Every item you submit must cite one of these line numbers.', input_schema: { type: 'object', properties: {} } },
  { name: 'inspect_source', description: 'Code-run checks for one source: parse results, every field path seen in its samples with an example value, the current mapping and its coverage, timestamps, delay and volume, and the issues found.', input_schema: { type: 'object', properties: { source: { type: 'string' } }, required: ['source'] } },
  { name: 'check_plan', description: 'Runs the whole gate check with your draft. Returns the gate call, each source\'s status and blocker, detection coverage, response permissions, context entries not seen in the samples, what was rejected and why, and note lines nothing uses yet.', input_schema: { type: 'object', properties: PLAN } },
  { name: 'submit_plan', description: 'Submit once, at the end. Same fields as check_plan plus "questions" for the customer, "assumptions" you made, and a one-sentence "summary".', input_schema: { type: 'object', properties: Object.assign({}, PLAN, {
    questions: { type: 'array', items: { type: 'object', properties: { question: { type: 'string' }, line: { type: 'integer' } }, required: ['question'] } },
    assumptions: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, line: { type: 'integer' } }, required: ['text'] } },
    summary: { type: 'string' } }) } },
];

const SYSTEM = `You help a forward-deployed engineer run the Stage 1 gate for a new security operations customer: log source ingestion and parser validation. You get the customer's source inventory, sample events from each source, and the kickoff notes.

Your job:
- mappings: for any source the catalog does not know (known=false), map its sample fields to the common schema fields of its class. Use inspect_source to see the paths. Only map a path when the example values clearly fit the field.
- use_cases: each detection the notes ask for, from the use case list, with the source ids the note names.
- response: each automated response the notes ask for, using an action the source supports.
- context: VIP users, service accounts and critical assets, with the value copied exactly as the note writes it (prefer an email address or host name when the note gives one).
- gate_date: the Stage 1 gate date if a note gives one.
- questions: anything ambiguous, missing or out of scope, written for the customer in one plain sentence. Also ask about anything inspect_source shows that the notes contradict, such as fewer cloud accounts or regions than the notes list.

Rules:
- Use source ids exactly as get_sources gives them. Never add a source, field path, action or note line that the tools did not show you.
- The code decides the gate: credentials, parsing, timestamps, volume, delay and coverage. Never state or change those results yourself.
- If a note could mean two things, take the more cautious reading and ask about it.
- Call check_plan before you submit, fix anything it rejected, and look at the unused note lines. Finish by calling submit_plan once.
- Plain language, no exclamation marks.`;

function sourceView(ctx, s) {
  const cls = C.CLASSES[s.category];
  return { id: s.id, product: s.product, category: s.category, kind: s.kind, connection: s.connection, known: !!s.vendor, class: cls ? cls.label : null, required: cls ? cls.required : [], optional: cls ? cls.optional : [], actions: s.vendor ? Object.keys(s.vendor.actions) : [], sample_events: s.events.length };
}
function runTool(name, input, ctx) {
  input = input || {};
  if (name === 'get_sources') return { sources: ctx.sources.map(s => sourceView(ctx, s)), use_cases: C.USE_CASES.map(u => ({ id: u.id, label: u.label, needs: u.categories.join(' or ') })), context_types: Object.keys(C.CONTEXT_TYPES) };
  if (name === 'get_notes') return { lines: ctx.lines };
  if (name === 'inspect_source') {
    const s = ctx.byId.get(String(input.source || '').toLowerCase().trim()); if (!s) return { error: 'No source with that id. Use an id from get_sources.' };
    const r = D.inspect(s, null, ctx.asOf); const paths = {}; s.events.slice(0, 50).forEach(e => Object.assign(paths, Object.assign(D.leaves(e), paths)));
    return { source: s.id, known: !!s.vendor, events: r.events, unparsed: r.unparsed, field_paths: Object.fromEntries(Object.entries(paths).slice(0, 60)), mapping: r.mapping, missing_required: r.missing, time: r.time, volume: r.volume, distinct: r.distinct, issues: r.issues.map(i => i.type + ': ' + i.text) };
  }
  if (name === 'check_plan') {
    const o = D.build(ctx, input, 'check');
    return { gate: o.gate, sources: o.sources.map(c => ({ id: c.id, status: c.status, blocker: c.blocker, issues: c.issues.map(i => i.text) })), use_cases: o.use_cases.map(u => ({ id: u.id, line: u.line, status: u.status, why: u.why })),
      response: o.response.map(r => ({ source: r.source, action: r.action, status: r.status, needs: r.needs })), context_not_seen: o.context.filter(c => !c.seen).map(c => c.value), rejected: o.rejected,
      unused_note_lines: o.questions.filter(q => q.from === 'unused').map(q => q.line) };
  }
  return { error: 'Unknown tool.' };
}
const describe = (n, i, o) => o && o.error ? n + ': ' + o.error
  : n === 'get_sources' ? 'Read the inventory: ' + o.sources.length + ' sources, ' + o.sources.filter(s => !s.known).length + ' not in the catalog'
  : n === 'get_notes' ? 'Read ' + o.lines.length + ' note lines'
  : n === 'inspect_source' ? 'Inspected ' + o.source + ': ' + o.events + ' events, ' + Object.keys(o.field_paths).length + ' field paths, ' + o.issues.length + ' issues'
  : n === 'check_plan' ? 'Checked a plan: ' + o.gate.ready + ' of ' + o.gate.total + ' ready, ' + o.use_cases.filter(u => u.status === 'gap').length + ' detection gaps, ' + o.rejected.length + ' rejected, ' + o.unused_note_lines.length + ' lines unused' : n;

async function runAgent(o) {
  const ctx = o.ctx, client = o.client || makeClient(o.llm, { fetchImpl: o.fetchImpl, sleep: o.sleep }), maxTurns = o.maxTurns || 12;
  client.start(SYSTEM, TOOLS, 'New customer: ' + ctx.sources.length + ' sources, ' + ctx.sources.reduce((a, s) => a + s.events.length, 0) + ' sample events, ' + ctx.lines.length + ' note lines.\n\nRead the sources and notes, inspect what you need, check your plan, then submit it.');
  const trace = [], usage = { input: 0, output: 0 }; let sub = null;
  for (let t = 0; t < maxTurns && !sub; t++) {
    if (t === maxTurns - 2) client.nudge('You are almost out of turns. Call submit_plan now with your best plan.');
    const x = await client.step(); usage.input += x.usage.input; usage.output += x.usage.output;
    if (!x.calls.length) { client.nudge('Call a tool. When you are done, call submit_plan.'); continue; }
    const results = [];
    for (const c of x.calls) {
      if (c.name === 'submit_plan') { sub = c.input || {}; trace.push({ tool: 'submit_plan', note: 'Plan submitted' }); results.push({ id: c.id, content: 'Received.' }); continue; }
      const out = runTool(c.name, c.input || {}, ctx); trace.push({ tool: c.name, note: describe(c.name, c.input || {}, out) }); results.push({ id: c.id, content: JSON.stringify(out).slice(0, 14000) });
    }
    client.addResults(results);
  }
  if (!sub) { const b = D.base(ctx); b.note = 'The agent did not finish, so this is the result without it.'; return { result: b, trace, usage }; }
  return { result: D.build(ctx, sub, 'agent'), trace, usage, model: client.label };
}

module.exports = { TOOLS, SYSTEM, runTool, runAgent };

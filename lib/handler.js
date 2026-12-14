'use strict';
// Shared request logic for the Cloudflare Worker and the local Node server.
const D = require('./domain'); const A = require('./agent'); const { resolveLLM } = require('./llm');
const hits = new Map(); const MAX_BODY = 600000;
async function handle(req, env, deps) {
  env = env || {}; deps = deps || {};
  const llm = resolveLLM(env), codeOn = !!env.ACCESS_CODE;
  if (req.method === 'OPTIONS') return { status: 204, body: null };
  if (req.method === 'GET') return { status: 200, body: { enabled: llm.enabled, provider: llm.provider || null, model: llm.enabled ? llm.model : null, needsCode: codeOn } };
  if (req.method !== 'POST') return { status: 405, body: { error: 'Use POST.' } };
  let body = req.body; if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } } body = body || {};
  if (JSON.stringify(body).length > MAX_BODY) return { status: 413, body: { error: 'The inventory, samples and notes are too large together (limit about 600 KB).' } };
  const p = D.prepare(body); if (p.error) return { status: 400, body: { error: p.error } };
  const ctx = p.ctx;
  if (!llm.enabled) { const r = D.base(ctx); return { status: 200, body: { result: r, trace: [], mode: r.source, note: r.note } }; }
  if (codeOn && body.code !== env.ACCESS_CODE) return { status: 401, body: { error: 'Enter the access code to run the agent.' } };
  const ip = String((req.headers || {})['cf-connecting-ip'] || (req.headers || {})['x-forwarded-for'] || 'x').split(',')[0].trim(); const now = Date.now();
  const h = (hits.get(ip) || []).filter(t => now - t < 3600e3); if (h.length >= (+env.RUNS_PER_HOUR || 12)) return { status: 429, body: { error: 'Too many agent runs from this address. Try again in an hour.' } }; h.push(now); hits.set(ip, h);
  try { const out = await A.runAgent({ ctx, llm, fetchImpl: deps.fetchImpl, sleep: deps.sleep }); return { status: 200, body: { result: out.result, trace: out.trace, usage: out.usage, mode: out.result.source, model: out.model || null, note: out.result.note || '' } }; }
  catch (e) { const r = D.base(ctx); return { status: 200, body: { error: String(e.message || e).slice(0, 300), result: r, mode: r.source, trace: [], note: r.note } }; }
}
module.exports = { handle };

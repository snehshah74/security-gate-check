'use strict';
// One small interface over the model providers the agent can use:
//   groq and gemini (both have free tiers, OpenAI-compatible), openai-compatible (OpenAI, Ollama, vLLM, xAI), anthropic.
// client.step() sends the conversation and returns { calls: [{id,name,input}], text, usage }.
// client.addResults([{id,content}]) feeds tool results back.

const DEFAULTS = {
  groq: { base: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' },
  gemini: { base: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-flash-latest' },
  openai: { base: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  anthropic: { base: 'https://api.anthropic.com', model: 'claude-sonnet-5-5' },
};
const wait = ms => new Promise(r => setTimeout(r, ms));

// Reads settings from an env object (process.env in Node, `env` in a Cloudflare Worker).
function resolveLLM(env) {
  env = env || {};
  let provider = (env.LLM_PROVIDER || '').toLowerCase();
  if (provider === 'openai-compatible' || provider === 'ollama') provider = 'openai';
  if (provider === 'google') provider = 'gemini';
  if (!provider) provider = env.GEMINI_API_KEY ? 'gemini' : env.GROQ_API_KEY ? 'groq' : env.ANTHROPIC_API_KEY ? 'anthropic' : env.LLM_BASE_URL ? 'openai' : '';
  if (!provider || !DEFAULTS[provider]) return { enabled: false, provider: '' };
  const d = DEFAULTS[provider];
  const key = env.LLM_API_KEY || (provider === 'groq' ? env.GROQ_API_KEY : provider === 'gemini' ? env.GEMINI_API_KEY : provider === 'anthropic' ? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY) || '';
  const base = (env.LLM_BASE_URL || d.base).replace(/\/$/, '');
  const model = env.LLM_MODEL || env.AGENT_MODEL || d.model;
  // A key is required for hosted providers. A self-hosted endpoint (custom base URL) may not need one.
  const enabled = !!key || (provider === 'openai' && !!env.LLM_BASE_URL);
  return { enabled, provider, key, base, model, label: provider + ' / ' + model };
}

async function post(fetchFn, url, headers, body, sleep) {
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetchFn(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if (res.ok) return res.json();
    const text = await res.text().catch(() => '');
    last = { status: res.status, text };
    if (res.status === 429 || res.status >= 500) {
      const ra = parseFloat(res.headers && res.headers.get ? res.headers.get('retry-after') : '');
      await sleep(Math.min(isNaN(ra) ? 1500 * (attempt + 1) : ra * 1000, 20000));
      continue;
    }
    break;
  }
  const e = new Error('The model call failed (' + last.status + '). ' + String(last.text).slice(0, 200)); e.status = last.status; e.body = last.text; throw e;
}

function openaiClient(cfg, o) {
  const fetchFn = o.fetchImpl || fetch, sleep = o.sleep || wait;
  const msgs = []; let tools = []; let tryReasoning = (cfg.provider === 'groq' && /gpt-oss/.test(cfg.model)) || cfg.provider === 'gemini';
  return {
    label: cfg.label,
    start(system, toolDefs, first) { msgs.length = 0; msgs.push({ role: 'system', content: system }, { role: 'user', content: first }); tools = toolDefs.map(t => { const f = { name: t.name, description: t.description }; if (cfg.provider !== 'gemini' || Object.keys(t.input_schema.properties || {}).length) f.parameters = t.input_schema; return { type: 'function', function: f }; }); },
    nudge(text) { msgs.push({ role: 'user', content: text }); },
    async step() {
      const body = { model: cfg.model, messages: msgs, tools, tool_choice: 'auto', max_tokens: o.maxTokens || 6000, temperature: 0.2 };
      if (tryReasoning) body.reasoning_effort = 'low';
      const headers = { 'content-type': 'application/json' }; if (cfg.key) headers.authorization = 'Bearer ' + cfg.key;
      let j;
      try { j = await post(fetchFn, cfg.base + '/chat/completions', headers, body, sleep); }
      catch (e) {
        const badGen = e.status === 400 && /failed_generation|Parsing failed|tool_use_failed/i.test(String(e.body || ''));
        if (badGen) {
          // The model produced a malformed tool call. Retry with a fresh sample, then with a plain reminder.
          let err = e;
          for (let k = 0; k < 2 && !j; k++) {
            const b2 = Object.assign({}, body, { temperature: k ? 0.5 : 0.3, messages: k ? msgs.concat([{ role: 'user', content: 'Your last tool call was malformed. Call one tool at a time with valid JSON arguments.' }]) : msgs });
            try { j = await post(fetchFn, cfg.base + '/chat/completions', headers, b2, sleep); } catch (e2) { err = e2; }
          }
          if (!j) throw err;
        } else if (tryReasoning && e.status === 400) { tryReasoning = false; delete body.reasoning_effort; j = await post(fetchFn, cfg.base + '/chat/completions', headers, body, sleep); }
        else throw e;
      }
      const m = (j.choices && j.choices[0] && j.choices[0].message) || {};
      msgs.push({ role: 'assistant', content: m.content || null, tool_calls: m.tool_calls });
      const calls = (m.tool_calls || []).map((c, i) => { let input = {}; try { input = JSON.parse(c.function.arguments || '{}'); } catch (e) { input = {}; } return { id: c.id || ('call_' + msgs.length + '_' + i), name: c.function.name, input }; });
      (m.tool_calls || []).forEach((c, i) => { if (!c.id) c.id = calls[i].id; });
      if (!calls.length) delete msgs[msgs.length - 1].tool_calls;
      return { calls, text: m.content || '', usage: { input: (j.usage && j.usage.prompt_tokens) || 0, output: (j.usage && j.usage.completion_tokens) || 0 } };
    },
    addResults(rs) { rs.forEach(r => msgs.push({ role: 'tool', tool_call_id: r.id, content: r.content })); },
  };
}

function anthropicClient(cfg, o) {
  const fetchFn = o.fetchImpl || fetch, sleep = o.sleep || wait;
  const msgs = []; let tools = [], system = '';
  return {
    label: cfg.label,
    start(sys, toolDefs, first) { msgs.length = 0; system = sys; tools = toolDefs; msgs.push({ role: 'user', content: first }); },
    nudge(text) { msgs.push({ role: 'user', content: text }); },
    async step() {
      const j = await post(fetchFn, cfg.base + '/v1/messages', { 'content-type': 'application/json', 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' }, { model: cfg.model, max_tokens: o.maxTokens || 3000, system, tools, messages: msgs }, sleep);
      const content = j.content || []; msgs.push({ role: 'assistant', content });
      return { calls: content.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, name: b.name, input: b.input || {} })), text: content.filter(b => b.type === 'text').map(b => b.text).join('\n'), usage: { input: (j.usage && j.usage.input_tokens) || 0, output: (j.usage && j.usage.output_tokens) || 0 } };
    },
    addResults(rs) { msgs.push({ role: 'user', content: rs.map(r => ({ type: 'tool_result', tool_use_id: r.id, content: r.content })) }); },
  };
}

function makeClient(cfg, o) { return cfg.provider === 'anthropic' ? anthropicClient(cfg, o || {}) : openaiClient(cfg, o || {}); }
module.exports = { resolveLLM, makeClient, DEFAULTS };

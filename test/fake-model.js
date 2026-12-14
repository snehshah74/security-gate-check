'use strict';
// Scripted stand-in for an OpenAI-compatible chat API, for tests. Not a real model.
// It reads the sources and notes, inspects the VPN, checks a plan with an invented source, an invented field path and a
// VIP that is not in the notes, then submits that plan. The server must drop all three.
const S = require('../lib/sample');
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const plan = Object.assign({}, S.READING, {
  mappings: S.READING.mappings.concat([{ source: 'vpn', field: 'auth_factor', path: 'mfa_method' }, { source: 'paloalto', field: 'src_ip', path: 'src' }]),
  context: S.READING.context.concat([{ type: 'vip', value: 'ceo@other.example', line: 7 }]),
  use_cases: S.READING.use_cases.concat([{ use_case: 'dlp_alerts', line: 13 }]),
});
const steps = [[call('a1', 'get_sources', {}), call('a2', 'get_notes', {})], [call('a3', 'inspect_source', { source: 'vpn' })], [call('a4', 'check_plan', plan)], [call('a5', 'submit_plan', plan)]];
function fetchImpl() {
  return async (url, o) => {
    const m = JSON.parse(o.body), nt = m.messages.filter(x => x.role === 'assistant').length;
    return { ok: true, json: async () => ({ choices: [{ message: { role: 'assistant', content: null, tool_calls: steps[Math.min(nt, steps.length - 1)] } }], usage: { prompt_tokens: 50, completion_tokens: 20 } }) };
  };
}
module.exports = { fetchImpl, plan };

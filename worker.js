// Cloudflare Worker entry. Serves the page from the assets binding and runs the agent API.
// Secrets: wrangler secret put GEMINI_API_KEY (or GROQ_API_KEY), then optionally ACCESS_CODE.
import handlerLib from './lib/handler.js'; import corsLib from './lib/cors.js';
const { handle } = handlerLib, { corsHeaders } = corsLib;
const json = (o, env) => new Response(o.body === null ? null : JSON.stringify(o.body), { status: o.status, headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, corsHeaders(env)) });
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/agent') {
      let body = {}; if (request.method === 'POST') { try { body = await request.json(); } catch (e) { body = {}; } }
      const headers = {}; request.headers.forEach((v, k) => (headers[k] = v));
      return json(await handle({ method: request.method, body, headers, route: 'agent' }, env), env);
    }
    return env.ASSETS.fetch(request);
  },
};

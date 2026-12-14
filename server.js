'use strict';
// Local server for development: serves the page and the agent API on http://localhost:3000.
const http = require('http'), fs = require('fs'), path = require('path');
const { handle } = require('./lib/handler'); const { corsHeaders } = require('./lib/cors');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.csv': 'text/csv', '.ndjson': 'application/x-ndjson', '.txt': 'text/plain' };
const send = (res, o) => { res.statusCode = o.status; Object.entries(corsHeaders(process.env)).forEach(([k, v]) => res.setHeader(k, v)); res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(o.body === null ? '' : JSON.stringify(o.body)); };
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/api/agent') {
    let b = ''; req.on('data', c => { b += c; if (b.length > 2.2e6) req.destroy(); });
    req.on('end', async () => { let body; try { body = b ? JSON.parse(b) : {}; } catch (e) { body = {}; } send(res, await handle({ method: req.method, body, headers: req.headers }, process.env)); });
    return;
  }
  const root = path.join(__dirname, 'docs'); const f = path.join(root, url === '/' ? 'index.html' : url);
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.statusCode = 404; return res.end('Not found'); }
  res.setHeader('content-type', MIME[path.extname(f)] || 'application/octet-stream'); fs.createReadStream(f).pipe(res);
});
if (require.main === module) server.listen(process.env.PORT || 3000, () => console.log('Stage 1 gate check on http://localhost:' + (process.env.PORT || 3000)));
module.exports = { server };

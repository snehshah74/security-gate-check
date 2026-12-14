'use strict';
// Lets a page on another host (for example GitHub Pages) call this API. Set ALLOWED_ORIGIN to your page's origin
// (for example https://yourname.github.io) to lock it down; the default allows any origin, which is safe here
// because the API holds no cookies and the agent is protected by ACCESS_CODE and a per-address limit.
function corsHeaders(env) {
  return { 'access-control-allow-origin': (env && env.ALLOWED_ORIGIN) || '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, x-access-code, x-digest-token', 'access-control-max-age': '86400', vary: 'origin' };
}
module.exports = { corsHeaders };

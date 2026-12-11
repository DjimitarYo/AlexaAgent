// server.js — Docker / self-hosted HTTPS endpoint (Cloudflare Tunnel, Tailscale Funnel, Caddy...).
const express = require('express');
const { ExpressAdapter } = require('ask-sdk-express-adapter');
const { skill } = require('./skill');

const PORT = process.env.PORT || 3000;

// Signature + timestamp verification ON: only genuine Alexa requests are accepted.
const verify = process.env.SKIP_ALEXA_VERIFY !== '1';
const adapter = new ExpressAdapter(skill, verify, verify);

const app = express();
app.post('/alexa', adapter.getRequestHandlers());
app.get('/health', (_req, res) => res.send('ok'));

if (require.main === module) {
  app.listen(PORT, () => console.log(`Alexa agent listening on :${PORT}/alexa`));
}
module.exports = { skill, app };

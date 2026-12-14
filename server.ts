// Minimal HTTP server for Solana Narrative Radar.
// Run: CG_API_KEY=... node --experimental-strip-types server.ts
import http from 'node:http';
import { handleRadar } from './radar.ts';

const PORT = Number(process.env.PORT ?? 3000);
if (!process.env.CG_API_KEY) console.warn('[radar] CG_API_KEY is not set, CoinGecko calls will fail. See README.');

http.createServer(async (req, res) => {
  try {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const method = req.method === 'HEAD' ? 'GET' : (req.method ?? 'GET');
    if (path === '/') { res.writeHead(302, { location: '/radar' }); res.end(); return; }
    if (path === '/health') { res.writeHead(200); res.end('ok'); return; }
    if (await handleRadar(req, res, path, method)) return;
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end('Internal error');
  }
}).listen(PORT, () => console.log(`Solana Narrative Radar on http://localhost:${PORT}`));

// Solana Narrative Radar - CoinGecko x Superteam Long Tail hackathon project.
// Learns from CoinGecko data: which narratives are heating up *inside Solana*.
// - Solana basket per narrative = top coins in CoinGecko category X whose primary chain is Solana
// - Onchain layer = CoinGecko onchain (GeckoTerminal) trending pools on Solana
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

// --- Solana-native filter -------------------------------------------------
// A token counts as Solana-native when CoinGecko's primary asset platform is
// "solana". Tokens deployed ONLY on Solana are native without a lookup; tokens
// on several chains get one /coins/{id} lookup, cached in Postgres forever.
// Chain lookups are cached to a local JSON file so each token is checked once.
const CACHE_FILE = process.env.CHAIN_CACHE_FILE ?? path.join(process.cwd(), 'data', 'chain-cache.json');
function saveCache() {
  try { fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true }); fs.writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(primary))); }
  catch (e) { console.error('[radar] cache save', e); }
}
const primary = new Map<string, string>(); // coin id -> primary platform
let platforms: Map<string, string[]> | null = null;
let platformsAt = 0;
let stables = new Set<string>();
const lookupQueue = new Set<string>();
let resolverBusy = false;

async function loadPrimaryCache() {
  try { if (!fs.existsSync(CACHE_FILE)) return; for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')))) primary.set(k, String(v)); }
  catch (e) { console.error('[radar] cache load', e); }
}
function nativeStatus(id: string): 'native' | 'not' | 'unknown' {
  const p = platforms?.get(id);
  if (!p) return 'unknown';
  if (!p.includes('solana')) return 'not';
  if (p.length === 1) return 'native';
  const known = primary.get(id);
  if (known === undefined) { lookupQueue.add(id); return 'unknown'; }
  return known === 'solana' ? 'native' : 'not';
}
async function resolver() {
  if (resolverBusy) return; resolverBusy = true;
  try {
    while (lookupQueue.size) {
      if (refreshing) { await sleep(5000); continue; }
      const id = lookupQueue.values().next().value as string; lookupQueue.delete(id);
      try {
        const c = await getJson(`${CG}/coins/${id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`);
        const plat = c.asset_platform_id ?? '';
        primary.set(id, plat);
        saveCache();
      } catch (e) { console.error('[radar] lookup', id, String(e)); }
      await sleep(2600);
    }
    // re-rank once everything is verified
    if (snapshot) { snapshot = { ...snapshot, updatedAt: new Date(0).toISOString() }; ensureFresh(); }
  } finally { resolverBusy = false; }
}

// CoinGecko key comes from the environment, never from the code.
//   CG_API_KEY = your key, CG_PLAN = "demo" (default) or "pro" (Analyst and above)
const KEY = process.env.CG_API_KEY ?? '';
const PRO = process.env.CG_PLAN === 'pro';
const CG = PRO ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
const ONCHAIN = `${CG}/onchain`;
const HEADERS: Record<string, string> = PRO
  ? { 'x-cg-pro-api-key': KEY, accept: 'application/json' }
  : { 'x-cg-demo-api-key': KEY, accept: 'application/json' };

export const NARRATIVES: { id: string; label: string }[] = [
  { id: 'ai-agents', label: 'AI Agents' },
  { id: 'meme-token', label: 'Memes' },
  { id: 'pump-fun', label: 'Pump.fun' },
  { id: 'depin', label: 'DePIN' },
  { id: 'real-world-assets-rwa', label: 'RWA' },
  { id: 'decentralized-finance-defi', label: 'DeFi' },
  { id: 'decentralized-exchange', label: 'DEX' },
  { id: 'liquid-staking-tokens', label: 'Liquid Staking' },
  { id: 'gaming', label: 'Gaming' },
  { id: 'privacy', label: 'Privacy' },
  { id: 'prediction-markets', label: 'Prediction Markets' },
  { id: 'x402-ecosystem', label: 'x402' },
];
const EXCLUDE = new Set(['solana', 'wrapped-solana', 'usd-coin', 'tether']);

type Coin = {
  id: string; symbol: string; name: string; image: string;
  market_cap: number | null; total_volume: number | null;
  price_change_percentage_24h: number | null;
};
type NarrativeRow = {
  id: string; label: string; count: number; mcap: number; volume: number;
  change24h: number; heat: number; top: { symbol: string; name: string; change: number; image: string }[];
};
type Pool = {
  name: string; address: string; change1h: number; change24h: number;
  volume24h: number; liquidity: number; txns24h: number; ageHours: number;
};
type Snapshot = { updatedAt: string; narratives: NarrativeRow[]; pools: Pool[]; calls: number; errors: string[]; verifying: number; excluded: { multichain: number; stable: number } };

let snapshot: Snapshot | null = null;
let mintToId = new Map<string, string>();       // Solana mint -> CoinGecko coin id
let memberOf = new Map<string, string[]>();     // coin id -> narrative labels
let refreshing: Promise<void> | null = null;
const TTL_MS = 15 * 60 * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GAP = PRO ? 150 : 2200; // Demo plan: 30 calls/min

async function getJson(url: string): Promise<any> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url, { headers: HEADERS });
    if (r.status === 429) { await sleep(15000); continue; }
    if (!r.ok) throw new Error(`${r.status} ${url.replace(/\?.*/, '')}`);
    return r.json();
  }
  throw new Error(`rate limited ${url.replace(/\?.*/, '')}`);
}

const markets = (cat: string, page: number) =>
  `${CG}/coins/markets?vs_currency=usd&category=${cat}&order=market_cap_desc&per_page=250&page=${page}&price_change_percentage=24h`;

async function refresh(): Promise<void> {
  let calls = 0;
  const errors: string[] = [];
  if (!platforms || Date.now() - platformsAt > 24 * 3.6e6) {
    const all: { id: string; platforms: Record<string, string> }[] = await getJson(`${CG}/coins/list?include_platform=true`); calls++;
    platforms = new Map(all.map((c) => [c.id, Object.keys(c.platforms ?? {}).filter((k) => k)]));
    mintToId = new Map();
    for (const c of all) { const m = c.platforms?.solana; if (m) mintToId.set(m, c.id); }
    platformsAt = Date.now();
    const st = new Set<string>();
    for (const page of [1, 2]) { for (const c of (await getJson(markets('stablecoins', page))) as Coin[]) st.add(c.id); calls++; await sleep(GAP); }
    stables = st;
  }
  let multichain = 0, stable = 0;
  const seen = new Set<string>();
  const members = new Map<string, string[]>();
  const narratives: NarrativeRow[] = [];
  for (const n of NARRATIVES) {
    try {
      const list: Coin[] = await getJson(markets(n.id, 1)); calls++;
      const basket = list.filter((c) => {
        if (EXCLUDE.has(c.id) || !c.market_cap) return false;
        const first = !seen.has(c.id); seen.add(c.id);
        if (stables.has(c.id)) { if (first) stable++; return false; }
        const st = nativeStatus(c.id);
        if (st === 'not' && first && platforms?.get(c.id)?.includes('solana')) multichain++;
        return st === 'native';
      });
      for (const c of basket) members.set(c.id, [...(members.get(c.id) ?? []), n.label]);
      const mcap = basket.reduce((s, c) => s + (c.market_cap ?? 0), 0);
      const volume = basket.reduce((s, c) => s + (c.total_volume ?? 0), 0);
      const change24h = mcap
        ? basket.reduce((s, c) => s + (c.market_cap ?? 0) * (c.price_change_percentage_24h ?? 0), 0) / mcap
        : 0;
      const top = basket
        .filter((c) => (c.total_volume ?? 0) > 100_000 && c.price_change_percentage_24h != null)
        .sort((a, b) => (b.price_change_percentage_24h ?? 0) - (a.price_change_percentage_24h ?? 0))
        .slice(0, 3)
        .map((c) => ({ symbol: c.symbol.toUpperCase(), name: c.name, change: c.price_change_percentage_24h ?? 0, image: c.image }));
      if (basket.length) narratives.push({ ...n, count: basket.length, mcap, volume, change24h, heat: mcap ? volume / mcap : 0, top });
    } catch (e) { errors.push(String(e)); }
    await sleep(GAP);
  }
  narratives.sort((a, b) => b.change24h - a.change24h);
  memberOf = members;

  let pools: Pool[] = [];
  try {
    const tp = await getJson(`${ONCHAIN}/networks/solana/trending_pools?page=1`); calls++;
    const now = Date.now();
    pools = (tp.data ?? []).map((p: any) => {
      const a = p.attributes;
      const t = a.transactions?.h24 ?? {};
      return {
        name: a.name, address: a.address,
        change1h: Number(a.price_change_percentage?.h1 ?? 0),
        change24h: Number(a.price_change_percentage?.h24 ?? 0),
        volume24h: Number(a.volume_usd?.h24 ?? 0),
        liquidity: Number(a.reserve_in_usd ?? 0),
        txns24h: Number(t.buys ?? 0) + Number(t.sells ?? 0),
        ageHours: a.pool_created_at ? (now - Date.parse(a.pool_created_at)) / 3.6e6 : 9999,
      };
    });
  } catch (e) { errors.push(String(e)); }

  snapshot = { updatedAt: new Date().toISOString(), narratives, pools, calls, errors, verifying: lookupQueue.size, excluded: { multichain, stable } };
  if (lookupQueue.size) setTimeout(() => resolver(), 0);
}

function ensureFresh(): Promise<void> {
  const stale = !snapshot || Date.now() - Date.parse(snapshot.updatedAt) > TTL_MS;
  if (stale && !refreshing) refreshing = refresh().catch((e) => console.error('[radar]', e)).finally(() => { refreshing = null; });
  return snapshot ? Promise.resolve() : (refreshing ?? Promise.resolve());
}

const usd = (n: number) =>
  n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(0)}K` : `$${n.toFixed(0)}`;
const pct = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`;
const cls = (n: number) => (n >= 0 ? 'up' : 'down');
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const age = (h: number) => (h < 1 ? `${Math.round(h * 60)}m` : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`);

function page(s: Snapshot | null): string {
  if (!s) {
    return `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="20"><title>Solana Narrative Radar</title><body style="background:#07070d;color:#ddd;font-family:system-ui;display:grid;place-items:center;height:100vh"><p>Scanning CoinGecko data… refreshing in 20s</p>`;
  }
  const N = s.narratives.length;
  const maxAbs = Math.max(1, ...s.narratives.map((n) => Math.abs(n.change24h)));
  const lead = s.narratives[0];
  const tokens = memberOf.size || s.narratives.reduce((a, n) => a + n.count, 0);
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(s.updatedAt)) / 60000));
  const maxM = Math.max(...s.narratives.map((n) => Math.log10(n.mcap + 1)));
  const minM = Math.min(...s.narratives.map((n) => Math.log10(n.mcap + 1)));
  // radar blips: hottest narrative sits closest to the center
  const blips = s.narratives.map((n, i) => {
    const ang = (i * 360) / N - 90 + 15;
    const r = 62 + (i / Math.max(1, N - 1)) * 92;
    const x = 180 + r * Math.cos((ang * Math.PI) / 180), y = 180 + r * Math.sin((ang * Math.PI) / 180);
    const sz = 5 + ((Math.log10(n.mcap + 1) - minM) / Math.max(0.01, maxM - minM)) * 9;
    const col = n.change24h >= 0 ? '#14f195' : '#ff5c7a';
    return `<g class="blip" style="animation-delay:${(i * 0.12).toFixed(2)}s"><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(sz + 7).toFixed(1)}" fill="${col}" opacity=".14"/><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${sz.toFixed(1)}" fill="${col}"/><text x="${x.toFixed(1)}" y="${(y < 180 ? y - sz - 6 : y + sz + 13).toFixed(1)}" text-anchor="middle">${esc(n.label)}</text></g>`;
  }).join('');
  const tiles = s.narratives.map((n, i) => {
    const k = Math.min(1, Math.abs(n.change24h) / maxAbs);
    const rgb = n.change24h >= 0 ? '20,241,149' : '255,92,122';
    return `<div class="tile reveal" style="--a:${(0.06 + k * 0.28).toFixed(2)};--rgb:${rgb};animation-delay:${(i * 0.04).toFixed(2)}s">
      <div class="trow"><span class="trank">#${i + 1}</span><span class="tchg ${cls(n.change24h)}">${pct(n.change24h)}</span></div>
      <div class="tname">${esc(n.label)}</div>
      <div class="tbar"><i style="width:${(k * 100).toFixed(0)}%"></i></div>
      <div class="tmeta"><span>${n.count} tokens</span><span>${usd(n.mcap)} mcap</span><span>heat ${(n.heat * 100).toFixed(1)}%</span></div>
      <div class="ttops">${n.top.map((t) => `<span title="${esc(t.name)}"><img src="${esc(t.image)}" alt="" loading="lazy">${esc(t.symbol)}<em class="${cls(t.change)}">${pct(t.change)}</em></span>`).join('') || '<span class="muted">no liquid movers</span>'}</div>
    </div>`;
  }).join('');
  const pools = s.pools.slice(0, 12).map((p) => `
    <div class="pool"><div class="pl"><b>${esc(p.name)}</b>${p.ageHours < 72 ? '<span class="new">NEW</span>' : ''}<div class="muted">age ${age(p.ageHours)} · ${p.txns24h.toLocaleString()} txns · liq ${usd(p.liquidity)}</div></div>
    <div class="pr"><div class="${cls(p.change24h)} big">${pct(p.change24h)}</div><div class="muted">vol ${usd(p.volume24h)} · 1h <span class="${cls(p.change1h)}">${pct(p.change1h)}</span></div></div></div>`).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Solana Narrative Radar</title>
<meta name="description" content="Which narratives are heating up inside Solana right now. Solana-native tokens only, powered by CoinGecko data.">
<meta property="og:title" content="Solana Narrative Radar"><meta property="og:description" content="Which narratives are heating up inside Solana right now. Built on CoinGecko data.">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Ccircle cx='16' cy='16' r='14' fill='none' stroke='%2314f195' stroke-width='3'/%3E%3Ccircle cx='16' cy='16' r='4' fill='%239945ff'/%3E%3C/svg%3E">
<style>
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;background:#07070d;color:#ececf4;font:15px/1.5 Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;overflow-x:hidden}
body:before{content:"";position:fixed;inset:-20%;background:radial-gradient(40% 35% at 18% 8%,#9945ff38,transparent 70%),radial-gradient(35% 30% at 88% 22%,#14f19524,transparent 70%),radial-gradient(40% 40% at 50% 110%,#9945ff22,transparent 70%);z-index:-2;animation:drift 18s ease-in-out infinite alternate}
body:after{content:"";position:fixed;inset:0;background-image:radial-gradient(#ffffff10 1px,transparent 1px);background-size:26px 26px;mask-image:linear-gradient(#000,transparent 80%);z-index:-1}
@keyframes drift{to{transform:translate(3%,2%) scale(1.05)}}
a{color:inherit}.muted{color:#7f7f99;font-size:12.5px}.up{color:#14f195}.down{color:#ff5c7a}
.nav{position:sticky;top:0;z-index:20;backdrop-filter:blur(14px);background:#07070dcc;border-bottom:1px solid #ffffff0d}
.nav .in{max-width:1120px;margin:0 auto;padding:12px 20px;display:flex;align-items:center;gap:12px}
.logo{display:flex;align-items:center;gap:10px;font-weight:800;letter-spacing:-.02em;font-size:16px}
.logo svg{width:28px;height:28px}.live{margin-left:auto;display:flex;align-items:center;gap:8px;font-size:12.5px;color:#a9a9c2;background:#ffffff08;border:1px solid #ffffff12;padding:6px 12px;border-radius:99px}
.dot{width:8px;height:8px;border-radius:50%;background:#14f195;box-shadow:0 0 0 0 #14f19588;animation:pulse 1.8s infinite}@keyframes pulse{70%{box-shadow:0 0 0 9px #14f19500}100%{box-shadow:0 0 0 0 #14f19500}}
.wrap{max-width:1120px;margin:0 auto;padding:0 20px 70px}
.hero{display:grid;grid-template-columns:1.1fr .9fr;gap:30px;align-items:center;padding:52px 0 26px}
.eyebrow{display:inline-flex;gap:8px;align-items:center;font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#14f195;background:#14f19512;border:1px solid #14f19533;padding:6px 12px;border-radius:99px}
h1{font-size:clamp(38px,6vw,64px);line-height:1;letter-spacing:-.045em;margin:18px 0 14px;font-weight:850}
.grad{background:linear-gradient(90deg,#c4a1ff,#9945ff 35%,#14f195);-webkit-background-clip:text;background-clip:text;color:transparent}
.lede{color:#a9a9c2;font-size:17px;max-width:520px;margin:0}
.leadcard{margin-top:24px;display:flex;align-items:center;gap:16px;padding:16px 18px;border-radius:18px;background:linear-gradient(135deg,#9945ff1f,#14f19514);border:1px solid #ffffff14;max-width:520px}
.leadcard .k{font-size:11.5px;letter-spacing:.14em;text-transform:uppercase;color:#a9a9c2}.leadcard .v{font-size:26px;font-weight:800;letter-spacing:-.02em}
.leadcard .chg{margin-left:auto;font-size:28px;font-weight:800}
.cta{display:flex;gap:10px;margin-top:20px;flex-wrap:wrap}
.btn{appearance:none;border:0;cursor:pointer;font:700 14px Inter,system-ui;border-radius:12px;padding:12px 18px;background:linear-gradient(90deg,#9945ff,#14f195);color:#07070d;text-decoration:none;display:inline-flex;align-items:center;gap:8px;transition:transform .15s,box-shadow .15s}
.btn:hover{transform:translateY(-1px);box-shadow:0 10px 30px #9945ff44}.btn.ghost{background:#ffffff0c;color:#ececf4;border:1px solid #ffffff18}
.radar{position:relative;width:100%;max-width:420px;margin:0 auto;aspect-ratio:1}
.radar svg{width:100%;height:100%;overflow:visible}.radar text{fill:#cfcfe6;font:600 10.5px Inter,system-ui}
.sweep{transform-origin:180px 180px;animation:spin 5s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
.blip{opacity:0;animation:pop .6s ease-out forwards}@keyframes pop{from{opacity:0;transform:scale(.6)}to{opacity:1}}.blip{transform-box:fill-box;transform-origin:center}
.rlegend{text-align:center;margin-top:6px}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:10px 0 34px}
.stat{padding:16px;border-radius:16px;background:#ffffff06;border:1px solid #ffffff0f}.stat b{display:block;font-size:26px;letter-spacing:-.02em}
.sh{display:flex;align-items:end;justify-content:space-between;gap:12px;margin:38px 0 14px}.sh h2{margin:0;font-size:22px;letter-spacing:-.02em}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
.tile{position:relative;padding:16px;border-radius:18px;background:linear-gradient(160deg,rgba(var(--rgb),var(--a)),#ffffff05 70%);border:1px solid rgba(var(--rgb),.22);transition:transform .2s,border-color .2s;overflow:hidden}
.tile:hover{transform:translateY(-3px);border-color:rgba(var(--rgb),.5)}
.reveal{opacity:0;transform:translateY(10px);animation:up .55s ease-out forwards}@keyframes up{to{opacity:1;transform:none}}
.trow{display:flex;justify-content:space-between;align-items:center}.trank{font-size:12px;font-weight:700;color:#8c8ca6}.tchg{font-weight:800;font-size:18px}
.tname{font-size:21px;font-weight:800;letter-spacing:-.02em;margin:4px 0 10px}
.tbar{height:5px;border-radius:5px;background:#ffffff10}.tbar i{display:block;height:100%;border-radius:5px;background:rgb(var(--rgb))}
.tmeta{display:flex;flex-wrap:wrap;gap:4px 12px;margin:10px 0;color:#8c8ca6;font-size:12px}
.ttops{display:flex;flex-wrap:wrap;gap:6px}.ttops span{display:flex;align-items:center;gap:5px;background:#00000040;border:1px solid #ffffff10;border-radius:99px;padding:3px 9px 3px 3px;font-size:12px;font-weight:600}
.ttops img{width:18px;height:18px;border-radius:50%}.ttops em{font-style:normal;font-weight:700}
.card{border-radius:22px;background:#ffffff06;border:1px solid #ffffff10;padding:22px}
.wallet{position:relative;background:linear-gradient(#0d0d18,#0d0d18) padding-box,linear-gradient(120deg,#9945ff,#14f195) border-box;border:1.5px solid transparent}
.wallet h2{margin:0 0 6px;font-size:22px;letter-spacing:-.02em}
.wrow{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}
.wrow input{flex:1;min-width:220px;background:#07070d;border:1px solid #ffffff1c;color:#ececf4;border-radius:12px;padding:12px 14px;font:14px Inter,system-ui;outline:none}.wrow input:focus{border-color:#9945ff}
.exp{display:grid;gap:10px;margin-top:16px}.ex{padding:12px 14px;border-radius:14px;background:#ffffff06;border:1px solid #ffffff0e}
.exh{display:flex;justify-content:space-between;font-weight:700}.exb{height:6px;border-radius:6px;background:#ffffff10;margin:8px 0 6px}.exb i{display:block;height:100%;border-radius:6px;background:linear-gradient(90deg,#9945ff,#14f195)}
.wsum{display:flex;gap:14px;flex-wrap:wrap;align-items:baseline;margin-top:16px}.wsum b{font-size:28px;letter-spacing:-.02em}
.skel{height:64px;border-radius:14px;background:linear-gradient(90deg,#ffffff06,#ffffff12,#ffffff06);background-size:200% 100%;animation:sh 1.2s infinite}@keyframes sh{to{background-position:-200% 0}}
.pools{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}
.pool{display:flex;justify-content:space-between;gap:10px;padding:14px 16px;border-radius:16px;background:#ffffff06;border:1px solid #ffffff0e}.pool b{font-size:15px}.pr{text-align:right;white-space:nowrap}.big{font-weight:800;font-size:17px}
.new{background:#14f19522;color:#14f195;font-size:10px;font-weight:800;border-radius:6px;padding:1px 6px;margin-left:6px;vertical-align:2px}
.how{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}.how .card b{display:block;font-size:16px;margin:8px 0 4px}.num{width:30px;height:30px;border-radius:50%;display:grid;place-items:center;font-weight:800;color:#07070d;background:linear-gradient(135deg,#9945ff,#14f195)}
code{font:12px ui-monospace,Menlo,monospace;color:#b9b9d3;background:#ffffff0a;border-radius:6px;padding:2px 6px}
footer{margin-top:44px;padding-top:20px;border-top:1px solid #ffffff0d;color:#6f6f88;font-size:12.5px;line-height:1.7}
@media (max-width:860px){.hero{grid-template-columns:1fr;padding-top:30px}.rwrap{order:-1}.radar{max-width:320px}.grid{grid-template-columns:1fr 1fr}.stats{grid-template-columns:1fr 1fr}.pools,.how{grid-template-columns:1fr}}
@media (max-width:540px){.grid{grid-template-columns:1fr}.nav .tag{display:none}.live{white-space:nowrap;font-size:11.5px;padding:5px 10px}.logo{white-space:nowrap}.leadcard .v{font-size:22px}}
</style></head><body>
<div class="nav"><div class="in">
<div class="logo"><svg viewBox="0 0 32 32"><defs><linearGradient id="lg" x1="0" x2="1"><stop offset="0" stop-color="#9945ff"/><stop offset="1" stop-color="#14f195"/></linearGradient></defs><circle cx="16" cy="16" r="13.5" fill="none" stroke="url(#lg)" stroke-width="2.5"/><circle cx="16" cy="16" r="7.5" fill="none" stroke="#ffffff30" stroke-width="1.5"/><path d="M16 16 L16 2.5 A13.5 13.5 0 0 1 28 10z" fill="#14f19555"/><circle cx="16" cy="16" r="2.5" fill="#fff"/></svg>Narrative Radar</div>
<span class="muted tag">Solana · CoinGecko data</span>
<div class="live"><span class="dot"></span>Live · updated ${mins < 1 ? 'just now' : mins + 'm ago'}</div>
</div></div>
<div class="wrap">
<section class="hero">
<div>
<span class="eyebrow">◎ Long Tail Hackathon build</span>
<h1>Which <span class="grad">Solana narrative</span> is heating up right now?</h1>
<p class="lede">A live radar of ${N} narratives, ranked using only Solana-native tokens. Bridged multichain tokens and stablecoins are filtered out so the numbers reflect Solana itself.</p>
${lead ? `<div class="leadcard"><div><div class="k">Leading narrative · 24h</div><div class="v">${esc(lead.label)}</div><div class="muted">${lead.count} Solana-native tokens · vol ${usd(lead.volume)}</div></div><div class="chg ${cls(lead.change24h)}">${pct(lead.change24h)}</div></div>` : ''}
<div class="cta"><a class="btn" href="#wallet">Check your wallet →</a><a class="btn ghost" href="#narratives">See all narratives</a></div>
</div>
<div class="rwrap"><div class="radar"><svg viewBox="0 0 360 360">
<defs><radialGradient id="rg"><stop offset="0" stop-color="#9945ff" stop-opacity=".22"/><stop offset="1" stop-color="#9945ff" stop-opacity="0"/></radialGradient>
<linearGradient id="sw" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#14f195" stop-opacity="0"/><stop offset="1" stop-color="#14f195" stop-opacity=".35"/></linearGradient></defs>
<circle cx="180" cy="180" r="165" fill="url(#rg)"/>
${[40, 80, 120, 160].map((r) => `<circle cx="180" cy="180" r="${r}" fill="none" stroke="#ffffff14"/>`).join('')}
<line x1="15" y1="180" x2="345" y2="180" stroke="#ffffff0d"/><line x1="180" y1="15" x2="180" y2="345" stroke="#ffffff0d"/>
<g class="sweep"><path d="M180 180 L180 15 A165 165 0 0 1 296.7 63.3 Z" fill="url(#sw)"/><line x1="180" y1="180" x2="180" y2="15" stroke="#14f195" stroke-width="1.5" opacity=".7"/></g>
${blips}
<circle cx="180" cy="180" r="4" fill="#fff"/></svg></div>
<div class="rlegend muted">closer to center = hotter · dot size = market cap · <span class="up">●</span> up <span class="down">●</span> down</div></div>
</section>
<div class="stats">
<div class="stat reveal"><b>${N}</b><span class="muted">narratives tracked</span></div>
<div class="stat reveal" style="animation-delay:.05s"><b>${tokens.toLocaleString()}</b><span class="muted">Solana-native tokens</span></div>
<div class="stat reveal" style="animation-delay:.1s"><b>${s.excluded.multichain + s.excluded.stable}</b><span class="muted">bridged & stables filtered</span></div>
<div class="stat reveal" style="animation-delay:.15s"><b>${s.calls}</b><span class="muted">CoinGecko calls per scan</span></div>
</div>
${WALLET_UI}
<div class="sh" id="narratives"><h2>Narratives ranked · 24h</h2><span class="muted">mcap-weighted · heat = volume ÷ mcap</span></div>
<div class="grid">${tiles}</div>
<div class="sh"><h2>Trending onchain pools</h2><span class="muted">Solana · CoinGecko onchain</span></div>
<div class="pools">${pools}</div>
<div class="sh"><h2>How it works</h2></div>
<div class="how">
<div class="card"><div class="num">1</div><b>Pull narratives</b><span class="muted">CoinGecko category market data for ${N} narratives via <code>/coins/markets</code>.</span></div>
<div class="card"><div class="num">2</div><b>Keep it Solana-native</b><span class="muted">Each token's primary chain is checked with <code>/coins/{id}</code>. Bridged tokens and stablecoins are dropped.</span></div>
<div class="card"><div class="num">3</div><b>Read wallets onchain</b><span class="muted">Token accounts come straight from Solana RPC, matched to CoinGecko by mint and priced live.</span></div>
</div>
<footer>Updated ${new Date(s.updatedAt).toUTCString()} · refreshes every 15 min · ${s.excluded.multichain} bridged multichain tokens and ${s.excluded.stable} stablecoins excluded.<br>
Data: CoinGecko API (<code>/coins/markets</code>, <code>/coins/list</code>, <code>/coins/{id}</code>, onchain <code>/networks/solana/trending_pools</code>). Wallet check: Solana RPC <code>getTokenAccountsByOwner</code> (SPL + Token-2022), read-only.<br>
Built for the Long Tail hackathon by CoinGecko × Superteam. Data only, not financial advice.</footer>
</div></body></html>`;
}


// --- Wallet check (Solana) ------------------------------------------------
// Read-only: reads the wallet's SPL + Token-2022 balances from Solana RPC,
// maps each mint to a CoinGecko coin, prices it, and groups by narrative.
const RPC = process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com';
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
const isAddr = (a: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
async function rpc(method: string, params: unknown[]) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  // stream with a size cap: program-owned "wallets" can hold millions of accounts
  const reader = r.body!.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length;
    if (size > 25_000_000) { await reader.cancel(); throw new Error('TOO_BIG'); } chunks.push(value); }
  const j: any = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (j.error) throw new Error(j.error.message); return j.result;
}
const walletCache = new Map<string, { at: number; data: any }>();
async function walletReport(address: string) {
  const hit = walletCache.get(address);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;
  const data = await walletReportFresh(address);
  walletCache.set(address, { at: Date.now(), data });
  if (walletCache.size > 200) walletCache.delete(walletCache.keys().next().value as string);
  return data;
}
async function walletReportFresh(address: string) {
  await ensureFresh();
  const bal = new Map<string, number>();
  for (const prog of TOKEN_PROGRAMS) {
    const res = await rpc('getTokenAccountsByOwner', [address, { programId: prog }, { encoding: 'jsonParsed' }]);
    for (const a of res?.value ?? []) {
      const info = a.account.data.parsed?.info; const amt = Number(info?.tokenAmount?.uiAmount ?? 0);
      if (info?.mint && amt > 0) bal.set(info.mint, (bal.get(info.mint) ?? 0) + amt);
    }
  }
  const sol = Number((await rpc('getBalance', [address]))?.value ?? 0) / 1e9;
  const held = new Map<string, number>(); // coin id -> amount
  let unknown = 0;
  for (const [mint, amt] of bal) { const id = mintToId.get(mint); if (id) held.set(id, (held.get(id) ?? 0) + amt); else unknown++; }
  if (sol > 0) held.set('solana', sol);
  const ids = [...held.keys()];
  const coins: Coin[] = [];
  for (let i = 0; i < ids.length; i += 250) {
    coins.push(...(await getJson(`${CG}/coins/markets?vs_currency=usd&ids=${ids.slice(i, i + 250).join(',')}&per_page=250&price_change_percentage=24h`)));
  }
  const nrow = new Map((snapshot?.narratives ?? []).map((n) => [n.label, n]));
  const tokens = coins.map((c: any) => {
    const amount = held.get(c.id) ?? 0; const value = amount * (c.current_price ?? 0);
    return { id: c.id, symbol: String(c.symbol).toUpperCase(), name: c.name, image: c.image, amount, value, change24h: c.price_change_percentage_24h ?? 0, narratives: memberOf.get(c.id) ?? [] };
  }).filter((t) => t.value >= 1).sort((a, b) => b.value - a.value);
  const total = tokens.reduce((s, t) => s + t.value, 0);
  const byNarr = new Map<string, number>();
  for (const t of tokens) for (const n of t.narratives) byNarr.set(n, (byNarr.get(n) ?? 0) + t.value);
  const exposure = [...byNarr].map(([label, value]) => ({ label, value, share: total ? value / total : 0, narrativeChange24h: nrow.get(label)?.change24h ?? 0, rank: (snapshot?.narratives ?? []).findIndex((n) => n.label === label) + 1 }))
    .sort((a, b) => b.value - a.value);
  return { address, total, tokens: tokens.slice(0, 25), exposure, unmatchedTokens: unknown, narrativeCount: snapshot?.narratives.length ?? 0, updatedAt: snapshot?.updatedAt };
}
const WALLET_UI = `
<section class="card wallet reveal" id="wallet">
<span class="eyebrow">Wallet check · read-only</span>
<h2 style="margin-top:12px">Your wallet vs the radar</h2>
<div class="muted" style="font-size:14px">Connect Phantom or paste any Solana address. See which narratives your tokens sit in and how those narratives are moving. Nothing is signed, nothing is sent.</div>
<div class="wrow"><button id="cbtn" class="btn">Connect Phantom</button>
<input id="addr" placeholder="or paste a Solana address" autocomplete="off" spellcheck="false">
<button id="gobtn" class="btn ghost">Check</button></div>
<div id="wout"></div></section>
<script>
const $=s=>document.querySelector(s);
const usd=n=>n>=1e9?'$'+(n/1e9).toFixed(2)+'B':n>=1e6?'$'+(n/1e6).toFixed(2)+'M':n>=1e3?'$'+(n/1e3).toFixed(1)+'K':'$'+n.toFixed(2);
const pct=n=>(n>=0?'+':'')+n.toFixed(1)+'%';const c=n=>n>=0?'up':'down';
async function check(a){$('#wout').innerHTML='<div class="exp"><div class="skel"></div><div class="skel"></div><div class="skel"></div></div><div class="muted" style="margin-top:8px">Reading the wallet onchain and pricing it with CoinGecko…</div>';
 try{const r=await fetch('/radar/wallet/api?address='+encodeURIComponent(a));const d=await r.json();if(!r.ok)throw new Error(d.error||'failed');
 if(!d.tokens.length){$('#wout').innerHTML='<div class="muted" style="margin-top:14px">No priced tokens found in this wallet.</div>';return;}
 const ex=d.exposure.map(e=>'<div class="ex nrow"><div class="exh"><span>'+e.label+'</span><span>'+usd(e.value)+' · '+(e.share*100).toFixed(0)+'%</span></div><div class="exb"><i style="width:'+Math.max(2,e.share*100).toFixed(0)+'%"></i></div><div class="muted">ranked #'+e.rank+' of '+d.narrativeCount+' on the radar · narrative <span class="'+c(e.narrativeChange24h)+'">'+pct(e.narrativeChange24h)+'</span> 24h</div></div>').join('')||'<div class="muted">None of these tokens are in the tracked narratives.</div>';
 const tk=d.tokens.slice(0,10).map(t=>'<span><img src="'+t.image+'">'+t.symbol+' '+usd(t.value)+' <em class="'+c(t.change24h)+'">'+pct(t.change24h)+'</em></span>').join('');
 $('#wout').innerHTML='<div class="wsum"><b>'+usd(d.total)+'</b><span class="muted">'+a.slice(0,4)+'…'+a.slice(-4)+' · '+d.tokens.length+' priced tokens'+(d.unmatchedTokens?' · '+d.unmatchedTokens+' not listed on CoinGecko':'')+'</span></div><div class="exp">'+ex+'</div><div class="ttops" style="margin-top:14px">'+tk+'</div>';
 }catch(e){$('#wout').innerHTML='<div class="down" style="margin-top:14px">'+e.message+'</div>';}}
$('#gobtn').onclick=()=>{const a=$('#addr').value.trim();if(a)check(a);};
$('#addr').onkeydown=e=>{if(e.key==='Enter')$('#gobtn').click();};
$('#cbtn').onclick=async()=>{const p=window.phantom?.solana||window.solana;
 if(p?.isPhantom){try{const r=await p.connect();const a=r.publicKey.toString();$('#addr').value=a;check(a);}catch(e){$('#wout').innerHTML='<div class="down" style="margin-top:14px">Connection cancelled</div>';}}
 else{location.href='https://phantom.app/ul/browse/'+encodeURIComponent(location.href)+'?ref='+encodeURIComponent(location.origin);}};
</script>`;

export async function handleRadar(req: http.IncomingMessage, res: http.ServerResponse, path: string, method: string): Promise<boolean> {
  if (method !== 'GET' || !path.startsWith('/radar')) return false;
  if (path === '/radar' || path === '/radar/') {
    await ensureFresh();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(page(snapshot));
    return true;
  }
  if (path === '/radar/wallet/api') {
    const a = new URL(req.url ?? '', 'http://x').searchParams.get('address')?.trim() ?? '';
    res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store');
    if (!isAddr(a)) { res.writeHead(400); res.end(JSON.stringify({ error: 'Not a valid Solana address' })); return true; }
    try { const out = JSON.stringify(await walletReport(a)); res.writeHead(200); res.end(out); }
    catch (e) {
      const big = String(e).includes('TOO_BIG');
      if (!big) console.error('[radar] wallet', e);
      res.writeHead(big ? 413 : 502);
      res.end(JSON.stringify({ error: big ? 'This address holds too many token accounts (looks like a program or exchange wallet). Try a personal wallet.' : 'Could not read this wallet right now, try again' }));
    }
    return true;
  }
  if (path === '/radar/api') {
    await ensureFresh();
    res.writeHead(snapshot ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(snapshot ?? { status: 'warming up' }));
    return true;
  }
  return false;
}

// warm the cache on boot (load verified chains first)
loadPrimaryCache().finally(() => ensureFresh());

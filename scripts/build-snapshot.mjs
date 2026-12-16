// Builds data.json snapshot for the static Solana Narrative Radar page.
// Ported from radar.ts (Skydive webserver) refresh() logic, keyless CoinGecko
// public API + GeckoTerminal. Run: node scripts/build-snapshot.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CG = 'https://api.coingecko.com/api/v3';
const GT = 'https://api.geckoterminal.com/api/v2';
const GAP = 2200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const NARRATIVES = [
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

let calls = 0;
async function getJson(url) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(url, { headers: { accept: 'application/json' } });
    calls++;
    if (r.status === 429) { console.log('429, waiting 20s'); await sleep(20000); continue; }
    if (!r.ok) throw new Error(`${r.status} ${url.replace(/\?.*/, '')}`);
    return r.json();
  }
  throw new Error(`rate limited ${url.replace(/\?.*/, '')}`);
}
const markets = (cat, page) =>
  `${CG}/coins/markets?vs_currency=usd&category=${cat}&order=market_cap_desc&per_page=250&page=${page}&price_change_percentage=24h`;

// primary-chain cache, persisted between snapshot builds
const CACHE_FILE = path.join(ROOT, 'data', 'chain-cache.json');
const primary = new Map();
try {
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')))) primary.set(k, String(v));
  console.log(`chain cache: ${primary.size} entries`);
} catch {}

async function main() {
  const errors = [];
  const all = await getJson(`${CG}/coins/list?include_platform=true`);
  const platforms = new Map(all.map((c) => [c.id, Object.keys(c.platforms ?? {}).filter((k) => k)]));
  const mintToId = {};
  for (const c of all) { const m = c.platforms?.solana; if (m) mintToId[m] = c.id; }
  console.log(`coins/list: ${all.length} coins, ${Object.keys(mintToId).length} solana mints`);
  await sleep(GAP);

  const stables = new Set();
  for (const page of [1, 2]) {
    for (const c of await getJson(markets('stablecoins', page))) stables.add(c.id);
    await sleep(GAP);
  }

  const lookupQueue = new Set();
  const nativeStatus = (id) => {
    const p = platforms.get(id);
    if (!p) return 'unknown';
    if (!p.includes('solana')) return 'not';
    if (p.length === 1) return 'native';
    const known = primary.get(id);
    if (known === undefined) { lookupQueue.add(id); return 'unknown'; }
    return known === 'solana' ? 'native' : 'not';
  };

  async function scan() {
    let multichain = 0, stable = 0;
    const seen = new Set();
    const members = new Map();
    const narratives = [];
    for (const n of NARRATIVES) {
      try {
        const list = await getJson(markets(n.id, 1));
        const basket = list.filter((c) => {
          if (EXCLUDE.has(c.id) || !c.market_cap) return false;
          const first = !seen.has(c.id); seen.add(c.id);
          if (stables.has(c.id)) { if (first) stable++; return false; }
          const st = nativeStatus(c.id);
          if (st === 'not' && first && platforms.get(c.id)?.includes('solana')) multichain++;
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
        console.log(`${n.label}: ${basket.length} native`);
      } catch (e) { errors.push(String(e)); console.error(n.id, String(e)); }
      await sleep(GAP);
    }
    narratives.sort((a, b) => b.change24h - a.change24h);
    return { narratives, members, multichain, stable };
  }

  let { narratives, members, multichain, stable } = await scan();
  console.log(`unknown multichain to verify: ${lookupQueue.size}`);

  // Resolve home chain for multichain candidates (cached forever after).
  // Bounded so a snapshot build stays practical on the keyless API.
  const MAX_LOOKUPS = Number(process.env.MAX_LOOKUPS ?? 400);
  let done = 0;
  for (const id of [...lookupQueue]) {
    if (done >= MAX_LOOKUPS) break;
    try {
      const c = await getJson(`${CG}/coins/${id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`);
      primary.set(id, c.asset_platform_id ?? '');
    } catch (e) { console.error('lookup', id, String(e)); }
    done++;
    if (done % 25 === 0) console.log(`resolved ${done}/${lookupQueue.size}`);
    await sleep(2600);
  }
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(primary)));
  console.log(`resolved ${done}, cache now ${primary.size}`);

  if (done > 0) {
    lookupQueue.clear();
    ({ narratives, members, multichain, stable } = await scan());
  }

  let pools = [];
  try {
    const tp = await getJson(`${GT}/networks/solana/trending_pools?page=1`);
    const now = Date.now();
    pools = (tp.data ?? []).map((p) => {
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

  const snapshot = {
    updatedAt: new Date().toISOString(),
    narratives, pools, calls, errors,
    verifying: Math.max(0, lookupQueue.size - done),
    excluded: { multichain, stable },
    memberOf: Object.fromEntries(members),
    mintToId,
  };
  fs.writeFileSync(path.join(ROOT, 'data.json'), JSON.stringify(snapshot));
  console.log(`data.json written: ${narratives.length} narratives, ${pools.length} pools, ${calls} calls, errors=${errors.length}`);
  for (const n of narratives) console.log(`  ${n.label}: ${n.change24h.toFixed(2)}% count=${n.count}`);
}
main().catch((e) => { console.error(e); process.exit(1); });

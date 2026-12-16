# Solana Narrative Radar

**Which narratives are heating up inside Solana right now?**
A live radar of 12 narratives, ranked using only Solana-native tokens, plus a read-only wallet check that shows which narratives any Solana wallet is riding.

Live: **https://ronscar.github.io/sol-narrative-radar/** (static GitHub Pages build; the original Skydive/Vercel deployment is paused)

![Solana Narrative Radar](docs/screenshot.png)

Demo video (17s): [docs/demo.mp4](docs/demo.mp4)

Built for **Long Tail: A Solana Hackathon** by CoinGecko API × Superteam · Track: **Analytics, Data & Media**

---

## The problem

"Solana is pumping" tells you nothing. Creators, traders and researchers want to know *which part* of Solana is moving: AI agents, memes, DePIN, RWA, privacy, x402?

The obvious approach (take a CoinGecko category and filter to the Solana ecosystem) gives wrong answers. Hundreds of tokens tagged "Solana" are bridged versions of tokens that live mainly on another chain, plus stablecoins that never move. In my first version, 200+ of them quietly skewed the rankings.

## What it does

1. **Narrative radar.** Ranks 12 narratives by market-cap-weighted 24h change, using Solana-native tokens only. Shows a "heat" score (24h volume ÷ market cap) and the top liquid movers in each.
2. **Wallet vs the radar.** Connect Phantom or paste any Solana address. The app reads the wallet's token accounts straight from Solana, matches every mint to CoinGecko, prices it, and shows which narratives the wallet sits in, where each ranks today and how it moved. Read-only: nothing is signed, nothing is sent.
3. **Trending onchain pools** on Solana from CoinGecko onchain data.

Data refreshes every 15 minutes.

## How CoinGecko data drives it

| Step | Endpoint | Why |
|---|---|---|
| Narrative baskets | `/coins/markets?category=<id>` | price, mcap, volume, 24h change for every token in a narrative |
| Solana-native filter | `/coins/list?include_platform=true` | which chains each token is deployed on, and its Solana mint |
| Home-chain check | `/coins/{id}` → `asset_platform_id` | tokens on several chains are kept only if their primary chain is Solana (cached, checked once) |
| Stablecoin filter | `/coins/markets?category=stablecoins` | drop stables from every basket |
| Wallet pricing | `/coins/markets?ids=...` | live prices for the tokens a wallet holds |
| Onchain pools | `/onchain/networks/solana/trending_pools` | what is trending on Solana DEXes |

## How Solana is used

- `getTokenAccountsByOwner` on both the SPL Token and Token-2022 programs, plus `getBalance`, to read any wallet's holdings directly from Solana.
- Each token's Solana **mint address** is the join key between the chain and CoinGecko.
- Phantom wallet connect (in-app browser deep link on mobile) to load your own wallet in one tap.

## Static deployment (GitHub Pages)

`index.html` is a static build of the same app: it renders instantly from the
`data.json` snapshot, then refreshes live in the browser from the public
CoinGecko and GeckoTerminal APIs (no API key), and runs the wallet check
client-side against Solana RPC. Regenerate the snapshot any time with:

```bash
node scripts/build-snapshot.mjs
```

## Run it locally (server version)

Requires **Node.js 22.6+** (uses built-in TypeScript type stripping, no dependencies to install).

```bash
git clone https://github.com/ronscar/sol-narrative-radar.git
cd sol-narrative-radar
export CG_API_KEY=your_coingecko_key   # free Demo key: https://www.coingecko.com/en/developers/dashboard
export CG_PLAN=demo                    # use "pro" for Analyst / Lite / Pro keys
npm start
```

Open http://localhost:3000. The first scan takes about a minute on a Demo key. The first run also verifies the home chain of multichain tokens in the background (a few minutes on Demo, seconds on Pro); results are cached in `data/chain-cache.json`.

Optional env: `SOLANA_RPC_URL` (your own RPC), `PORT`.

### API

- `GET /radar` – the app
- `GET /radar/api` – latest snapshot as JSON
- `GET /radar/wallet/api?address=<solana address>` – wallet exposure as JSON

## Method notes

- Narrative change = market-cap-weighted average of 24h price change across the basket.
- Heat = 24h volume ÷ market cap.
- Very large program or exchange wallets are rejected with a clear message instead of timing out.
- Data only. Nothing here is financial advice.

## Built during the hackathon

Everything in this repo was built between 1 and 15 December 2026. The API key is read from the environment and is never committed.

## License

MIT

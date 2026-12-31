import { ethers } from "ethers";
import { neon }   from "@neondatabase/serverless";
import { kv } from "@vercel/kv";
import { getPercentileRange, getLastCronAt, readPositionsCache, writePositionsCache, writeP2Range, LOW_BLOCK, LOW_LADDER, getRecentRangePct, getLowSince, getLastNPrices, HIGH_BLOCK, getHighSince, SIDELINE, isSidelineOn } from "../../lib/cronKv";
import { POOL_ADDRESS_2 as POOL, NFPM_ADDRESS as NFPM, GAUGE_ADDRESS_2, INITIAL_POOL2_VALUE, INITIAL_POOL2_WETH_PRICE, INITIAL_POOL2_WETH_SHARE } from "../../lib/config";

export const runtime     = "nodejs";
export const maxDuration = 30;

// Aerodrome CL — wallet 0xac383af8f62a73a6b156ffa86eb2820bd6a3a2f6
const WALLET      = "0xac383af8f62a73a6b156ffa86eb2820bd6a3a2f6";
const walletShort = WALLET.slice(0, 6) + "…" + WALLET.slice(-3);
const USDC       = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const NEW_AERO   = "0x3f5bf3edac59d650d8fdf9657a71f2f904a3a4ee"; // nouveau AERO (protocole fusionné)
const AERO_USDC_POOL_V2 = "0xF634058dC94e6BF8e828E27621320C423bC8B18E"; // AERO/USDC "Basic Volatile" (V2)

const GAUGE_IFACE = new ethers.Interface([
  "function stakedValues(address depositor) view returns (uint256[])",
  // Nouveau gauge (24/10) : earned(account, uint256[] tokenIds) remplace l'ancienne signature
  // earned(account, uint256 tokenId) — même usage par position, juste un tableau à un élément.
  "function earned(address account, uint256[] tokenIds) view returns (uint256)",
]);
const V2_GET_RESERVES_IFACE = new ethers.Interface([
  "function getReserves() view returns (uint256 _reserve0, uint256 _reserve1, uint256 _blockTimestampLast)",
]);

// Prix du nouveau AERO via les réserves du pool AERO/USDC V2 (24/10) — remplace l'ancien
// getAmountsOut sur l'ancien AERO/ancien router, qui ne reflète plus le bon token.
async function getAeroPrice(ethCall) {
  try {
    const resHex = await ethCall(AERO_USDC_POOL_V2, V2_GET_RESERVES_IFACE.encodeFunctionData("getReserves", []));
    const [reserve0, reserve1] = V2_GET_RESERVES_IFACE.decodeFunctionResult("getReserves", resHex);
    // AERO = token0, USDC = token1 sur ce pool (confirmé on-chain).
    return Number(reserve1) / 1e6 / (Number(reserve0) / 1e18);
  } catch (_) { return 0; }
}

const TOKENS = {
  "0x4200000000000000000000000000000000000006": { symbol: "WETH", decimals: 18 },
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": { symbol: "USDC", decimals: 6  },
};

const RPC_URLS = [
  "https://base.drpc.org",
  "https://base-rpc.publicnode.com",
  "https://base.llamarpc.com",
  "https://mainnet.base.org",
];

global._cytPos2Cache = { data: null };

// Ratio WETH de la position (pool + wallet) sur le total — pilote les Règles 2/3 du bot (loop.js :
// ≥95% = trigger bas, ≤5% = trigger haut). Même formule que getGateSnapshotDirect côté bot.
function computeWethRatio(positions, wethWalletUSD, usdcWallet) {
  const pos = positions?.[0];
  if (!pos) return null;
  const wethPoolUsd   = parseFloat(pos.pool?.find(t => t.symbol === 'WETH')?.usd ?? 0) || 0;
  const usdcPoolUsd    = parseFloat(pos.pool?.find(t => t.symbol === 'USDC')?.usd ?? 0) || 0;
  const wethWalletUsd  = parseFloat(wethWalletUSD ?? 0) || 0;
  const usdcWalletUsd  = parseFloat(usdcWallet ?? 0) || 0;
  const totalUsd = wethPoolUsd + usdcPoolUsd + wethWalletUsd + usdcWalletUsd;
  return totalUsd > 0 ? parseFloat(((wethPoolUsd + wethWalletUsd) / totalUsd).toFixed(4)) : null;
}

// ── RPC — un seul nœud sélectionné par requête ────────────────────────────────

function isRetryable(msg) {
  return /rate.?limit|too many|limit exceed|exceed.*capaci|compute unit|temporary internal|overload|usage.?limit|reached.*limit|upgrade|block range|range.*limit|limited to.*range|method.*not.?support|not supported/i.test(msg);
}

async function pickRpc() {
  return new Promise((resolve) => {
    let done = false;
    let pending = RPC_URLS.length;
    for (const url of RPC_URLS) {
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
        signal: AbortSignal.timeout(4000),
      })
        .then(r => r.json())
        .then(json => { if (!done && json.result) { done = true; resolve(url); } })
        .catch(() => {})
        .finally(() => { if (--pending === 0 && !done) resolve(RPC_URLS[0]); });
    }
  });
}

function makeRpc(primaryUrl) {
  const urls = [primaryUrl, ...RPC_URLS.filter(u => u !== primaryUrl)];
  return async (method, params, timeoutMs = 10000) => {
    let lastErr;
    for (const url of urls) {
      try {
        const res  = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        if (!text) { lastErr = new Error("empty response"); continue; }
        const json = JSON.parse(text);
        if (json.error) {
          const msg = json.error.message ?? "";
          if (isRetryable(msg)) { lastErr = new Error(msg); continue; }
          throw new Error(msg);
        }
        return json.result;
      } catch (e) { lastErr = e; }
    }
    throw lastErr ?? new Error("Aucun RPC disponible");
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const M256 = 1n << 256n;
function pad64(n) { return (((BigInt(n) % M256) + M256) % M256).toString(16).padStart(64, "0"); }
function word(h, i) { const s = h.startsWith("0x") ? h.slice(2) : h; return s.slice(i * 64, (i + 1) * 64); }
function toUint(w) { if (!w || w === "0x") return 0n; const s = w.startsWith("0x") ? w.slice(2) : w; return s ? BigInt("0x" + s) : 0n; }
function toInt(w)  { const n = toUint(w); return n >= M256 / 2n ? n - M256 : n; }
function toAddr(w) { return "0x" + w.slice(24).toLowerCase(); }
function mod256(n) { return ((n % M256) + M256) % M256; }

const walletPad  = WALLET.slice(2).toLowerCase().padStart(64, "0");
const walletTopic = "0x000000000000000000000000" + WALLET.slice(2).toLowerCase();
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO_TOPIC     = "0x0000000000000000000000000000000000000000000000000000000000000000";

// ── Découverte des tokenIds ───────────────────────────────────────────────────

// Retourne { tokenIds, gaugeAddr, stakedIds } — gaugeAddr/stakedIds pour les rewards AERO
async function discoverTokenIds(rpc, ethCall) {
  const ids       = new Set();
  let   gaugeAddr = null;
  const stakedIds = [];

  // 0. Positions stakées dans le gauge — en dur (24/10), VOTER.gauges(pool) revert sur le nouveau
  // Voter Aero.
  try {
    gaugeAddr = GAUGE_ADDRESS_2;
    const stakedHex = await ethCall(gaugeAddr, GAUGE_IFACE.encodeFunctionData("stakedValues", [WALLET])).catch(() => null);
    if (stakedHex && stakedHex !== "0x") {
      const [staked] = GAUGE_IFACE.decodeFunctionResult("stakedValues", stakedHex);
      for (const id of staked) {
        const bigId = BigInt(id);
        ids.add(bigId);
        stakedIds.push(bigId);
      }
    }
  } catch (_) {}

  // 1. NFTs dans le wallet (non stakés)
  const countHex = await ethCall(NFPM, "0x70a08231" + walletPad);
  const count    = Number(toUint(countHex));
  if (count > 0) {
    const walletIds = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        ethCall(NFPM, "0x2f745c59" + walletPad + pad64(i)).then(toUint)
      )
    );
    for (const id of walletIds) ids.add(id);
  }

  if (ids.size > 0) return { tokenIds: [...ids], gaugeAddr, stakedIds };

  // 2. Scan des mints vers ce wallet (~5 mois = 5 M blocs)
  const latestHex = await rpc("eth_blockNumber", []);
  const latest    = Number(BigInt(latestHex));
  const from      = "0x" + Math.max(1, latest - 5_000_000).toString(16);

  const logs = await rpc("eth_getLogs", [{
    address: NFPM,
    topics: [TRANSFER_TOPIC, ZERO_TOPIC, walletTopic],
    fromBlock: from,
    toBlock: "latest",
  }], 20000).catch(() => []);

  if (Array.isArray(logs))
    for (const log of logs) ids.add(BigInt(log.topics[3]));

  return { tokenIds: [...ids], gaugeAddr, stakedIds };
}

// ── CL math ───────────────────────────────────────────────────────────────────

function tickToSqrtX96(tick) {
  return BigInt(Math.round(Math.exp(Number(tick) * Math.log(1.0001) / 2) * 2 ** 96));
}

function getAmounts(sqrtP, sqrtA, sqrtB, liq) {
  const Q96 = 1n << 96n;
  if (sqrtP <= sqrtA) return { a0: (liq * Q96 * (sqrtB - sqrtA)) / (sqrtA * sqrtB), a1: 0n };
  if (sqrtP >= sqrtB) return { a0: 0n, a1: (liq * (sqrtB - sqrtA)) / Q96 };
  return {
    a0: (liq * Q96 * (sqrtB - sqrtP)) / (sqrtP * sqrtB),
    a1: (liq * (sqrtP - sqrtA)) / Q96,
  };
}


const sql = neon(process.env.DATABASE_URL);

const POOL_IFACE = new ethers.Interface([
  "function feeGrowthGlobal0X128() view returns (uint256)",
  "function feeGrowthGlobal1X128() view returns (uint256)",
  "function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, int128 stakedLiquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, uint256 rewardGrowthOutsideX128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)",
]);

// ── Calcul d'une position ─────────────────────────────────────────────────────

async function buildPosition(tokenId, ethCall, openData) {
  const posHex = await ethCall(NFPM, "0x99fbab88" + pad64(tokenId));

  const token0Addr    = toAddr(word(posHex, 2));
  const token1Addr    = toAddr(word(posHex, 3));
  const tickLower     = Number(toInt(word(posHex, 5)));
  const tickUpper     = Number(toInt(word(posHex, 6)));
  const liquidity     = toUint(word(posHex, 7));
  const fgInside0Last = toUint(word(posHex, 8));
  const fgInside1Last = toUint(word(posHex, 9));
  const owed0         = toUint(word(posHex, 10));
  const owed1         = toUint(word(posHex, 11));

  if (liquidity === 0n && owed0 === 0n && owed1 === 0n) return null; // position fermée

  const t0 = TOKENS[token0Addr] ?? { symbol: "TK0", decimals: 18 };
  const t1 = TOKENS[token1Addr] ?? { symbol: "TK1", decimals: 6  };

  const [s0Hex] = await Promise.all([
    ethCall(POOL, "0x3850c7bd"),
  ]);

  const sqrtP    = toUint(word(s0Hex, 0));
  const currTick = Number(toInt(word(s0Hex, 1)));

  const { a0, a1 } = getAmounts(sqrtP, tickToSqrtX96(tickLower), tickToSqrtX96(tickUpper), liquidity);

  const bal0 = Number(a0) / 10 ** t0.decimals;
  const bal1 = Number(a1) / 10 ** t1.decimals;
  const inRange = currTick >= tickLower && currTick < tickUpper;

  // Position stakée dans CLGauge Aerodrome : les fees WETH/USDC vont au feesVotingReward
  // (voteurs veAERO), pas à l'LP via NFPM. On n'affiche rien de collectible ici.
  const fee0 = 0;
  const fee1 = 0;

  const ethPrice = Number((sqrtP * sqrtP * 10n ** 12n) / (1n << 192n));
  const usd = (sym, amt) => sym === "WETH" ? amt * ethPrice : amt;

  const poolUsd0 = usd(t0.symbol, bal0);
  const poolUsd1 = usd(t1.symbol, bal1);
  const feeUsd0  = usd(t0.symbol, fee0);
  const feeUsd1  = usd(t1.symbol, fee1);
  const totalPoolUSD = poolUsd0 + poolUsd1;
  const totalFeesUSD = feeUsd0  + feeUsd1;

  const openDate   = openData?.openDate ?? new Date();
  const initialUSD = openData?.initialUSD ?? null;
  const mintDate   = openDate.toLocaleString("fr-FR", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" });

  return {
    protocol: "Aerodrome CL",
    chain: "Base",
    tokenId: tokenId.toString(),
    pair: `${t0.symbol} / ${t1.symbol}`,
    inRange,
    pool: [
      { symbol: t0.symbol, balance: bal0.toFixed(6),  usd: poolUsd0.toFixed(2) },
      { symbol: t1.symbol, balance: bal1.toFixed(2),  usd: poolUsd1.toFixed(2) },
    ],
    fees: [
      { symbol: t0.symbol, balance: fee0.toFixed(6),  usd: feeUsd0.toFixed(2)  },
      { symbol: t1.symbol, balance: fee1.toFixed(2),  usd: feeUsd1.toFixed(2)  },
    ],
    totalPoolUSD:   totalPoolUSD.toFixed(2),
    totalFeesUSD:   totalFeesUSD.toFixed(2),
    totalUSD:       (totalPoolUSD + totalFeesUSD).toFixed(2),
    rangePct:       ((1.0001 ** (tickUpper - tickLower) - 1) * 100).toFixed(1),
    rangeLow:       (1.0001 ** tickLower * 1e12).toFixed(0),
    rangeHigh:      (1.0001 ** tickUpper * 1e12).toFixed(0),
    wethPrice:      ethPrice.toFixed(2),
    mintDate,
    openTimestamp: openDate.getTime(),
    initialUSD,
  };
}

// Blocage après 2 sorties basses consécutives (07/11) : état lu en direct (jamais mis en cache)
// pour l'affichage de la page pools.
async function readLowBlockInfo() {
  try {
    const block     = await kv.get(LOW_BLOCK.KEY).catch(() => null);
    const streakArr = await kv.get(LOW_BLOCK.STREAK_KEY).catch(() => null);
    const now       = Date.now();
    const streak    = Array.isArray(streakArr) ? streakArr.filter(t => Number.isFinite(t) && now - t < LOW_BLOCK.WINDOW_H * 3600000) : [];
    const lowSince  = block ? await getLowSince(block.since ?? 0) : null;
    const lowBlock  = block
      ? { since: block.since ?? null, swapped: block.swapped ?? null, rangePct: await getRecentRangePct(LOW_BLOCK.CALM_MIN), minH: LOW_BLOCK.MIN_H, calmPct: LOW_BLOCK.CALM_PCT, maxH: LOW_BLOCK.MAX_H,
          noNewLowMin: LOW_BLOCK.NO_NEW_LOW_MIN, bouncePct: LOW_BLOCK.BOUNCE_PCT, lowPrice: lowSince ? lowSince.price : null, minSinceLow: lowSince ? Math.round((Date.now() - lowSince.ts) / 60000) : null }
      : null;
    // Multiplicateur de largeur en cours (30/11) : échelle permanente ou absente → x2 ; sinon x3 (stage 0) puis x2.
    const ladder     = await kv.get(LOW_LADDER.KEY).catch(() => null);
    const ladderMult = (!ladder || ladder.perm) ? LOW_LADDER.MUL1 : ((ladder.stage ?? 0) === 0 ? LOW_LADDER.MUL0 : LOW_LADDER.MUL1);
    return { lowBlock, lowStreakAt: streak.length ? Math.max(...streak) : null, lowStreakWindowH: LOW_BLOCK.WINDOW_H, ladderMult };
  } catch (_) {
    return { lowBlock: null, lowStreakAt: null, lowStreakWindowH: LOW_BLOCK.WINDOW_H, ladderMult: null };
  }
}

// Blocage après une sortie haute (24/11) : miroir de readLowBlockInfo ci-dessus.
async function readHighBlockInfo() {
  try {
    const block    = await kv.get(HIGH_BLOCK.KEY).catch(() => null);
    const highSince = block ? await getHighSince(block.since ?? 0) : null;
    const highBlock = block
      ? { since: block.since ?? null, swapped: block.swapped ?? null, stopped: !!block.stopped, stopSwapOk: block.stopSwapOk ?? null, stopPct: HIGH_BLOCK.STOP_PCT, minH: HIGH_BLOCK.MIN_H, maxH: HIGH_BLOCK.MAX_H,
          noNewHighMin: HIGH_BLOCK.NO_NEW_HIGH_MIN, highPrice: highSince ? highSince.price : null, minSinceHigh: highSince ? Math.round((Date.now() - highSince.ts) / 60000) : null }
      : null;
    // Sideline (31/12) : interrupteur + état en cours, affichés sur la page pools.
    const sl = await kv.get(SIDELINE.KEY).catch(() => null);
    const sideline = sl ? { side: sl.side, since: sl.since ?? null, widthPct: sl.widthPct ?? null, lower: sl.tickLowerPrice ?? null, upper: sl.tickUpperPrice ?? null, maxH: SIDELINE.MAX_H } : null;
    return { highBlock, sidelineOn: await isSidelineOn(), sideline };
  } catch (_) {
    return { highBlock: null, sidelineOn: false, sideline: null };
  }
}

// Attente de réouverture pour marché agité (05/12) : spread des 20 derniers prix, même calcul et même
// seuil que la Règle 1 de loop.js. Affiché sur la page pools uniquement quand la position est fermée.
const SPREAD_LIMIT = 1.5;
async function readSpreadInfo() {
  try {
    const recent = await getLastNPrices(20);
    let spreadNow = null;
    if (recent.length >= 10) {
      const minP = Math.min(...recent), maxP = Math.max(...recent);
      spreadNow = parseFloat(((maxP - minP) / ((minP + maxP) / 2) * 100).toFixed(2));
    }
    const pending = await kv.get('p2_pending_reopen').catch(() => null);
    const spreadWait = pending ? { since: pending.since ?? null, highExit: !!pending.highExit } : null;
    return { spreadNow, spreadLimit: SPREAD_LIMIT, spreadWait };
  } catch (_) {
    return { spreadNow: null, spreadLimit: SPREAD_LIMIT, spreadWait: null };
  }
}

// ── Handler ───────────────────────────────────────────────────────────────────

export async function GET() {
  const cached = await readPositionsCache(2);
  if (cached) {
    const edgeStreak = (await kv.get('p2_edge_streak')) ?? { zone: null, count: 0 };
    const hedgeFees  = parseFloat((await kv.get('p2_hedge_fees')) ?? 0) || 0;
    let openingTotal = parseFloat((await kv.get('p2_opening_total')) ?? 0) || null;
    if (!openingTotal) {
      try {
        const rows = await sql`SELECT total_at_open FROM lp_events WHERE COALESCE(pool_num, 2) = 2 AND action2 IS NULL AND total_at_open IS NOT NULL ORDER BY id DESC LIMIT 1`;
        if (rows[0]?.total_at_open) openingTotal = parseFloat(rows[0].total_at_open);
      } catch (_) {}
    }
    const openingLp   = parseFloat((await kv.get('p2_opening_lp')) ?? 0) || null;
    const oorCount    = parseInt(await kv.get('p2_oor_count').catch(() => null)) || 0;
    const oorLow      = !!(await kv.get('p2_oor_low').catch(() => null));
    const liveRange     = await kv.get('p2_live_range').catch(() => null);
    const entryPrice    = liveRange?.entry ? parseFloat(liveRange.entry) : null;
    const lowZoneHits  = await kv.bitcount('p2_low_zone_bits',  0, 1).catch(() => 0);
    const highZoneHits = await kv.bitcount('p2_high_zone_bits', 0, 1).catch(() => 0);
    const wethRatio    = computeWethRatio(cached.positions, cached.wethWalletUSD, cached.usdcWallet);
    const aeroClockResetAt = parseInt(await kv.get('p2_aero_clock_reset_at').catch(() => null)) || null;
    const botPaused        = !!(await kv.get('p2_bot_paused').catch(() => null));
    const lowInfo  = await readLowBlockInfo();
    const highInfo = await readHighBlockInfo();
    // Sans position : prix de l'ETH = dernier prix du cron (plus frais que le cache, et présent même si
    // le cache date d'avant l'ajout du champ ethPrice).
    let ethPriceC = cached.ethPrice ?? null;
    if ((cached.positions?.length ?? 0) === 0) {
      const lp = await getLastNPrices(1);
      if (lp[0] > 0) ethPriceC = lp[0].toFixed(2);
    }
    return Response.json({ ...cached, ethPrice: ethPriceC, edgeStreak, hedgeFees, openingTotal, initialPoolValue: INITIAL_POOL2_VALUE, initialWethPrice: INITIAL_POOL2_WETH_PRICE, initialWethShare: INITIAL_POOL2_WETH_SHARE, openingLp, oorCount, oorLow, entryPrice, lowZoneHits, highZoneHits, wethRatio, aeroClockResetAt, botPaused, ...lowInfo, ...highInfo, ...(await readSpreadInfo()) });
  }

  try {
    // Un seul RPC pour toute la requête → données cohérentes (même bloc)
    const rpcUrl  = await pickRpc();
    const rpc     = makeRpc(rpcUrl);
    const ethCall = (to, data) => rpc("eth_call", [{ to, data }, "latest"]);

    // DB first — évite le scan RPC multi-appels sous rate limit
    let fastTokenId = null;
    try {
      const rows = await sql`
        SELECT token_id FROM lp_events
        WHERE action1 = 'CREATE_OK' AND action2 IS NULL AND token_id IS NOT NULL
          AND COALESCE(pool_num, 2) = 2
        ORDER BY id DESC LIMIT 1
      `;
      if (rows.length > 0 && rows[0].token_id) fastTokenId = BigInt(rows[0].token_id);
    } catch (_) {}

    if (fastTokenId) {
      try {
        const posHex = await ethCall(NFPM, "0x99fbab88" + pad64(fastTokenId));
        const liq = toUint(word(posHex, 7));
        const ow0 = toUint(word(posHex, 10));
        const ow1 = toUint(word(posHex, 11));
        // Seulement si confirmé fermé on-chain on abandonne le tokenId
        if (liq === 0n && ow0 === 0n && ow1 === 0n) fastTokenId = null;
      } catch (e) {
        // "execution reverted" = réponse ferme de la blockchain (le NFT n'existe plus, ex. brûlé par
        // un close+reopen dont la base n'a pas encore la nouvelle ligne CREATE_OK) → on abandonne ce
        // tokenId et on retombe sur la découverte complète, au lieu de s'entêter dessus et de
        // planter plus bas (buildPosition échouerait avec la même erreur). Une vraie panne réseau
        // (timeout, RPC down) ne contient pas "revert" → on garde fastTokenId comme avant.
        if (/revert/i.test(e.message ?? "")) fastTokenId = null;
      }
    }

    let tokenIds, gaugeAddr, stakedIds;
    if (fastTokenId) {
      // Position connue via DB → gauge scan minimal pour les rewards AERO uniquement.
      // Gauge en dur (24/10), VOTER.gauges(pool) revert sur le nouveau Voter Aero.
      tokenIds  = [fastTokenId];
      gaugeAddr = GAUGE_ADDRESS_2;
      stakedIds = [];
      try {
        const stakedHex = await ethCall(gaugeAddr, GAUGE_IFACE.encodeFunctionData("stakedValues", [WALLET])).catch(() => null);
        if (stakedHex && stakedHex !== "0x") {
          const [staked] = GAUGE_IFACE.decodeFunctionResult("stakedValues", stakedHex);
          for (const id of staked) stakedIds.push(BigInt(id));
        }
      } catch (_) {}
    } else {
      ({ tokenIds, gaugeAddr, stakedIds } = await discoverTokenIds(rpc, ethCall));
    }

    if (tokenIds.length === 0) {
      const walletPad = WALLET.slice(2).toLowerCase().padStart(64, "0");
      let usdcWallet = "0.00", wethWallet = "0.00", wethWalletUSD = "0.00";
      try {
        const hex = await ethCall(USDC, "0x70a08231" + walletPad);
        const [raw] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], hex);
        usdcWallet = Number(ethers.formatUnits(raw, 6)).toFixed(2);
      } catch (_) {}
      try {
        const WETH = "0x4200000000000000000000000000000000000006";
        const hex = await ethCall(WETH, "0x70a08231" + walletPad);
        const [raw] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], hex);
        const wethAmt = Number(ethers.formatUnits(raw, 18));
        wethWallet = wethAmt.toFixed(6);
        try {
          const slot0Hex = await ethCall(POOL, "0x3850c7bd");
          const [sqrtPX96] = ethers.AbiCoder.defaultAbiCoder().decode(["uint160"], slot0Hex);
          const wethPriceNum = Number((sqrtPX96 * sqrtPX96 * 10n ** 12n) / (1n << 192n));
          if (wethPriceNum > 0) wethWalletUSD = (wethAmt * wethPriceNum).toFixed(2);
        } catch (_) {}
      } catch (_) {}
      // ETH natif (gas) du wallet — même prix que WETH (1:1 sur Base)
      let ethWallet = "0.000000", ethWalletUSD = "0.00";
      try {
        const raw    = await rpc("eth_getBalance", [WALLET, "latest"]);
        const ethAmt = Number(ethers.formatUnits(BigInt(raw), 18));
        ethWallet = ethAmt.toFixed(6);
        const slot0Hex = await ethCall(POOL, "0x3850c7bd");
        const [sqrtPX96] = ethers.AbiCoder.defaultAbiCoder().decode(["uint160"], slot0Hex);
        const ethPriceNum = Number((sqrtPX96 * sqrtPX96 * 10n ** 12n) / (1n << 192n));
        if (ethPriceNum > 0) ethWalletUSD = (ethAmt * ethPriceNum).toFixed(2);
      } catch (_) {}
      // AERO résiduel (non claim, non position) laissé dans le wallet
      let aeroWallet = "0.000000", aeroWalletUSD = "0.00";
      try {
        const hex = await ethCall(NEW_AERO, "0x70a08231" + walletPad);
        const [raw] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], hex);
        const aeroAmt = Number(ethers.formatUnits(raw, 18));
        aeroWallet = aeroAmt.toFixed(6);
        if (aeroAmt > 0) {
          const aeroPriceNum = await getAeroPrice(ethCall);
          if (aeroPriceNum > 0) aeroWalletUSD = (aeroAmt * aeroPriceNum).toFixed(2);
        }
      } catch (_) {}
      // Prix de l'ETH (pool) pour l'afficher même sans position (12/11).
      let ethPrice = null;
      try {
        const slot0Hex = await ethCall(POOL, "0x3850c7bd");
        const [sqrtPX96] = ethers.AbiCoder.defaultAbiCoder().decode(["uint160"], slot0Hex);
        const pr = Number((sqrtPX96 * sqrtPX96 * 10n ** 12n) / (1n << 192n));
        if (pr > 0) ethPrice = pr.toFixed(2);
      } catch (_) {}
      const data = { positions: [], usdcWallet, wethWallet, wethWalletUSD, ethWallet, ethWalletUSD, aeroWallet, aeroWalletUSD, walletShort, ethPrice };
      global._cytPos2Cache = { data };
      await writePositionsCache(2, data);
      return Response.json({ ...data, ...(await readLowBlockInfo()), ...(await readHighBlockInfo()), ...(await readSpreadInfo()) });
    }

    // Rewards AERO en attente pour les positions stakées
    const aeroUsdById = {};
    const aeroBalById = {};
    if (gaugeAddr && stakedIds.length > 0) {
      const aeroPrice = await getAeroPrice(ethCall);
      await Promise.allSettled(stakedIds.map(async (tokenId) => {
        try {
          const hex = await ethCall(gaugeAddr, GAUGE_IFACE.encodeFunctionData("earned", [WALLET, [tokenId]]));
          const [earned] = GAUGE_IFACE.decodeFunctionResult("earned", hex);
          const aeroAmt = Number(earned) / 1e18;
          aeroUsdById[tokenId.toString()] = aeroAmt * aeroPrice;
          aeroBalById[tokenId.toString()] = aeroAmt;
        } catch (_) {}
      }));
    }

    // Dates et montants initiaux depuis lp_events
    const openDataByTokenId = {};
    try {
      const rows = await sql`
        SELECT DISTINCT ON (token_id) token_id, created_at, usdc_placed
        FROM lp_events
        WHERE action1 = 'CREATE_OK' AND token_id = ANY(${tokenIds.map(id => id.toString())})
        ORDER BY token_id, created_at ASC
      `;
      for (const row of rows) {
        openDataByTokenId[row.token_id] = {
          openDate:   new Date(row.created_at),
          initialUSD: row.usdc_placed ? parseFloat(row.usdc_placed) : null,
        };
      }
    } catch (_) {}

    let lastCollectTimestamp = null;
    try {
      const collectRows = await sql`
        SELECT created_at FROM lp_events
        WHERE action1 = 'FEE_COLLECT' AND action2 IS NULL AND COALESCE(pool_num, 2) = 2
        ORDER BY created_at DESC LIMIT 1
      `;
      if (collectRows.length > 0) lastCollectTimestamp = new Date(collectRows[0].created_at).getTime();
    } catch (_) {}

    const stakedIdSet = new Set(stakedIds.map((id) => id.toString()));
    const results = await Promise.allSettled(tokenIds.map((id) => buildPosition(id, ethCall, openDataByTokenId[id.toString()])));
    const positions = results
      .filter((r) => r.status === "fulfilled" && r.value !== null)
      .map((r) => {
        const pos         = r.value;
        const aeroUSD     = aeroUsdById[pos.tokenId] ?? 0;
        const aeroBal     = aeroBalById[pos.tokenId] ?? 0;
        const feesNum     = parseFloat(pos.totalFeesUSD);
        const totalRevUSD = feesNum + aeroUSD;
        return {
          ...pos,
          aeroRevenueUSD:       aeroUSD.toFixed(2),
          aeroBalance:          aeroBal > 0 ? aeroBal.toFixed(2) : "",
          totalRevenueUSD:      totalRevUSD.toFixed(2),
          lastCollectTimestamp,
          isStaked:             stakedIdSet.has(pos.tokenId),
        };
      });

    // Si toutes les buildPosition ont échoué (RPC) → ne pas empoisonner le cache
    if (results.length > 0 && results.every(r => r.status === "rejected"))
      throw new Error(results[0].reason?.message ?? "RPC indisponible");

    // Solde USDC + WETH non utilisé dans le wallet
    let usdcWallet = "0.00";
    let wethWallet = "0.00";
    try {
      const hex = await ethCall(USDC, "0x70a08231" + WALLET.slice(2).padStart(64, "0"));
      const [raw] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], hex);
      usdcWallet = Number(ethers.formatUnits(raw, 6)).toFixed(2);
    } catch (_) {}
    let wethWalletUSD = "0.00";
    try {
      const WETH = "0x4200000000000000000000000000000000000006";
      const hex = await ethCall(WETH, "0x70a08231" + WALLET.slice(2).padStart(64, "0"));
      const [raw] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], hex);
      const wethAmt = Number(ethers.formatUnits(raw, 18));
      wethWallet = wethAmt.toFixed(6);
      let wethPriceNum = parseFloat(positions[0]?.wethPrice ?? "0");
      if (wethPriceNum === 0) {
        try {
          const slot0Hex = await ethCall(POOL, "0x3850c7bd");
          const [sqrtPX96] = ethers.AbiCoder.defaultAbiCoder().decode(["uint160"], slot0Hex);
          wethPriceNum = Number((sqrtPX96 * sqrtPX96 * 10n ** 12n) / (1n << 192n));
        } catch (_) {}
      }
      if (wethPriceNum > 0) wethWalletUSD = (wethAmt * wethPriceNum).toFixed(2);
    } catch (_) {}

    // ETH natif (gas) du wallet — même prix que WETH (1:1 sur Base)
    let ethWallet = "0.000000";
    let ethWalletUSD = "0.00";
    try {
      const raw    = await rpc("eth_getBalance", [WALLET, "latest"]);
      const ethAmt = Number(ethers.formatUnits(BigInt(raw), 18));
      ethWallet = ethAmt.toFixed(6);
      let ethPriceNum = parseFloat(positions[0]?.wethPrice ?? "0");
      if (ethPriceNum === 0) {
        try {
          const slot0Hex = await ethCall(POOL, "0x3850c7bd");
          const [sqrtPX96] = ethers.AbiCoder.defaultAbiCoder().decode(["uint160"], slot0Hex);
          ethPriceNum = Number((sqrtPX96 * sqrtPX96 * 10n ** 12n) / (1n << 192n));
        } catch (_) {}
      }
      if (ethPriceNum > 0) ethWalletUSD = (ethAmt * ethPriceNum).toFixed(2);
    } catch (_) {}

    // AERO résiduel (non claim, non position) laissé dans le wallet
    let aeroWallet = "0.000000";
    let aeroWalletUSD = "0.00";
    try {
      const hex = await ethCall(NEW_AERO, "0x70a08231" + WALLET.slice(2).padStart(64, "0"));
      const [raw] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], hex);
      const aeroAmt = Number(ethers.formatUnits(raw, 18));
      aeroWallet = aeroAmt.toFixed(6);
      if (aeroAmt > 0) {
        const aeroPriceNum = await getAeroPrice(ethCall);
        if (aeroPriceNum > 0) aeroWalletUSD = (aeroAmt * aeroPriceNum).toFixed(2);
      }
    } catch (_) {}

    // Range percentile 5%–95% sur les 24h dernières
    let percentileRangePct = null;
    try {
      const pct = await getPercentileRange();
      if (pct && pct.cnt >= 10 && pct.p05 > 0)
        percentileRangePct = parseFloat(((pct.p95 - pct.p05) / pct.p05 * 100).toFixed(2));
    } catch (_) {}

    // Historique des envois vers DESTINATION_WALLET
    let transferHistory = [];
    try {
      const tRows = await sql`
        SELECT created_at, amount_usdc, source, tx_hash
        FROM dest_transfers
        WHERE COALESCE(pool_num, 2) = 2
        ORDER BY created_at DESC
        LIMIT 20
      `;
      transferHistory = tRows.map(r => ({
        date:   new Date(r.created_at).toLocaleString("fr-FR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" }),
        amount: parseFloat(r.amount_usdc).toFixed(2),
        source: r.source,
        txHash: r.tx_hash,
      }));
    } catch (_) {}

    const lastCronAt  = await getLastCronAt();
    const edgeStreak  = (await kv.get('p2_edge_streak')) ?? { zone: null, count: 0 };

    if (positions.length > 0 && positions[0].rangeLow && positions[0].rangeHigh) {
      const existingRange = await kv.get('p2_live_range').catch(() => null);
      // Préserve entry déjà stocké — un writeP2Range sans cette valeur l'efface silencieusement
      // (kv.set remplace tout l'objet) à chaque simple rafraîchissement de la page.
      await writeP2Range(
        positions[0].rangeLow, positions[0].rangeHigh,
        existingRange?.entry ? parseFloat(existingRange.entry) : null,
      );
    }

    const hedgeFees  = parseFloat((await kv.get('p2_hedge_fees')) ?? 0) || 0;
    let openingTotal = parseFloat((await kv.get('p2_opening_total')) ?? 0) || null;
    if (!openingTotal) {
      try {
        const rows = await sql`SELECT total_at_open FROM lp_events WHERE COALESCE(pool_num, 2) = 2 AND action2 IS NULL AND total_at_open IS NOT NULL ORDER BY id DESC LIMIT 1`;
        if (rows[0]?.total_at_open) openingTotal = parseFloat(rows[0].total_at_open);
      } catch (_) {}
    }
    const openingLp   = parseFloat((await kv.get('p2_opening_lp')) ?? 0) || null;
    const oorCount    = parseInt(await kv.get('p2_oor_count').catch(() => null)) || 0;
    const oorLow      = !!(await kv.get('p2_oor_low').catch(() => null));
    const liveRange     = await kv.get('p2_live_range').catch(() => null);
    const entryPrice    = liveRange?.entry ? parseFloat(liveRange.entry) : null;
    const lowZoneHits  = await kv.bitcount('p2_low_zone_bits',  0, 1).catch(() => 0);
    const highZoneHits = await kv.bitcount('p2_high_zone_bits', 0, 1).catch(() => 0);
    const wethRatio    = computeWethRatio(positions, wethWalletUSD, usdcWallet);
    // Dernier retrait d'AERO sans fermeture (distribution 6h) — point de départ du %/mois affiché,
    // au lieu de l'ouverture de position si ce retrait est plus récent (voir profile/page.js).
    const aeroClockResetAt = parseInt(await kv.get('p2_aero_clock_reset_at').catch(() => null)) || null;
    const botPaused        = !!(await kv.get('p2_bot_paused').catch(() => null));
    const data = { positions, usdcWallet, wethWallet, wethWalletUSD, ethWallet, ethWalletUSD, aeroWallet, aeroWalletUSD, percentileRangePct, transferHistory, lastCronAt, edgeStreak, walletShort, hedgeFees, openingTotal, initialPoolValue: INITIAL_POOL2_VALUE, initialWethPrice: INITIAL_POOL2_WETH_PRICE, initialWethShare: INITIAL_POOL2_WETH_SHARE, openingLp, oorCount, oorLow, entryPrice, lowZoneHits, highZoneHits, wethRatio, aeroClockResetAt, botPaused };
    global._cytPos2Cache = { data };
    await writePositionsCache(2, data);
    return Response.json({ ...data, ...(await readLowBlockInfo()), ...(await readHighBlockInfo()), ...(await readSpreadInfo()) });

  } catch (err) {
    if (global._cytPos2Cache.data) return Response.json(global._cytPos2Cache.data);
    return Response.json({ error: err.message }, { status: 500 });
  }
}

import { ethers } from "ethers";
import { neon }   from "@neondatabase/serverless";
import { kv }     from "@vercel/kv";
import { writeLpState, writeErrorState } from "../../lib/cronKv";
import { getPoolAddress, getGaugeAddress } from "../../lib/config";
import { isAuthorized, unauthorizedResponse } from "../../lib/apiAuth";
import { safeSend, isAmbiguousSend } from "../../lib/safeSend";

export const runtime     = "nodejs";
export const maxDuration = 300;

const sql = neon(process.env.DATABASE_URL);

async function logEvent(fields) {
  try {
    await sql`INSERT INTO lp_events
      (action1, action2, usdc_placed, range_min, range_max, range_pct, usdc_remaining, token_id, error_msg, usdc_on_close, pool_num, weth, usdc, type, weth_price, weth_placed_hl)
      VALUES (${fields.action1}, ${fields.action2 ?? null}, ${fields.usdc_placed ?? null}, ${fields.range_min ?? null},
              ${fields.range_max ?? null}, ${fields.range_pct ?? null},
              ${fields.usdc_remaining ?? null}, ${fields.token_id ?? null}, ${fields.error_msg ?? null},
              ${fields.usdc_on_close ?? null}, ${fields.pool_num ?? null},
              ${fields.weth ?? null}, ${fields.usdc ?? null}, ${fields.type ?? null},
              ${fields.weth_price ?? null}, ${fields.weth_placed_hl ?? null})`;
  } catch (_) {}
}

async function sendErrorEmail(subject, body) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return;
  try {
    await fetch("https://api.resend.com/emails", {
      method:  "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body:    JSON.stringify({
        from:    "onboarding@resend.dev",
        to:      "sylvain.fady@gmail.com",
        subject,
        html:    `<pre style="font-family:monospace">${body}</pre>`,
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (_) {}
}

// Migration Aerodrome → Aero (24/10) : NFPM/FACTORY_NEW ci-dessous sont les anciens (Aerodrome
// legacy) — conservés en commentaire pour mémoire, plus utilisés. Un seul NFPM maintenant, le
// nouveau du protocole fusionné (confirmé : nfpm.factory() pointe vers la factory de POOL_ADDRESS_2).
const NFPM_ADDRESS = "0x4857DB576eE0e45F10525eC59527BfD10beeC60b";
// const NFPM        = "0x827922686190790b37229fd06084350E74485b72"; // ancien (Aerodrome Initial)
// const NFPM_NEW    = "0xe1f8cd9ac4e4a65f54f38a5cdafca44f6dd68b53"; // ancien (Aerodrome Gauges V3)
// const FACTORY_NEW = "0xf8f2eb4940cfe7d13603dddd87f123820fc061ef"; // ancienne factory CL
const WETH        = "0x4200000000000000000000000000000000000006";
const USDC        = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const NEW_AERO    = "0x3f5bf3edac59d650d8fdf9657a71f2f904a3a4ee"; // nouveau AERO (protocole fusionné)
const AERO_USDC_POOL_V2 = "0xF634058dC94e6BF8e828E27621320C423bC8B18E"; // AERO/USDC "Basic Volatile" (V2)
const VOTER       = "0x382409fad8503FbCdbB27A4211551fa03e884078"; // Voter du protocole fusionné Aero (24/10)
const METAROUTER  = "0x0fEf9e88A7b76BCDBF451780C6774FE32965Ee98";

function optimalWethFraction(price, minPrice, maxPrice) {
  if (price <= minPrice) return 1;
  if (price >= maxPrice) return 0;
  const sqrtP  = Math.sqrt(price);
  const sqrtPa = Math.sqrt(minPrice);
  const sqrtPb = Math.sqrt(maxPrice);
  const val0 = sqrtP - price / sqrtPb;
  const val1 = sqrtP - sqrtPa;
  if (val0 + val1 <= 0) return 0.5;
  return val0 / (val0 + val1);
}

// Trouve le centre du range tel que optimalWethFraction(P, C/(1+h), C*(1+h)) = targetRatio
function findCenterForRatio(targetRatio, P, halfFrac) {
  const h = halfFrac;
  if (targetRatio >= 1) return P * (1 + h);
  if (targetRatio <= 0) return P / (1 + h);
  let lo = P / (1 + h) * 1.0001;
  let hi = P * (1 + h) * 0.9999;
  for (let i = 0; i < 60; i++) {
    const C = Math.sqrt(lo * hi);
    const r = optimalWethFraction(P, C / (1 + h), C * (1 + h));
    if (r < targetRatio) lo = C;
    else hi = C;
  }
  return Math.sqrt(lo * hi);
}

const RPC_URLS = [
  process.env.ALCHEMY_RPC_URL,
  "https://base.drpc.org",
  "https://base-rpc.publicnode.com",
  "https://base.llamarpc.com",
  "https://mainnet.base.org",
].filter(Boolean);

const ERC20_IFACE = new ethers.Interface([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

// "replacement fee too low" = tx pendante avec même nonce → retry avec gas +25%
// Nonce suivi en mémoire sur l'instance wallet (une par requête), pour toute la durée de
// l'exécution — jamais rerequêté au RPC entre deux envois séquentiels différents (évite une course
// de propagation entre deux appels sendTx, cf. incident du 02/10 dans closePositions).
// Garanti sans doublon (29/10) : voir lib/safeSend.js. L'ancienne version recalculait le nonce sur
// "nonce too low" et renvoyait, ce qui pouvait dupliquer une tx déjà passée.
const sendTx = safeSend;

// tx.wait() échoue souvent sur Base RPCs même quand la tx réussit → fallback par polling
async function waitForTx(provider, tx) {
  try {
    const r = await tx.wait();
    if (r?.status === 0) throw new Error("reverted");
    return r;
  } catch (_) {
    for (let i = 0; i < 30; i++) {
      await new Promise(res => setTimeout(res, 2000));
      for (const url of RPC_URLS) {
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [tx.hash] }),
            signal: AbortSignal.timeout(6000),
          });
          const json = await res.json();
          if (json.result) {
            if (json.result.status === "0x0") throw new Error(`revert on-chain (hash=${tx.hash})`);
            return json.result;
          }
        } catch (e) {
          if (e.message?.startsWith("revert on-chain")) throw e;
        }
      }
    }
    throw new Error(`timeout confirmation tx ${tx.hash}`);
  }
}

async function ensureAllowance(wallet, provider, token, spender, amount) {
  try {
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 5000));
    const data    = ERC20_IFACE.encodeFunctionData("allowance", [wallet.address, spender]);
    const hex     = await Promise.race([provider.call({ to: token, data }), timeout]);
    const [current] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], hex);
    if (current >= amount) return null; // déjà approuvé, pas de tx
  } catch (_) {
    // timeout ou erreur RPC → on envoie l'approve quand même
  }
  const tx = await sendTx(wallet, {
    to: token,
    data: ERC20_IFACE.encodeFunctionData("approve", [spender, ethers.MaxUint256]),
  });
  await waitForTx(provider, tx);
  return tx.hash;
}

// Migration Aero (24/10) : swap WETH⇄USDC sur notre pool CL via le Metarouter — remplace les appels
// l'ancien V2_ROUTER pour tout ce qui concerne WETH/USDC et AERO/USDC. Même structure SwapExactInParams
// confirmée le 22/10 en décodant une vraie transaction (voir loop.js / project_aero_migration.md).
const METAROUTER_IFACE = new ethers.Interface(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const SWAP_EXACT_IN_PARAMS_TYPE = "tuple(address[] pools, address tokenIn, tuple(uint8 mode, uint256 value) amountIn, bool payerIsUser, uint256 minAmountOut, address recipient)";
const CMD_CL_SWAP_EXACT_IN = 0x00;
const CMD_V2_SWAP_EXACT_IN = 0x08;
async function metarouterSwapExactIn({ pool, tokenIn, amountInRaw, minAmountOutRaw, wallet, commandByte = CMD_CL_SWAP_EXACT_IN }) {
  const params = {
    pools: [pool], tokenIn,
    amountIn: { mode: 0, value: amountInRaw },
    payerIsUser: true,
    minAmountOut: minAmountOutRaw,
    recipient: wallet.address,
  };
  const input0 = ethers.AbiCoder.defaultAbiCoder().encode([SWAP_EXACT_IN_PARAMS_TYPE], [params]);
  // Deadline ≥ ~50min requis par le Metarouter (confirmé par dichotomie le 25/10), pas les 10min
  // qu'on utilisait — voir même correctif dans loop.js.
  const data = METAROUTER_IFACE.encodeFunctionData("execute", [
    ethers.hexlify(new Uint8Array([commandByte])), [input0], Math.floor(Date.now() / 1000) + 3600,
  ]);
  // Gas limit = estimation ×2 (29/10) : avec l'estimation exacte, le module anti-MEV du pool CL
  // revertait en "IG" (gas insuffisant) — cause des échecs répétés du swap correctif. Voir même
  // correctif dans loop.js. L'estimation sert aussi de simulation gratuite avant l'envoi.
  const est = await wallet.provider.estimateGas({ to: METAROUTER, from: wallet.address, data });
  return sendTx(wallet, { to: METAROUTER, data, gasLimit: est * 2n });
}

const NFPM_IFACE = new ethers.Interface([
  "function mint((address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline, uint160 sqrtPriceX96) params) returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function approve(address to, uint256 tokenId)",
  "function setApprovalForAll(address operator, bool approved)",
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function ownerOf(uint256 tokenId) view returns (address)",
]);

const GAUGE_IFACE = new ethers.Interface([
  "function deposit(uint256 tokenId)",
  "function deposit(uint256 tokenId, uint256 tokenVeloPair)",
]);

const VOTER_IFACE = new ethers.Interface([
  "function gauges(address pool) view returns (address)",
]);

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

// token0=WETH (18 dec), token1=USDC (6 dec) → rawPrice = humanPrice × 10^(6−18)
const DECIMAL_ADJUSTMENT = 6 - 18;

function priceToTick(price) {
  const rawPrice = price * Math.pow(10, DECIMAL_ADJUSTMENT);
  return Math.floor(Math.log(rawPrice) / Math.log(1.0001));
}

function roundTickFloor(tick, spacing) {
  return Math.floor(tick / spacing) * spacing;
}

function roundTickCeil(tick, spacing) {
  return Math.ceil(tick / spacing) * spacing;
}

// Prix USDC/WETH à partir du tick exact (inverse de priceToTick)
function tickToPrice(tick) {
  return Math.pow(1.0001, tick) * Math.pow(10, -DECIMAL_ADJUSTMENT);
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
        .then(j => { if (!done && j.result) { done = true; resolve(url); } })
        .catch(() => {})
        .finally(() => { if (--pending === 0 && !done) resolve(RPC_URLS[0]); });
    }
  });
}

export async function POST(req) {
  if (!isAuthorized(req)) return unauthorizedResponse();
  const { amountUSDC, minPrice, maxPrice, currentPrice, targetRatio, poolNum, caseNum, exactBounds, weth_placed_hl, sideline } = await req.json();
  if (!amountUSDC || !minPrice || !maxPrice || !currentPrice)
    return Response.json({ error: "Paramètres manquants" }, { status: 400 });

  let mintedTokenId = null; // hoissé pour être accessible dans le catch

  try {
    const privateKey = poolNum === 3 ? process.env.PRIVATE_KEY_3 : process.env.PRIVATE_KEY;
    if (!privateKey) return Response.json({ error: `PRIVATE_KEY${poolNum === 3 ? "_3" : ""} manquant dans .env.local` }, { status: 500 });

    const rpcUrl   = await pickRpc();
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    // Retry sur erreurs transitoires RPC (ex: "Temporary internal error. Please retry")
    const _rawSend = provider.send.bind(provider);
    provider.send = async function(method, params) {
      for (let i = 0; i < 3; i++) {
        try { return await _rawSend(method, params); } catch (e) {
          const msg = e?.message ?? String(e);
          if (i < 2 && (msg.includes("Temporary internal error") || msg.includes("Please retry")))
            { await new Promise(r => setTimeout(r, 1500 * (i + 1))); continue; }
          throw e;
        }
      }
    };
    const wallet   = new ethers.Wallet(privateKey, provider);
    const POOL     = getPoolAddress(poolNum ?? 2);

    // Un seul NFPM depuis la migration Aero (24/10) — plus besoin de sélection dynamique entre
    // deux générations Aerodrome, il n'y en a plus qu'une.
    const nfpm = NFPM_ADDRESS;

    // 1. tickSpacing + prix réel du pool (slot0)
    const tsRaw = await provider.call({ to: POOL, data: "0xd0c93a7c" });
    const tickSpacing = Number(ethers.toBigInt(tsRaw));

    // Prix on-chain depuis sqrtPriceX96 — plus précis que le feed UI, critique pour les ranges serrés
    let poolPrice = currentPrice;
    try {
      const slot0Hex = await provider.call({ to: POOL, data: "0x3850c7bd" }); // slot0()
      const sqrtPriceX96 = ethers.AbiCoder.defaultAbiCoder().decode(["uint160"], slot0Hex)[0];
      // sqrtPrice = sqrtPriceX96 / 2^96 ; price_raw = sqrtPrice^2 ; human = price_raw * 10^12
      const sqrtP = Number(sqrtPriceX96) / Number(2n ** 96n);
      poolPrice = sqrtP * sqrtP * 1e12;
    } catch (_) { /* fallback au prix UI */ }

    // 2. Calcul des bornes
    // exactBounds=true : utilise minPrice/maxPrice directement (bornes alignées HL)
    // sinon : re-centrer sur le prix pool réel pour optimiser le ratio LP
    const halfFrac = Math.sqrt(maxPrice / minPrice) - 1;
    let effectiveRatio = targetRatio ?? 0.5;
    let serverMin, serverMax;
    if (exactBounds) {
      serverMin = minPrice;
      serverMax = maxPrice;
    } else {
      let serverCenter = findCenterForRatio(effectiveRatio, poolPrice, halfFrac);
      if (poolPrice < serverCenter / (1 + halfFrac)) {
        effectiveRatio = 0.5;
        serverCenter   = findCenterForRatio(0.5, poolPrice, halfFrac);
      }
      serverMin = serverCenter / (1 + halfFrac);
      serverMax = serverCenter * (1 + halfFrac);
    }

    const rawLower   = priceToTick(serverMin);
    const rawUpper   = priceToTick(serverMax);
    const targetWidth = rawUpper - rawLower;
    const widthScale  = Math.sqrt(serverMin * serverMax) / Math.max(1, targetWidth) / 10;
    // Largeur arrondie au multiple de tickSpacing le plus proche — contrainte prioritaire
    const roundedTargetWidth = Math.round(targetWidth / tickSpacing) * tickSpacing || tickSpacing;
    // Score : largeur contrainte en premier, puis ratio LP réel
    const pairScore = (lo, hi) => {
      if (Math.abs((hi - lo) - roundedTargetWidth) > tickSpacing / 2) return Infinity;
      const lp = tickToPrice(lo);
      const hp = tickToPrice(hi);
      const r  = optimalWethFraction(poolPrice, lp, hp);
      return Math.abs(r - effectiveRatio) * 1000 + Math.abs(hi - lo - targetWidth) * widthScale;
    };

    let tickLower = roundTickFloor(rawLower, tickSpacing);
    let tickUpper = roundTickCeil(rawUpper, tickSpacing);
    let bestScore = pairScore(tickLower, tickUpper);

    for (const [lo, hi] of [
      [roundTickCeil(rawLower,  tickSpacing), roundTickCeil(rawUpper,  tickSpacing)],
      [roundTickFloor(rawLower, tickSpacing), roundTickFloor(rawUpper, tickSpacing)],
      [roundTickCeil(rawLower,  tickSpacing), roundTickFloor(rawUpper, tickSpacing)],
    ]) {
      if (lo >= hi) continue;
      const s = pairScore(lo, hi);
      if (s < bestScore) { bestScore = s; tickLower = lo; tickUpper = hi; }
    }

    // Fallback si aucune paire ne respecte la contrainte de largeur
    if (bestScore === Infinity) {
      tickLower = roundTickFloor(rawLower, tickSpacing);
      tickUpper = roundTickCeil(rawUpper, tickSpacing);
    }

    // Pour les ranges étroits (2 ou 4 tick spacings) avec ratio ~50/50 :
    // le système de score est inefficace (trop peu de configurations possibles) →
    // centrer directement sur le tick courant arrondi au spacing le plus proche.
    // Ignoré si exactBounds=true (les bornes doivent rester fixes).
    const numSpacings = Math.round(roundedTargetWidth / tickSpacing);
    if (!exactBounds && numSpacings >= 2 && numSpacings <= 4 && numSpacings % 2 === 0 && Math.abs(effectiveRatio - 0.5) < 0.1) {
      const halfWidth   = (numSpacings / 2) * tickSpacing;
      const poolTick    = priceToTick(poolPrice);
      const nearestTick = Math.round(poolTick / tickSpacing) * tickSpacing;
      tickLower = nearestTick - halfWidth;
      tickUpper = nearestTick + halfWidth;
    }

    // Sideline (31/12) : range d'un seul côté, collé au prix. 'weth' = range ENTIÈREMENT au-dessus du prix
    // (100 % WETH, vendu en USDC si le prix monte) ; 'usdc' = range ENTIÈREMENT en dessous (100 % USDC,
    // converti en WETH si le prix baisse). Largeur = celle du range demandé, arrondie au tickSpacing.
    if (sideline === 'weth' || sideline === 'usdc') {
      const width    = Math.max(tickSpacing, Math.round((priceToTick(maxPrice) - priceToTick(minPrice)) / tickSpacing) * tickSpacing);
      const poolTick = priceToTick(poolPrice);
      if (sideline === 'weth') {
        tickLower = roundTickCeil(poolTick, tickSpacing);
        while (tickToPrice(tickLower) < poolPrice) tickLower += tickSpacing;
        tickUpper = tickLower + width;
      } else {
        tickUpper = roundTickFloor(poolTick, tickSpacing);
        while (tickToPrice(tickUpper) > poolPrice) tickUpper -= tickSpacing;
        tickLower = tickUpper - width;
      }
    }

    if (tickLower >= tickUpper)
      return Response.json({ error: `Range invalide : tickLower(${tickLower}) >= tickUpper(${tickUpper}) — élargis la fourchette de prix` }, { status: 400 });

    // 3. Adresse du gauge — en dur (24/10), VOTER.gauges(pool) revert sur le nouveau Voter Aero.
    const gaugeAddr = getGaugeAddress(poolNum ?? 2);
    if (!gaugeAddr || gaugeAddr === ethers.ZeroAddress)
      return Response.json({ error: "Gauge introuvable pour ce pool" }, { status: 500 });

    const freshDeadline = () => Math.floor(Date.now() / 1000) + 600;

    // 3b. CAS 3 — sweep AERO résiduel → USDC (en cas d'échec du swap dans closePositions)
    if (caseNum === 3) {
      try {
        const aeroBalRaw = await (async () => {
          for (const url of RPC_URLS) {
            try {
              const res  = await fetch(url, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: NEW_AERO, data: ERC20_IFACE.encodeFunctionData("balanceOf", [wallet.address]) }, "latest"] }),
                signal: AbortSignal.timeout(6000),
              });
              const json = await res.json();
              if (json.result && json.result !== "0x")
                return ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], json.result)[0];
            } catch (_) {}
          }
          return 0n;
        })();
        if (aeroBalRaw >= ethers.parseUnits("0.01", 18)) {
          const txAppAero = await sendTx(wallet, { to: NEW_AERO, data: ERC20_IFACE.encodeFunctionData("approve", [METAROUTER, ethers.MaxUint256]) });
          await waitForTx(provider, txAppAero);
          const txAero = await metarouterSwapExactIn({
            pool: AERO_USDC_POOL_V2, tokenIn: NEW_AERO, amountInRaw: aeroBalRaw, minAmountOutRaw: 0n,
            wallet, commandByte: CMD_V2_SWAP_EXACT_IN,
          });
          await waitForTx(provider, txAero);
          await new Promise(r => setTimeout(r, 2000));
        }
      } catch (_) {}
    }

    // 4. Lire les soldes réels avant swap
    const readBal = async (token) => {
      for (const url of RPC_URLS) {
        try {
          const res  = await fetch(url, {
            method:  "POST",
            headers: { "Content-Type": "application/json" },
            body:    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: token, data: ERC20_IFACE.encodeFunctionData("balanceOf", [wallet.address]) }, "latest"] }),
            signal:  AbortSignal.timeout(6000),
          });
          const json = await res.json();
          if (json.result && json.result !== "0x")
            return ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], json.result)[0];
        } catch (_) {}
      }
      throw new Error(`balanceOf(${token}) échoué sur tous les RPCs`);
    };

    let usdcBalBefore, wethBalBefore;
    try {
      usdcBalBefore = await readBal(USDC);
      wethBalBefore = await readBal(WETH);
    } catch (e) { throw new Error(`[étape 4 – lecture soldes] ${e.shortMessage ?? e.message}`); }

    // Budget total disponible = USDC + valeur du WETH déjà en wallet
    const wethValueUsdc = Number(ethers.formatUnits(wethBalBefore, 18)) * poolPrice;
    const usdcAvailable = Number(ethers.formatUnits(usdcBalBefore, 6));
    const totalAvailable = usdcAvailable + wethValueUsdc;

    if (totalAvailable < 1)
      return Response.json({ error: `Solde insuffisant : ${usdcAvailable.toFixed(2)} USDC + ${wethValueUsdc.toFixed(2)}$ de WETH` }, { status: 400 });

    // Budget effectif plafonné à ce qu'on a
    const totalBudget       = Math.min(amountUSDC, totalAvailable);
    // Utiliser les prix des ticks réels (après arrondi) et non les prix user — évite le désalignement ratio
    const tickLowerPrice    = tickToPrice(tickLower);
    const tickUpperPrice    = tickToPrice(tickUpper);
    // Utiliser les prix des ticks arrondis réels — garantit que le swap correspond exactement
    // à ce que le LP consomme, évitant tout reliquat WETH ou USDC après le mint.
    const swapRatio = optimalWethFraction(poolPrice, tickLowerPrice, tickUpperPrice);
    const targetWethValue   = totalBudget * swapRatio; // valeur WETH cible en $

    // Swap seulement le manque de WETH — si on en a déjà assez, on ne swap pas
    const wethDeficitUsdc = Math.max(0, targetWethValue - wethValueUsdc);
    const usdcToSwap = wethDeficitUsdc > 0.01
      ? ethers.parseUnits(String(Math.min(wethDeficitUsdc, usdcAvailable).toFixed(6)), 6)
      : 0n;

    // Swap WETH → USDC si on en a trop (ex : cas 1, position clôturée sous range = 100% WETH)
    const wethExcessUsdc = Math.max(0, wethValueUsdc - targetWethValue);
    const wethToSell = usdcToSwap === 0n && wethExcessUsdc > 1
      ? ethers.parseUnits(
          String(Math.min(wethExcessUsdc / poolPrice, Number(ethers.formatUnits(wethBalBefore, 18))).toFixed(18)), 18
        )
      : 0n;

    // 5. Approve token entrant → Metarouter selon le sens du swap
    if (usdcToSwap > 0n) {
      try {
        await ensureAllowance(wallet, provider, USDC, METAROUTER, usdcToSwap);
      } catch (e) { throw new Error(`[étape 5 – approve USDC→Router] ${e.shortMessage ?? e.message}`); }
    }
    if (wethToSell > 0n) {
      try {
        await ensureAllowance(wallet, provider, WETH, METAROUTER, wethToSell);
      } catch (e) { throw new Error(`[étape 5b – approve WETH→Router] ${e.shortMessage ?? e.message}`); }
    }

    // 6. Swap via le Metarouter (pool CL WETH/USDC du nouveau protocole Aero)
    let txSwapHash = null;
    let swapCorrectionWarning = null;
    if (usdcToSwap > 0n) {
      let lastErr = null;
      for (const slipPct of [990n, 980n, 970n]) {
        const minOut = usdcToSwap * (10n ** 12n) / BigInt(Math.round(poolPrice)) * slipPct / 1000n;
        try {
          const txSwap = await metarouterSwapExactIn({ pool: POOL, tokenIn: USDC, amountInRaw: usdcToSwap, minAmountOutRaw: minOut, wallet });
          txSwapHash = txSwap.hash;
          await waitForTx(provider, txSwap);
          await new Promise(r => setTimeout(r, 4000));
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e.shortMessage ?? e.message;
          // Envoi ou confirmation incertains : le swap est peut-être passé, jamais de palier suivant.
          if (isAmbiguousSend(e) || /timeout confirmation/.test(e.message ?? "")) break;
        }
      }
      // Echec des 3 tentatives (ex: price impact, RPC transitoire) — le mint utilisera les soldes
      // réels (non corrigés) juste après, donnant une position plus petite que prévu plutôt que de
      // bloquer la réouverture. On garde une trace explicite au lieu d'avaler l'erreur en silence
      // (incident du 24/10 : position de $18 au lieu de $109, capital restant inutilisé en wallet).
      if (lastErr) swapCorrectionWarning = `swap correctif USDC→WETH échoué (3 tentatives) : ${lastErr}`;
    } else if (wethToSell > 0n) {
      let lastErr = null;
      for (const slipPct of [990n, 980n, 970n]) {
        const minOut = wethToSell * BigInt(Math.round(poolPrice * 1e6)) / (10n ** 18n) * slipPct / 1000n;
        try {
          const txSwap = await metarouterSwapExactIn({ pool: POOL, tokenIn: WETH, amountInRaw: wethToSell, minAmountOutRaw: minOut, wallet });
          txSwapHash = txSwap.hash;
          await waitForTx(provider, txSwap);
          await new Promise(r => setTimeout(r, 4000));
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e.shortMessage ?? e.message;
          if (isAmbiguousSend(e) || /timeout confirmation/.test(e.message ?? "")) break;
        }
      }
      if (lastErr) swapCorrectionWarning = `swap correctif WETH→USDC échoué (3 tentatives) : ${lastErr}`;
    }

    // 6b. Swap correctif raté → on refuse d'ouvrir plutôt que de miner avec le solde non corrigé.
    // Sans ça, le mint n'utilise que le peu de l'autre token déjà en wallet et laisse l'essentiel
    // du capital visé non déployé dans une position ridiculement petite (incidents du 24/10 : $18
    // puis $0.38 au lieu de ~$107). Le capital reste intact dans le wallet (aucune position ouverte,
    // rien n'est perdu) et le tick suivant retentera de zéro — utile puisque ces échecs ont été
    // transitoires à chaque fois observé jusqu'ici (réessai immédiat en simulation toujours passé).
    if (swapCorrectionWarning) {
      throw new Error(`[étape 6b – swap correctif] ${swapCorrectionWarning} — ouverture annulée, capital resté en wallet`);
    }

    // 7. Soldes réels après swap
    let wethBalance, usdcBalance;
    try {
      wethBalance = await readBal(WETH);
      usdcBalance = await readBal(USDC);
    } catch (e) { throw new Error(`[étape 7 – lecture soldes post-swap] ${e.shortMessage ?? e.message}`); }

    // Re-lire le prix du pool post-swap : l'impact de prix du swap déplace poolPrice,
    // ce qui change le ratio LP réel. Sans ça, le LP est contraint par le token sous-swappé.
    if (usdcToSwap > 0n || wethToSell > 0n) {
      try {
        const s0Post = await provider.call({ to: POOL, data: "0x3850c7bd" });
        const sqX    = ethers.AbiCoder.defaultAbiCoder().decode(["uint160"], s0Post)[0];
        const sqP2   = Number(sqX) / Number(2n ** 96n);
        const p2     = sqP2 * sqP2 * 1e12;
        if (p2 > 100 && p2 < 100000) poolPrice = p2;
      } catch (_) {}
    }

    // Recalculer le ratio LP avec le prix post-swap réel
    const swapRatioPost  = optimalWethFraction(poolPrice, tickLowerPrice, tickUpperPrice);
    let usdcBudgeted     = ethers.parseUnits(String((totalBudget * (1 - swapRatioPost)).toFixed(6)), 6);
    let wethBudgeted     = ethers.parseUnits(String((totalBudget * swapRatioPost / poolPrice).toFixed(18)), 18);
    let usdcToKeep       = usdcBalance < usdcBudgeted ? usdcBalance : usdcBudgeted;
    let wethToUse        = wethBalance < wethBudgeted ? wethBalance : wethBudgeted;

    // 7b. Swap correctif — comble l'écart résiduel dû au price impact du premier swap
    {
      const wethDeficit = wethBudgeted > wethBalance ? wethBudgeted - wethBalance : 0n;
      const usdcDeficit = usdcBudgeted > usdcBalance ? usdcBudgeted - usdcBalance : 0n;
      let didCorrect = false;

      if (wethDeficit > 0n && wethToSell === 0n) {
        // Pas assez de WETH → swap USDC→WETH pour le montant manquant
        // (skippé si le step 6 venait déjà de vendre du WETH → évite l'aller-retour)
        const usdcNeeded = ethers.parseUnits(
          String(Math.min(
            Number(ethers.formatUnits(wethDeficit, 18)) * poolPrice,
            Number(ethers.formatUnits(usdcBalance, 6))
          ).toFixed(6)), 6
        );
        if (usdcNeeded > ethers.parseUnits("1", 6)) {
          try {
            await ensureAllowance(wallet, provider, USDC, METAROUTER, usdcNeeded);
            const minOut2 = usdcNeeded * (10n ** 12n) / BigInt(Math.round(poolPrice)) * 970n / 1000n;
            const tx2 = await metarouterSwapExactIn({ pool: POOL, tokenIn: USDC, amountInRaw: usdcNeeded, minAmountOutRaw: minOut2, wallet });
            await waitForTx(provider, tx2);
            await new Promise(r => setTimeout(r, 2000));
            didCorrect = true;
          } catch (_) {}
        }
      } else if (usdcDeficit > ethers.parseUnits("1", 6)) {
        // Pas assez d'USDC → swap WETH→USDC pour le montant manquant
        const wethNeeded = ethers.parseUnits(
          String(Math.min(
            Number(ethers.formatUnits(usdcDeficit, 6)) / poolPrice,
            Number(ethers.formatUnits(wethBalance, 18))
          ).toFixed(18)), 18
        );
        if (wethNeeded > ethers.parseUnits("0.0003", 18)) {
          try {
            await ensureAllowance(wallet, provider, WETH, METAROUTER, wethNeeded);
            const minOut2 = wethNeeded * BigInt(Math.round(poolPrice * 1e6)) / (10n ** 18n) * 970n / 1000n;
            const tx2 = await metarouterSwapExactIn({ pool: POOL, tokenIn: WETH, amountInRaw: wethNeeded, minAmountOutRaw: minOut2, wallet });
            await waitForTx(provider, tx2);
            await new Promise(r => setTimeout(r, 2000));
            didCorrect = true;
          } catch (_) {}
        }
      }

      if (didCorrect) {
        try { wethBalance = await readBal(WETH); usdcBalance = await readBal(USDC); } catch (_) {}
        try {
          const s0c = await provider.call({ to: POOL, data: "0x3850c7bd" });
          const sqc = ethers.AbiCoder.defaultAbiCoder().decode(["uint160"], s0c)[0];
          const pc  = Number(sqc) / Number(2n ** 96n);
          const pp  = pc * pc * 1e12;
          if (pp > 100 && pp < 100000) poolPrice = pp;
        } catch (_) {}
        const ratioFinal = optimalWethFraction(poolPrice, tickLowerPrice, tickUpperPrice);
        usdcBudgeted = ethers.parseUnits(String((totalBudget * (1 - ratioFinal)).toFixed(6)), 6);
        wethBudgeted = ethers.parseUnits(String((totalBudget * ratioFinal / poolPrice).toFixed(18)), 18);
        usdcToKeep   = usdcBalance < usdcBudgeted ? usdcBalance : usdcBudgeted;
        wethToUse    = wethBalance < wethBudgeted ? wethBalance : wethBudgeted;
      }
    }

    // 8. Approve WETH + USDC → nfpm (seulement si insuffisant)
    try {
      await ensureAllowance(wallet, provider, WETH, nfpm, wethToUse);
    } catch (e) { throw new Error(`[étape 8a – approve WETH→NFPM] ${e.shortMessage ?? e.message}`); }

    try {
      await ensureAllowance(wallet, provider, USDC, nfpm, usdcToKeep);
    } catch (e) { throw new Error(`[étape 8b – approve USDC→NFPM] ${e.shortMessage ?? e.message}`); }

    // 8c. Lecture finale du prix juste avant le mint — corrige le cas où le prix remonte
    //     au-dessus de tickLower après le swap, ce qui rend usdcToKeep=0 invalide (liquidity=0 → revert).
    try {
      const s0f = await provider.call({ to: POOL, data: "0x3850c7bd" });
      const sqf = ethers.AbiCoder.defaultAbiCoder().decode(["uint160"], s0f)[0];
      const pf  = Number(sqf) / Number(2n ** 96n);
      const ppf = pf * pf * 1e12;
      if (ppf > 100 && ppf < 100000) poolPrice = ppf;
    } catch (_) {}

    if (poolPrice > tickLowerPrice && usdcToKeep === 0n && usdcBalance > 0n) {
      const ratioFinal      = optimalWethFraction(poolPrice, tickLowerPrice, tickUpperPrice);
      const usdcFinalBudget = ethers.parseUnits(String((totalBudget * (1 - ratioFinal)).toFixed(6)), 6);
      const wethFinalBudget = ethers.parseUnits(String((totalBudget * ratioFinal / poolPrice).toFixed(18)), 18);
      usdcToKeep = usdcBalance < usdcFinalBudget ? usdcBalance : usdcFinalBudget;
      wethToUse  = wethBalance < wethFinalBudget ? wethBalance : wethFinalBudget;
    }

    // 9. Mint position
    const mintParams = {
      token0:         WETH,
      token1:         USDC,
      tickSpacing,
      tickLower,
      tickUpper,
      amount0Desired: wethToUse,
      amount1Desired: usdcToKeep,
      amount0Min:     0n,
      amount1Min:     0n,
      recipient:      wallet.address,
      deadline:       freshDeadline(),
      sqrtPriceX96:   0n,
    };
    const mintDiag = `tickLower=${tickLower} tickUpper=${tickUpper} tickSpacing=${tickSpacing} amount0=${wethBalance} amount1=${usdcToKeep} swapRatio=${swapRatioPost.toFixed(4)} poolPrice=${poolPrice.toFixed(2)} usdcToSwap=${usdcToSwap} wethBefore=${wethBalBefore} wethDeficit=${wethDeficitUsdc.toFixed(2)}`;

    // Simulation avant envoi — non-bloquante : certains RPCs Base ne retournent pas les revert data
    let simWarning = null;
    try {
      await provider.call({ to: nfpm, from: wallet.address, data: NFPM_IFACE.encodeFunctionData("mint", [mintParams]) });
    } catch (simErr) {
      simWarning = `${simErr.shortMessage ?? simErr.message} | ${mintDiag}`;
    }

    let mintTxHash = null;
    let tokenId = null;
    try {
      // Estimer le gas + marge ×1.5 pour éviter les out-of-gas sur NFPM Aerodrome
      let gasLimit = 600000n;
      try {
        const est = await provider.estimateGas({ to: nfpm, from: wallet.address, data: NFPM_IFACE.encodeFunctionData("mint", [mintParams]) });
        gasLimit = est * 3n / 2n;
      } catch (_) {}

      const mintTx = await sendTx(wallet, {
        to: nfpm,
        data: NFPM_IFACE.encodeFunctionData("mint", [mintParams]),
        gasLimit,
      });
      mintTxHash = mintTx.hash;
      const receipt = await waitForTx(provider, mintTx);
      const log = receipt.logs.find(l =>
        l.address.toLowerCase() === nfpm.toLowerCase() &&
        l.topics.length === 4 &&
        l.topics[0] === TRANSFER_TOPIC &&
        l.topics[1] === "0x0000000000000000000000000000000000000000000000000000000000000000"
      );
      if (log) { tokenId = ethers.toBigInt(log.topics[3]); mintedTokenId = tokenId; }
    } catch (e) { throw new Error(`[étape 9 – mint] ${e.shortMessage ?? e.message} | ${mintDiag}`); }

    if (tokenId == null)
      throw new Error("[étape 9 – mint] Transfer event introuvable dans le reçu");

    // 9b. Vérifie que le mint est bien visible (ownerOf répond) avant de continuer — waitForTx
    // peut renvoyer un reçu venant d'UN SEUL RPC (parmi RPC_URLS) qui a vu la tx avant que les
    // autres RPC (utilisés ensuite pour approve/setApprovalForAll/deposit) ne l'aient propagée,
    // causant un faux "ERC721: owner query for nonexistent token" sur l'étape suivante alors que
    // le mint a réellement réussi (incident du 04/10 : boucle de weth_floor_rebalance sur une
    // position qui existait pourtant déjà on-chain). On interroge plusieurs RPC jusqu'à ce que
    // l'un d'eux confirme la propriété, avant de poursuivre.
    let mintConfirmed = false;
    for (let i = 0; i < 10 && !mintConfirmed; i++) {
      for (const url of RPC_URLS) {
        try {
          const p = new ethers.JsonRpcProvider(url);
          const ownerHex = await p.call({ to: nfpm, data: NFPM_IFACE.encodeFunctionData("ownerOf", [tokenId]) });
          const ownerAddr = "0x" + ownerHex.slice(-40);
          if (ownerAddr.toLowerCase() === wallet.address.toLowerCase()) { mintConfirmed = true; break; }
        } catch (_) {}
      }
      if (!mintConfirmed) await new Promise(r => setTimeout(r, 1500));
    }
    if (!mintConfirmed)
      throw new Error(`[étape 9b – vérification mint] tokenId=${tokenId} pas encore visible après 10 tentatives (propagation RPC) — nouvelle tentative au prochain tick, le NFT existe déjà donc rien n'est reminté`);

    // 10. Sweep WETH résiduel → USDC (le LP n'utilise pas forcément tout le WETH)
    let sweepWarning = null;
    try {
      const wethRem = await readBal(WETH);
      if (wethRem > 0n && sideline !== 'weth') { // sideline WETH : le résidu est de la poussière, on ne la vend pas
        await ensureAllowance(wallet, provider, WETH, METAROUTER, wethRem);
        const minSweep = wethRem * BigInt(Math.round(poolPrice * 1e6)) / (10n ** 18n) * 970n / 1000n;
        const txSweep = await metarouterSwapExactIn({ pool: POOL, tokenIn: WETH, amountInRaw: wethRem, minAmountOutRaw: minSweep, wallet });
        await waitForTx(provider, txSweep);
      }
    } catch (e) {
      sweepWarning = `WETH résiduel non converti : ${e.shortMessage ?? e.message}`;
    }

    // 11. Double approbation : approve(tokenId) + setApprovalForAll pour couvrir les deux cas
    try {
      const txApproveId = await sendTx(wallet, {
        to: nfpm,
        data: NFPM_IFACE.encodeFunctionData("approve", [gaugeAddr, tokenId]),
      });
      await waitForTx(provider, txApproveId);
    } catch (e) {
      const msg11a = e.shortMessage ?? e.message ?? "";
      // "nonce already used" ou "could not coalesce" = tx probablement déjà on-chain → on continue
      if (!isAmbiguousSend(e) && !msg11a.includes("nonce") && !msg11a.includes("could not coalesce")) throw new Error(`[étape 11a – approve tokenId=${tokenId}] ${msg11a}`);
    }

    try {
      let needsApproval = true;
      try {
        const approvedHex = await provider.call({
          to: nfpm,
          data: NFPM_IFACE.encodeFunctionData("isApprovedForAll", [wallet.address, gaugeAddr]),
        });
        const [alreadyAll] = ethers.AbiCoder.defaultAbiCoder().decode(["bool"], approvedHex);
        needsApproval = !alreadyAll;
      } catch (_) { /* RPC transient — on envoie setApprovalForAll par précaution */ }

      if (needsApproval) {
        const txAll = await sendTx(wallet, {
          to: nfpm,
          data: NFPM_IFACE.encodeFunctionData("setApprovalForAll", [gaugeAddr, true]),
        });
        await waitForTx(provider, txAll);
      }
    } catch (e) {
      // "nonce already used" = la tx setApprovalForAll est déjà on-chain → on continue
      if (!(e.shortMessage ?? e.message ?? "").includes("nonce")) throw new Error(`[étape 11b – setApprovalForAll] ${e.shortMessage ?? e.message}`);
    }

    // 12. Dépôt dans le gauge — 3 tentatives :
    //   A) deposit(tokenId)     — signature v1 (marche pour ce gauge pool 2)
    //   B) deposit(tokenId, 0)  — signature Aerodrome v2
    //   C) safeTransferFrom(wallet, gauge, tokenId) — bypass direct via ERC721
    let txGaugeHash = null;
    let gaugeWarning = null;
    const tryDeposit = async (data, gas) => {
      const tx = await sendTx(wallet, { to: gaugeAddr, data, gasLimit: gas });
      txGaugeHash = tx.hash;
      await waitForTx(provider, tx);
    };
    let gaugeOk = false;
    // A) v1 — estimateGas avant d'envoyer pour éviter une tx ratée on-chain
    try {
      const d = GAUGE_IFACE.encodeFunctionData("deposit(uint256)", [tokenId]);
      let g = 500000n;
      const est = await provider.estimateGas({ to: gaugeAddr, from: wallet.address, data: d });
      g = est * 3n / 2n;
      await tryDeposit(d, g);
      gaugeOk = true;
    } catch (_) {}
    // B) v2
    if (!gaugeOk) try {
      const d = GAUGE_IFACE.encodeFunctionData("deposit(uint256,uint256)", [tokenId, 0n]);
      let g = 500000n;
      const est = await provider.estimateGas({ to: gaugeAddr, from: wallet.address, data: d });
      g = est * 3n / 2n;
      await tryDeposit(d, g);
      gaugeOk = true;
    } catch (_) {}
    // C) safeTransferFrom SUPPRIMÉE — le gauge (deposit() exige ownerOf==msg.sender) n'enregistre
    // JAMAIS le stake pour un transfert brut, ce qui bloque définitivement withdraw() ensuite
    // (aucune fonction de rescue). Un NFT ainsi transféré est irrécupérable. On préfère échouer
    // bruyamment en laissant le NFT dans le wallet (retentable) plutôt que de l'orpheliner au gauge.
    if (!gaugeOk) {
      gaugeWarning = `gauge deposit échoué (2 méthodes tentées, NFT conservé dans le wallet) | tokenId=${tokenId} gauge=${gaugeAddr}`;
    }

    const budgetWarning = totalBudget < amountUSDC
      ? `⚠ Budget plafonné à $${totalBudget.toFixed(2)} (demandé $${amountUSDC}, disponible $${totalAvailable.toFixed(2)})`
      : null;

    const rangePct = ((tickUpperPrice / tickLowerPrice - 1) * 100).toFixed(2);

    const payload = {
      message:         `Position #${tokenId} créée — LP ${Math.round(swapRatio*100)}% WETH / ${Math.round((1-swapRatio)*100)}% USDC · range $${tickLowerPrice.toFixed(0)}→$${tickUpperPrice.toFixed(0)}`,
      tokenId:         tokenId.toString(),
      tickLowerPrice:  parseFloat(tickLowerPrice.toFixed(2)),
      tickUpperPrice:  parseFloat(tickUpperPrice.toFixed(2)),
      txSwap:     txSwapHash,
      txMint:     mintTxHash,
      txGauge:    txGaugeHash,
      rangePct:   parseFloat(rangePct),
      budgetUsed:      `$${totalBudget.toFixed(2)} / $${amountUSDC} demandés`,
      totalBudgetUSD:  parseFloat(totalBudget.toFixed(2)),
      detail: {
        totalBudget:    totalBudget.toFixed(2),
        swapRatio:      swapRatio.toFixed(4),
        tickPrices:     `$${tickLowerPrice.toFixed(2)}→$${tickUpperPrice.toFixed(2)}`,
        wethInLP:       ethers.formatUnits(wethBalance, 18),
        usdcInLP:       ethers.formatUnits(usdcToKeep, 6),
        usdcAvailable:  usdcAvailable.toFixed(2),
        wethValueUsdc:  wethValueUsdc.toFixed(2),
      },
      ...(budgetWarning  ? { warning: budgetWarning }   : {}),
      ...(sweepWarning   ? { sweepWarning }              : {}),
      ...(simWarning     ? { simWarning }                : {}),
      ...(gaugeWarning   ? { gaugeWarning }              : {}),
      ...(swapCorrectionWarning ? { swapCorrectionWarning } : {}),
    };

    try {
      const usdcRestant = Number(ethers.formatUnits(await readBal(USDC), 6));
      await logEvent({
        action1:        "CREATE_OK",
        usdc_placed:    totalAvailable.toFixed(2),
        range_min:      tickLowerPrice,
        range_max:      tickUpperPrice,
        range_pct:      rangePct,
        usdc_remaining: usdcRestant.toFixed(2),
        token_id:       tokenId.toString(),
        pool_num:       poolNum ?? null,
        weth:           (Number(ethers.formatUnits(wethToUse, 18)) * poolPrice).toFixed(2),
        usdc:           Number(ethers.formatUnits(usdcToKeep, 6)).toFixed(2),
        type:           caseNum ?? null,
        weth_price:     parseFloat(poolPrice.toFixed(2)),
        weth_placed_hl: weth_placed_hl ?? null,
        error_msg:      swapCorrectionWarning ?? null,
      });
      await writeLpState(poolNum ?? 2, {
        action1:        "CREATE_OK",
        action2:        null,
        range_min:      tickLowerPrice,
        range_max:      tickUpperPrice,
        range_pct:      rangePct,
        usdc_placed:    parseFloat(totalAvailable.toFixed(2)),
        usdc_remaining: usdcRestant.toFixed(2),
        created_at:     new Date().toISOString(),
        token_id:       tokenId.toString(),
        weth_placed_hl: weth_placed_hl ?? null,
      });
      await writeErrorState(poolNum ?? 2, false);
      await kv.del(`p${poolNum ?? 2}_swap_correctif_fail_count`).catch(() => {});
    } catch (_) {}

    return Response.json(payload);

  } catch (e) {
    const msg = e.message ?? e.shortMessage ?? String(e);
    const rangePct = minPrice && maxPrice ? ((maxPrice / minPrice - 1) * 100).toFixed(2) : null;
    await logEvent({
      action1:   "CREATE_ERR",
      usdc_placed: amountUSDC ?? null,
      range_min: minPrice ?? null,
      range_max: maxPrice ?? null,
      range_pct: rangePct,
      token_id:  mintedTokenId?.toString() ?? null,
      error_msg: msg,
      pool_num:  poolNum ?? null,
      type:      caseNum ?? null,
    });
    await writeErrorState(poolNum ?? 2, true, msg);

    // Échec du swap correctif (étape 6b) : transitoire la plupart du temps (le tick suivant
    // retente de zéro automatiquement, capital resté en wallet — voir le fix du 24/10). Pour ne
    // pas spammer un email à chaque tentative individuelle, on ne notifie qu'UNE SEULE FOIS, au
    // 3e échec CONSÉCUTIF de ce type précis (compteur Redis, remis à 0 dès qu'une ouverture
    // réussit) — les tentatives, elles, continuent à chaque tick sans attendre ce seuil, uniquement
    // l'email est retardé (25/10, demande explicite de l'utilisateur). Bug corrigé le 26/10 :
    // `count >= 3` notifiait à CHAQUE échec à partir du 3e (spam toute une nuit si la mauvaise
    // passe durait) au lieu d'une seule fois — `=== 3` ne notifie qu'au moment où le seuil est
    // franchi, puis reste silencieux jusqu'au prochain succès qui remet le compteur à 0.
    const isSwapCorrectifFail = msg.startsWith("[étape 6b");
    let shouldEmail = !caseNum;
    if (isSwapCorrectifFail) {
      const key = `p${poolNum ?? 2}_swap_correctif_fail_count`;
      let count = 1;
      try {
        count = ((await kv.get(key)) || 0) + 1;
        await kv.set(key, count, { ex: 86400 });
      } catch (_) {}
      shouldEmail = shouldEmail && count === 3;
    }
    // Ne pas envoyer d'email si appelé depuis autoRebalance (qui envoie le sien avec le prix ETH)
    if (shouldEmail) await sendErrorEmail("[CryptoYieldTracker] Erreur — createPosition", `Cas : ?\nErreur : ${msg}`);
    return Response.json({ error: msg }, { status: 500 });
  }
}

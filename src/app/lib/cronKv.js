import { kv } from "@vercel/kv";
import { neon } from "@neondatabase/serverless";

const KEY          = "weth-history";
const KEY_LAST_RUN = "cron-last-run";
const TTL_MS       = 24 * 60 * 60 * 1000;
const LP_STATE_TTL = 604800; // 7 jours en secondes

// Parse member : nouveau format "timestamp:price" ou ancien format "price"
function parsePriceMember(member) {
  const s = String(member);
  const colon = s.indexOf(':');
  return Number(colon !== -1 ? s.slice(colon + 1) : s);
}

export async function writeCronPrice(price) {
  const now = Date.now();
  await kv.zadd(KEY, { score: now, member: `${now}:${price}` });
  await kv.zremrangebyscore(KEY, 0, now - TTL_MS);
  await kv.set(KEY_LAST_RUN, now);
}

// N derniers prix CRON (scores les plus hauts = timestamps les plus récents)
export async function getLastNPrices(n) {
  try {
    const entries = await kv.zrange(KEY, 0, n - 1, { rev: true });
    return entries.map(parsePriceMember).filter(v => v > 0);
  } catch (_) { return []; }
}

// Blocage après 2 sorties basses consécutives en 24h (07/11). Source unique des paramètres, partagée
// par le bot (loop.js) et l'affichage de la page pools (positions2).
export const LOW_BLOCK = {
  KEY:        "p2_low_block",   // état « réouverture bloquée » { since }
  STREAK_KEY: "p2_low_streak",  // horodatages des sorties basses consécutives (remis à zéro par une sortie haute)
  WINDOW_H:   24,               // fenêtre de comptage des sorties basses consécutives
  MIN_H:      1,                // attente minimale avant toute reprise (14/11 : 2 h → 1 h)
  CALM_PCT:   1,                // reprise quand l'écart haut-bas des 60 dernières minutes est < 1 %
  CALM_MIN:   60,               // minutes prises pour mesurer ce calme
  MAX_H:      12,               // garde-fou : reprise forcée au bout de 12h même sans calme
  NO_NEW_LOW_MIN: 60,           // reprise quand le plus bas depuis le blocage date de plus de 60 min (12/11 : 120 min ; 14/11 : 60 min)
  BOUNCE_PCT: 1.5,              // 22/12 : reprise immédiate (50/50) si le prix remonte de 1,5 % au-dessus du plus bas depuis la sortie basse
};

// Échelle de largeur après une reprise de blocage (12/11) : la position rouvre x3 la largeur normale,
// passe à x2 après T1_H heures (depuis la reprise) et y reste. Après une sortie haute : x2 permanent (perm).
// 30/11 : rebalance sans swap à ±ROLL_PT du p24h vs référence (range/multiple) ; la Règle 5 est supprimée.
export const LOW_LADDER = {
  KEY:   "p2_low_ladder",       // { since: ms, stage: 0|1|2 } — supprimé à la prochaine sortie ou au 1er resserrage de la Règle 5
  MUL0:  1,                     // 30/11 : x1 partout (backtest AERO recalibré 3,6 $/j) ; avant : 3
  MUL1:  1,                     // avant : 2
  T1_H:  6,
  FLOOR: 1,                     // plancher de largeur : range = max(p24h, FLOOR) × multiple (30/11 : 1 ; 14/12 : 1,5 puis retour à 1)
  MULH:  1,                     // multiple après sortie haute (échelle permanente) ; avant : 2
  ROLL_PT: 2,                   // rebalance sans swap si le p24h s'écarte de 2 points vs la référence ; avant : 1
};

// Plus bas prix CRON depuis `sinceMs` et son horodatage ({ price, ts }) ; null s'il y a trop peu de
// points pour conclure (moins de 10) ou en cas d'erreur (le bot reste alors bloqué jusqu'à MAX_H).
export async function getLowSince(sinceMs) {
  try {
    const entries = await kv.zrange(KEY, sinceMs, "+inf", { byScore: true });
    let low = null, n = 0;
    for (const m of entries) {
      const s = String(m); const colon = s.indexOf(':');
      if (colon === -1) continue;
      const ts = Number(s.slice(0, colon));
      const p  = Number(s.slice(colon + 1));
      if (!(p > 0) || !(ts >= sinceMs)) continue;
      n++;
      if (!low || p < low.price) low = { price: p, ts };
    }
    return n >= 10 ? low : null;
  } catch (_) { return null; }
}

// Blocage après une sortie haute (24/11) : miroir de LOW_BLOCK, mais MAX_H plus court — rater une
// vraie hausse soutenue coûte plus cher que rater un creux (voir discussion), donc on force la
// reprise plus vite si le calme ne vient pas. Pendant le blocage, le capital passe en WETH (pas
// USDC) : contrairement au côté bas, l'idée est de NE PAS rater la suite d'une hausse en cours.
export const HIGH_BLOCK = {
  KEY:             "p2_high_block",   // état « réouverture bloquée » { since, swapped }
  MIN_H:           1,                 // attente minimale avant toute reprise
  CALM_MIN:        60,                // minutes prises pour mesurer le calme (affichage uniquement)
  MAX_H:           3,                 // garde-fou : reprise forcée au bout de 3h même sans calme (31/12 : 6h → 3h, simulation légèrement meilleure)
  NO_NEW_HIGH_MIN: 60,                // reprise quand le plus haut depuis le blocage date de plus de 60 min
  STOP_PCT:        2,                 // filet de sécurité (14/12) : tout le WETH repasse en USDC si le prix tombe de 2 % sous le plus haut depuis la sortie haute ; la reprise suit ensuite les règles habituelles
};

// Sideline (31/12) : après une sortie basse/haute, au lieu de swapper et d'attendre, le capital est placé
// dans un range d'UN SEUL côté collé au prix (WETH au-dessus du prix après une sortie basse, USDC en dessous
// après une sortie haute). Il se comporte comme un ordre limite qui gagne fees + AERO. Fin : le range est
// traversé (position convertie dans l'autre token) ou MAX_H heures écoulées → fermeture et réouverture 50/50.
// Interrupteur ON_KEY (Redis) : éteint par défaut, le bot garde alors les blocages LOW_BLOCK/HIGH_BLOCK.
export const SIDELINE = {
  ON_KEY: "p2_sideline_on",   // true/false — interrupteur
  KEY:    "p2_sideline",      // état { side: 'weth'|'usdc', since, widthPct, price }
  MAX_H:  12,                 // timeout : fermeture + réouverture 50/50 si le range n'a pas été traversé
};
export async function isSidelineOn() {
  try { return (await kv.get(SIDELINE.ON_KEY)) === true; } catch (_) { return false; }
}

// Plus haut prix CRON depuis `sinceMs` et son horodatage ({ price, ts }) — miroir de getLowSince.
export async function getHighSince(sinceMs) {
  try {
    const entries = await kv.zrange(KEY, sinceMs, "+inf", { byScore: true });
    let high = null, n = 0;
    for (const m of entries) {
      const s = String(m); const colon = s.indexOf(':');
      if (colon === -1) continue;
      const ts = Number(s.slice(0, colon));
      const p  = Number(s.slice(colon + 1));
      if (!(p > 0) || !(ts >= sinceMs)) continue;
      n++;
      if (!high || p > high.price) high = { price: p, ts };
    }
    return n >= 10 ? high : null;
  } catch (_) { return null; }
}

// Écart haut-bas (en % du milieu) des prix CRON sur les `minutes` dernières minutes ; null s'il y a
// trop peu de points pour conclure (moins de 10).
export async function getRecentRangePct(minutes = LOW_BLOCK.CALM_MIN) {
  try {
    const since   = Date.now() - minutes * 60000;
    const entries = await kv.zrange(KEY, 0, minutes * 2 + 10, { rev: true });
    const prices  = [];
    for (const m of entries) {
      const s = String(m); const colon = s.indexOf(':');
      const ts = colon !== -1 ? Number(s.slice(0, colon)) : null;
      const p  = Number(colon !== -1 ? s.slice(colon + 1) : s);
      if (ts !== null && ts < since) continue;
      if (p > 0) prices.push(p);
    }
    if (prices.length < 10) return null;
    const mn = Math.min(...prices), mx = Math.max(...prices);
    return (mx - mn) / ((mx + mn) / 2) * 100;
  } catch (_) { return null; }
}

// 3 derniers prix CRON (scores les plus hauts = timestamps les plus récents)
export async function getLastTwoPrices() {
  try {
    const entries = await kv.zrange(KEY, 0, 2, { rev: true });
    return entries.map(parsePriceMember).filter(v => v > 0);
  } catch (_) { return []; }
}

// Percentiles p05/p95 pondérés exponentiellement (half-life 8h)
const HALF_LIFE_MS = 8 * 60 * 60 * 1000;
const DECAY        = Math.LN2 / HALF_LIFE_MS;

export async function getPercentileRange() {
  try {
    const entries = await kv.zrange(KEY, 0, -1);
    if (entries.length < 10) return null;
    const now = Date.now();
    const weighted = entries.map(m => {
      const s     = String(m);
      const colon = s.indexOf(':');
      const price  = colon !== -1 ? Number(s.slice(colon + 1)) : Number(s);
      const ts     = colon !== -1 ? Number(s.slice(0, colon))  : null;
      const age    = ts ? now - ts : HALF_LIFE_MS * 3;
      return { price, weight: Math.exp(-DECAY * age) };
    }).filter(({ price }) => price > 100 && price < 100000);
    if (weighted.length < 10) return null;
    weighted.sort((a, b) => a.price - b.price);
    const totalW = weighted.reduce((s, { weight }) => s + weight, 0);
    let cum = 0, p05 = null, p95 = null;
    for (const { price, weight } of weighted) {
      cum += weight;
      const frac = cum / totalW;
      if (p05 === null && frac >= 0.05) p05 = price;
      if (p95 === null && frac >= 0.95) { p95 = price; break; }
    }
    if (!p05 || !p95) return null;
    return { p05, p95, cnt: weighted.length };
  } catch (_) { return null; }
}

// Spread p05-p95 simple (non pondéré) sur une fenêtre de temps [now-toMs, now-fromMs]
function simpleSpreadPct(entries) {
  const prices = entries.map(m => {
    const s = String(m);
    const colon = s.indexOf(':');
    return colon !== -1 ? Number(s.slice(colon + 1)) : Number(s);
  }).filter(p => p > 100 && p < 100000).sort((a, b) => a - b);
  if (prices.length < 5) return null;
  const p05 = prices[Math.floor(prices.length * 0.05)];
  const p95 = prices[Math.min(prices.length - 1, Math.ceil(prices.length * 0.95))];
  if (!p05 || !p95 || p05 <= 0) return null;
  return (p95 - p05) / p05 * 100;
}

// Tendance de la volatilité : compare le spread des 4 dernières heures à celui des 4h précédentes
export async function getPercentileTrend() {
  try {
    const now = Date.now();
    const FOUR_H = 4 * 60 * 60 * 1000;
    const [recent, previous] = await Promise.all([
      kv.zrange(KEY, now - FOUR_H, now, { byScore: true }),
      kv.zrange(KEY, now - 2 * FOUR_H, now - FOUR_H, { byScore: true }),
    ]);
    const recentPct   = simpleSpreadPct(recent);
    const previousPct = simpleSpreadPct(previous);
    if (recentPct === null || previousPct === null) return null;
    const direction = recentPct > previousPct ? 'up' : recentPct < previousPct ? 'down' : 'flat';
    return { recentPct, previousPct, direction };
  } catch (_) { return null; }
}

// Prochain cron = dernier run + 5 min
export async function getNextCronAt() {
  try {
    const lastRun = await kv.get(KEY_LAST_RUN);
    if (!lastRun) return null;
    const next = new Date(Number(lastRun) + 5 * 60 * 1000);
    return next.toISOString();
  } catch (_) { return null; }
}

// Dernier cron reçu
export async function getLastCronAt() {
  try {
    const lastRun = await kv.get(KEY_LAST_RUN);
    if (!lastRun) return null;
    return new Date(Number(lastRun)).toISOString();
  } catch (_) { return null; }
}

// État de la dernière position ouverte (CREATE_OK) par pool
export async function writeLpState(poolNum, data) {
  try { await kv.set(`lp-state-${poolNum}`, data, { ex: LP_STATE_TTL }); } catch (_) {}
}

export async function readLpState(poolNum) {
  try { return await kv.get(`lp-state-${poolNum}`); } catch (_) { return null; }
}

export async function clearLpState(poolNum) {
  try { await kv.del(`lp-state-${poolNum}`); } catch (_) {}
}

// Flag "fees collectées aujourd'hui" par pool (date Paris)
export async function writeCollectedToday(poolNum) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
  try { await kv.set(`fee-today-${poolNum}-${today}`, 1, { ex: LP_STATE_TTL }); } catch (_) {}
}

export async function wasCollectedToday(poolNum) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
  try { return !!(await kv.get(`fee-today-${poolNum}-${today}`)); } catch (_) { return false; }
}

// Flag "AERO envoyé aujourd'hui" par pool (date Paris) — distinct de writeCollectedToday
// (posé côté collecte manuelle uniquement) : couvre à la fois les envois auto (sendAeroSplit,
// sorties Règle 1A/1c) et le claim matinal 7h.
export async function writeAeroSentToday(poolNum) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
  try { await kv.set(`aero-sent-${poolNum}-${today}`, 1, { ex: LP_STATE_TTL }); } catch (_) {}
}

export async function wasAeroSentToday(poolNum) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
  try { return !!(await kv.get(`aero-sent-${poolNum}-${today}`)); } catch (_) { return false; }
}

// Distribution externe (14/12) : PCT_MONTH de la valeur initiale de la pool par mois, soit
// valeur × PCT_MONTH / jours du mois chaque jour à partir de START. Le retard se cumule (d'un mois sur
// l'autre) et se rattrape avec l'USDC issu de l'AERO du jour ; jamais d'avance. KEY = { start, paid }.
export const DAILY_DISTRIB = {
  KEY:       "p2_distrib_paid",
  START:     "2026-12-15",
  PCT_MONTH: 0.05,
  SOURCE:    "daily_6am_target",
};

// Flag "distribution quotidienne AERO (6h Paris) déjà faite aujourd'hui" par pool — remplace
// l'ancienne Règle 4 (claim périodique 24h glissantes).
export async function writeDailyAeroBatchDone(poolNum) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
  try { await kv.set(`daily-aero-batch-${poolNum}-${today}`, 1, { ex: LP_STATE_TTL }); } catch (_) {}
}

export async function wasDailyAeroBatchDone(poolNum) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
  try { return !!(await kv.get(`daily-aero-batch-${poolNum}-${today}`)); } catch (_) { return false; }
}

// Lock distribué (remplace lp_events RUNNING) — TTL 5 min géré par Redis
export async function checkRedisLock() {
  try { return !!(await kv.get("lp-running")); } catch (_) { return false; }
}

export async function acquireRedisLock() {
  const lockId = `LOCK_${Date.now()}`;
  try {
    const ok = await kv.set("lp-running", lockId, { nx: true, ex: 300 });
    if (!ok) return null;
    return async () => { try { await kv.del("lp-running"); } catch (_) {} };
  } catch (_) { return null; }
}

// Swap WETH→USDC en attente (fees non swappées après échec slippage)
export async function writeWethFeesPending(poolNum, pct) {
  try { await kv.set(`weth-fees-pending-${poolNum}`, pct, { ex: LP_STATE_TTL }); } catch (_) {}
}
export async function readWethFeesPending(poolNum) {
  try { return await kv.get(`weth-fees-pending-${poolNum}`); } catch (_) { return null; }
}
export async function clearWethFeesPending(poolNum) {
  try { await kv.del(`weth-fees-pending-${poolNum}`); } catch (_) {}
}

// Range réel de la position pool 2 (long-lived, mis à jour à chaque chargement positions2).
// highTrigger : absent = repli sur la formule générique (rMin + 50% du range) ; Infinity = zone
// haute désactivée pour cette position (Règle 3 ne peut jamais se déclencher).
export async function writeP2Range(min, max, entry = null, lowTrigger = null, highTrigger = null) {
  try {
    await kv.set('p2_live_range', {
      min: String(min), max: String(max),
      ...(entry !== null && { entry: String(entry) }),
      ...(lowTrigger !== null && { lowTrigger: String(lowTrigger) }),
      ...(highTrigger !== null && { highTrigger: String(highTrigger) }),
    }, { ex: LP_STATE_TTL });
  } catch (_) {}
}
export async function readP2Range() {
  try { return await kv.get('p2_live_range'); } catch (_) { return null; }
}

// Range réel de la position pool 3 (copie isolée de writeP2Range/readP2Range, clé distincte)
export async function writeP3Range(min, max, entry = null) {
  try { await kv.set('p3_live_range', { min: String(min), max: String(max), ...(entry !== null && { entry: String(entry) }) }, { ex: LP_STATE_TTL }); } catch (_) {}
}
export async function readP3Range() {
  try { return await kv.get('p3_live_range'); } catch (_) { return null; }
}

// État d'erreur lp_events (CREATE_ERR / CLOSE_ERR)
export async function writeErrorState(poolNum, hasError, msg = null) {
  try { await kv.set(`lp-err-${poolNum}`, { hasError, msg }, { ex: LP_STATE_TTL }); } catch (_) {}
}

export async function readErrorState(poolNum) {
  try { return await kv.get(`lp-err-${poolNum}`); } catch (_) { return null; }
}

// État COLLECT_ERR du dernier FEE_COLLECT
export async function writeCollectErr(poolNum, isError) {
  try { await kv.set(`fee-err-${poolNum}`, isError ? 1 : 0, { ex: LP_STATE_TTL }); } catch (_) {}
}

export async function readCollectErr(poolNum) {
  try { const v = await kv.get(`fee-err-${poolNum}`); return v === null ? null : !!v; } catch (_) { return null; }
}

// Cache des données positions (4 min — le bot tick toutes les ~5-6 min via getWethRatio/
// getRevenueGate, donc un TTL de 15s ne servait à rien et retapait Neon à chaque tick, 24h/24,
// empêchant le compute Neon de jamais se mettre en veille sur le plan free)
export async function readPositionsCache(poolNum) {
  try { return await kv.get(`positions-cache-${poolNum}`); } catch (_) { return null; }
}
export async function writePositionsCache(poolNum, data) {
  try { await kv.set(`positions-cache-${poolNum}`, data, { ex: 240 }); } catch (_) {}
}

// Bank de fees journalières (5%/30 par jour vers DESTINATION_WALLET)
export async function readFeesBank() {
  try { return parseFloat((await kv.get('p2_fees_bank')) ?? 0) || 0; } catch (_) { return 0; }
}
export async function writeFeesBank(amount) {
  try { await kv.set('p2_fees_bank', amount, { ex: LP_STATE_TTL }); } catch (_) {}
}
export async function readLastDailyTx() {
  try { return await kv.get('p2_last_daily_tx'); } catch (_) { return null; }
}
export async function writeLastDailyTx(date) {
  try { await kv.set('p2_last_daily_tx', date, { ex: LP_STATE_TTL }); } catch (_) {}
}

// Ancre de prix 7 jours (signal de tendance haussier/baissier, TTL 8j auto-reset)
export async function writePriceAnchor7d(price) {
  try { await kv.set('p2_price_anchor_7d', price, { ex: 8 * 86400 }); } catch (_) {}
}
export async function readPriceAnchor7d() {
  try { return await kv.get('p2_price_anchor_7d'); } catch (_) { return null; }
}


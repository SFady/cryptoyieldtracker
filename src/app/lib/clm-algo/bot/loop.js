import { ethers }           from 'ethers';
import { kv }               from '@vercel/kv';
import { neon }             from '@neondatabase/serverless';
import { ALGO_CONFIG, REDIS_KEYS } from '../config.js';
import { readLpState, writeLpState, readP2Range, writeP2Range, getPercentileRange, getLastNPrices, wasDailyAeroBatchDone, writeDailyAeroBatchDone, LOW_BLOCK, LOW_LADDER, getRecentRangePct, getLowSince, HIGH_BLOCK, getHighSince, DAILY_DISTRIB, SIDELINE, isSidelineOn } from '../../cronKv.js';
import { NFPM_ADDRESS, POOL_ADDRESS_2, GAUGE_ADDRESS_2, INITIAL_POOL2_VALUE } from '../../config.js';
import { logBotTick }       from './metrics.js';
import { safeSend, isAmbiguousSend } from '../../safeSend.js';

// Les routes internes (closePositions, createPosition, collectFees, claimAero, swap-weth-usdc)
// exigent désormais une authentification (05/10 — elles étaient appelables par n'importe qui,
// sans protection). Le bot s'authentifie en relayant CRON_SECRET, le même secret que cron/route.js
// utilise déjà pour vérifier ses propres déclenchements — voir lib/apiAuth.js.
function authHeaders() {
  const secret = process.env.CRON_SECRET;
  return secret ? { Authorization: `Bearer ${secret}` } : {};
}

async function sendErrorEmail(subject, body) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return;
  try {
    await fetch('https://api.resend.com/emails', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body:    JSON.stringify({
        from:    'onboarding@resend.dev',
        to:      'sylvain.fady@gmail.com',
        subject,
        html:    `<pre style="font-family:monospace">${body}</pre>`,
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (_) {}
}

// Module 7 — Orchestrateur cron pool 2
// BOT_ENABLED = true — seules les Règles 1 à 5 ci-dessous sont actives.
// Règles (05/10, refonte complète — abandon du système de triggers de prix/K dynamique au profit
// d'un déclenchement direct sur le ratio WETH de la position) :
//   1.  Aucune position → ouverture en gardant les proportions WETH/USDC déjà présentes dans le
//       wallet (le range se place de façon asymétrique pour matcher ce qui est déjà détenu),
//       plafonnées à 70/30 des deux côtés (swap partiel si le wallet dépasse cette fourchette) —
//       évite un centre de range collé à un bord, fragile face au prix pendant le mint (05/10).
//       Largeur = percentile24h brut (×1). K remis à 1.
//   2.  Trigger bas : ratio WETH de la position ≥ 95% (prix proche du bas du range) → claim l'AERO
//       (laissé en AERO dans le wallet, jamais swappé ici, cf. note ci-dessous), ferme et rouvre à
//       75% WETH (swap forcé), largeur = percentile24h × 1,25. K remis à 1.
//   3.  Trigger haut : ratio WETH de la position ≤ 5% (prix proche du haut du range) → claim l'AERO
//       (laissé en AERO), ferme et rouvre à 25% WETH (swap forcé), largeur = percentile24h brut
//       (×1). K remis à 1.
//   4.  Une fois par jour à 6h Paris (14/10 — remplace l'ancien claim périodique 24h glissantes) :
//       réclame l'AERO encore en attente dans le gauge (rejoint ce que les Règles 2/3/5 ont laissé
//       en AERO dans la journée), swap la TOTALITÉ du solde AERO du wallet en USDC en un seul coup.
//       Complément gas (16/10) : si le solde ETH natif du wallet vaut moins de 5$, complète jusqu'à
//       5$ en prélevant sur ce gain AERO (pas un pourcentage fixe). Sur ce qui reste : 25% vers
//       DESTINATION_WALLET, 75% restent en USDC dans le wallet. Seule règle qui swap encore l'AERO
//       et qui envoie hors du wallet du bot.
//   5.  Range devenu trop large : percentile24h tombé à au moins 1pt sous la largeur actuelle →
//       resserre directement à percentile24h, SANS swap (garde les proportions WETH/USDC actuelles).
//       K remis à 1. (07/10 — remplace l'ancien garde-fou de largeur, supprimé le 05/10, avec un
//       déclencheur plus simple : écart direct au percentile, pas de comparaison ×2.)
//   Règles 2/3 confirmées sur 5 ticks consécutifs (même compteur/dots que l'ancien système,
//   p2_oor_count/p2_oor_low) avant de rebalancer — évite de réagir à un ratio qui ne fait que
//   passer la frontière un instant. Règle 5 vérifiée à chaque tick sans confirmation (le percentile24h
//   est déjà une moyenne glissante sur 24h, peu sujette au bruit instantané).
//   AERO non swappé à la collecte (14/10) — collectFees et closePositions sont appelés avec
//   swapAero:false par le bot (toujours true par défaut pour le bouton "Collecter" manuel et les
//   fermetures test, comportement inchangé pour eux) : l'AERO claimé par les Règles 2/3/5 reste en
//   AERO dans le wallet toute la journée, et n'est converti en USDC qu'une fois, par la Règle 4 à
//   6h. Ça élimine aussi, par construction, le risque qu'une réouverture (Règle 1/5, keepCurrentRatio)
//   redéploie de l'AERO fraîchement gardé dans une nouvelle position : l'AERO n'entre jamais dans le
//   calcul de capital (USDC + WETH uniquement) tant qu'il n'a pas été swappé.
//   Supprimé dans cette refonte : les triggers de prix stockés (low/high trigger, p2_live_range),
//   le paramètre K dynamique (doublement/division/coupe-circuit), la Règle 1d (changement de
//   tendance), le claim matinal 7h Paris.
//   Réouvertures (Règles 1/2/3) : spread check (1,5% sur 20 derniers prix) avant de rouvrir — si le
//   marché est trop agité, la réouverture est sautée, la Règle 1 la reprendra au tick suivant.

// Coupe-circuit global : si false, botLoop() ne fait plus rien du tout — la position ouverte reste
// telle quelle, en attente. Le code de chaque règle reste intact, prêt à repartir en repassant ce
// flag à true.
// Réactivé (24/10) — migration Aerodrome → Aero (fusion AERO/VELO) terminée : createPosition,
// collectFees, claimAero, closePositions, swap-weth-usdc et ce fichier utilisent tous maintenant le
// nouveau NFPM/Voter/gauge/Metarouter du protocole fusionné. Les swaps ont été vérifiés par
// simulation (eth_call) mais jamais exécutés en conditions réelles avant cette réactivation —
// surveiller le premier tick qui ouvre une position (filet de sécurité : flag p2_bot_paused via
// /api/admin-clear-stale si besoin d'arrêter vite).
const BOT_ENABLED = true;

const USDC_ADDRESS = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH_ADDRESS = '0x4200000000000000000000000000000000000006';

const RPC_URLS = [
  process.env.ALCHEMY_RPC_URL,
  'https://base.drpc.org',
  'https://base-rpc.publicnode.com',
  'https://base.llamarpc.com',
  'https://mainnet.base.org',
].filter(Boolean);

// pinnedUrl : force la même source RPC pour des lectures avant/après censées être
// comparables (sinon deux nœuds légèrement désynchronisés faussent la différence).
async function readWalletToken(tokenAddress, decimals, pinnedUrl = null) {
  const privateKey = process.env.PRIVATE_KEY;
  if (!privateKey) return 0;
  const wallet = new ethers.Wallet(privateKey.trim());
  const iface  = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
  const data   = iface.encodeFunctionData('balanceOf', [wallet.address]);
  for (const url of (pinnedUrl ? [pinnedUrl] : RPC_URLS)) {
    try {
      const res  = await fetch(url, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: tokenAddress, data }, 'latest'] }),
        signal:  AbortSignal.timeout(6000),
      });
      const json = await res.json();
      if (json.result && json.result !== '0x') {
        const raw = ethers.AbiCoder.defaultAbiCoder().decode(['uint256'], json.result)[0];
        return Number(raw) / Math.pow(10, decimals);
      }
    } catch (_) {}
  }
  return 0;
}

const getWalletUsdc = (pinnedUrl) => readWalletToken(USDC_ADDRESS, 6, pinnedUrl);
const getWalletWeth = (pinnedUrl) => readWalletToken(WETH_ADDRESS, 18, pinnedUrl);

// Solde ETH natif (gas) du wallet du bot — pas un token ERC20, lecture eth_getBalance directe.
async function getWalletEthNative(pinnedUrl = null) {
  const privateKey = process.env.PRIVATE_KEY;
  if (!privateKey) return 0;
  const wallet = new ethers.Wallet(privateKey.trim());
  for (const url of (pinnedUrl ? [pinnedUrl] : RPC_URLS)) {
    try {
      const res  = await fetch(url, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [wallet.address, 'latest'] }),
        signal:  AbortSignal.timeout(6000),
      });
      const json = await res.json();
      if (json.result) return Number(BigInt(json.result)) / 1e18;
    } catch (_) {}
  }
  return 0;
}

// ── Valorisation directe de la position (Règle 4) sans passer par /api/positions2 ─────────
// Mêmes adresses/formules que positions2 et claimAero, dupliquées ici pour que le bot puisse
// calculer sa part WETH et ses revenus totaux à partir de Redis + RPC uniquement, sans toucher Neon.
const GAUGE_EARNED_IFACE = new ethers.Interface(['function earned(address account) view returns (uint256)']);

// ── Migration Aerodrome → Aero (23/10) ───────────────────────────────────────────────────────
// Nouveau protocole fusionné : un seul routeur ("Metarouter") gère swaps + LP + staking via une
// seule fonction execute(commands, inputs, deadline), un octet de commande par entrée de `inputs`.
// Format confirmé le 22/10 en décodant une vraie transaction de swap de l'utilisateur (voir mémoire
// project_aero_migration.md) : struct SwapExactInParams = (address[] pools, address tokenIn,
// (uint8 mode, uint256 value) amountIn, bool payerIsUser, uint256 minAmountOut, address recipient).
// mode 0 = Amount (montant exact, celui qu'on utilise toujours ici).
const METAROUTER          = '0x0fEf9e88A7b76BCDBF451780C6774FE32965Ee98';
const NEW_AERO            = '0x3f5bf3edac59d650d8fdf9657a71f2f904a3a4ee'; // nouveau token AERO (différent de l'ancien, confirmé 1:1 en valeur)
const AERO_USDC_POOL_V2   = '0xF634058dC94e6BF8e828E27621320C423bC8B18E'; // AERO/USDC "Basic Volatile" (V2)
const CMD_CL_SWAP_EXACT_IN = 0x00;
const CMD_V2_SWAP_EXACT_IN = 0x08;
const METAROUTER_IFACE = new ethers.Interface(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
const SWAP_EXACT_IN_PARAMS_TYPE = 'tuple(address[] pools, address tokenIn, tuple(uint8 mode, uint256 value) amountIn, bool payerIsUser, uint256 minAmountOut, address recipient)';

/**
 * Swap exact-in via le Metarouter du nouveau protocole Aero.
 * commandByte : CMD_CL_SWAP_EXACT_IN (pool CL) ou CMD_V2_SWAP_EXACT_IN (pool V2 stable/volatile).
 * pools : adresse(s) du/des pool(s) de la route, dans l'ordre (un seul saut dans tous nos usages).
 * payerIsUser:true — les fonds partent directement du wallet (msgSender), pas d'un solde préalable
 * dans le Metarouter lui-même (on n'utilise jamais sa logique de custody multi-commandes).
 */
// Envoi garanti sans doublon (29/10) : nonce figé, tx signée donc retrouvable par son hash, cas
// ambigu → erreur AMBIGUOUS_SEND (jamais de renvoi automatique). Voir lib/safeSend.js. L'ancienne
// version relançait un envoi avec nonce recalculé sur "already known"/"nonce too low", ce qui
// pouvait créer une 2e tx identique.
const sendTxResilient = safeSend;

async function metarouterSwapExactIn({ commandByte, pools, tokenIn, amountInRaw, minAmountOutRaw, wallet }) {
  const params = {
    pools,
    tokenIn,
    amountIn: { mode: 0, value: amountInRaw },
    payerIsUser: true,
    minAmountOut: minAmountOutRaw,
    recipient: wallet.address,
  };
  const input0 = ethers.AbiCoder.defaultAbiCoder().encode([SWAP_EXACT_IN_PARAMS_TYPE], [params]);
  const commands = ethers.hexlify(new Uint8Array([commandByte]));
  // Le Metarouter exige un deadline très supérieur à ce qu'on imaginerait pour un swap simple —
  // confirmé par dichotomie le 25/10 sur une tx réelle (Expired() en dessous de ~50min, même pour
  // un swap same-chain) : 600s (10 min) était systématiquement insuffisant, cause probable des
  // échecs "transitoires" du 24-25/10 (positions à $18/$0.38, distribution AERO manquée).
  const deadline = Math.floor(Date.now() / 1000) + 3600;
  const data = METAROUTER_IFACE.encodeFunctionData('execute', [commands, [input0], deadline]);
  // Gas limit = estimation ×2 (29/10). Envoyer l'estimation exacte (défaut ethers) faisait reverter
  // les swaps Aero de façon répétée : les modules anti-MEV des pools consomment un peu plus de gas
  // à l'exécution réelle qu'à l'estimation (pool V2 AERO/USDC : 0xe28a638c ; pool CL : "IG").
  // Vérifié en rejouant les tx échouées au même état : gas 390k → revert, 1,5M → OK. La marge ne
  // coûte rien (seul le gas consommé est payé). L'estimation sert aussi de simulation gratuite :
  // un revert détecté ici ne coûte pas de gas.
  const est = await wallet.provider.estimateGas({ to: METAROUTER, from: wallet.address, data });
  return sendTxResilient(wallet, { to: METAROUTER, data, gasLimit: est * 2n });
}

// eth_call avec expéditeur (simulation d'une fonction qui dépend de msg.sender).
async function ethCallFrom(to, data, from) {
  for (const url of RPC_URLS) {
    try {
      const res  = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ from, to, data }, 'latest'] }),
        signal: AbortSignal.timeout(6000),
      });
      const json = await res.json();
      if (json.result && json.result !== '0x') return json.result;
    } catch (_) {}
  }
  throw new Error(`eth_call(${to}) échoué sur tous les RPCs`);
}

async function ethCall(to, data) {
  for (const url of RPC_URLS) {
    try {
      const res  = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }),
        signal: AbortSignal.timeout(6000),
      });
      const json = await res.json();
      if (json.result && json.result !== '0x') return json.result;
    } catch (_) {}
  }
  throw new Error(`eth_call(${to}) échoué sur tous les RPCs`);
}

async function getAeroUsdValue(tokenId) {
  const privateKey = process.env.PRIVATE_KEY;
  if (!privateKey || !tokenId) return 0;
  const wallet = new ethers.Wallet(privateKey.trim());
  // Gauge en dur (24/10) — VOTER.gauges(pool) revert sur le nouveau Voter Aero.
  const gaugeAddr = GAUGE_ADDRESS_2;
  if (!gaugeAddr || gaugeAddr === ethers.ZeroAddress) return 0;
  // Nouveau gauge (23/10) : earned(account) sans tokenId — réclame/estime sur toutes les positions
  // stakées du compte, il n'y en a qu'une seule ici de toute façon.
  const earnedHex = await ethCall(gaugeAddr, GAUGE_EARNED_IFACE.encodeFunctionData('earned', [wallet.address]));
  const [earned]  = GAUGE_EARNED_IFACE.decodeFunctionResult('earned', earnedHex);
  const aeroAmt   = Number(earned) / 1e18;
  if (aeroAmt <= 0) return 0;
  // Prix du nouveau AERO via les réserves du pool AERO/USDC (23/10) — l'ancien V2_ROUTER ne connaît
  // pas ce nouveau token.
  const resHex    = await ethCall(AERO_USDC_POOL_V2, V2_GET_RESERVES_IFACE.encodeFunctionData('getReserves', []));
  const [reserve0, reserve1] = V2_GET_RESERVES_IFACE.decodeFunctionResult('getReserves', resHex);
  const aeroPrice = Number(reserve1) / 1e6 / (Number(reserve0) / 1e18);
  return aeroAmt * aeroPrice;
}


async function closeLP(base, keepWeth = true, closeReason = null, feesUsdc = null, aeroSplitFraction = null, aeroSourceOverride = null) {
  const res = await fetch(`${base}/api/closePositions`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    // swapAero:false (14/10) — l'AERO résiduel reste en AERO dans le wallet, converti en USDC
    // uniquement par la distribution quotidienne de 6h (Règle 4).
    body:    JSON.stringify({ keepWeth, poolNum: ALGO_CONFIG.POOL_NUM, caseNum: 9, noTransfer: true, closeReason, feesUsdc, aeroSplitFraction, aeroSourceOverride, swapAero: false }),
    signal:  AbortSignal.timeout(120000),
  });
  return res.json();
}

// Swap une partie de l'USDC du wallet vers WETH puis unwrap en ETH natif — utilisé UNIQUEMENT par
// dailyAeroDistribution (une fois par jour, sur un montant potentiellement conséquent, donc le gas
// des 3 tx reste négligeable en proportion). Ne pas réutiliser par tick/événement : c'est exactement
// ce qui a fait désactiver puis supprimer l'ancien topUpGasFromUsdc (14/10), qui tournait à chaque
// envoi externe sur des montants bien trop petits pour couvrir son propre gas.
const DAILY_WETH_IFACE = new ethers.Interface(['function withdraw(uint256)']);
const DAILY_SWAP_IFACE = new ethers.Interface(['function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, (address from, address to, bool stable, address factory)[] routes, address to, uint256 deadline) returns (uint256[] amounts)']);
const DAILY_TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');
function parseWethReceived(receipt, walletAddress) {
  if (!receipt?.logs) return 0n;
  const walletTopic = ethers.zeroPadValue(walletAddress, 32).toLowerCase();
  let total = 0n;
  for (const log of receipt.logs) {
    if (!log?.address || log.address.toLowerCase() !== WETH_ADDRESS.toLowerCase()) continue;
    if (!log.topics || log.topics[0] !== DAILY_TRANSFER_TOPIC) continue;
    if (!log.topics[2] || log.topics[2].toLowerCase() !== walletTopic) continue;
    try { total += BigInt(log.data); } catch (_) {}
  }
  return total;
}
// Migré vers le Metarouter (23/10) : swap CL exact-in sur notre pool WETH/USDC confirmé
// (POOL_ADDRESS_2, nouveau protocole Aero). Pas de minAmountOut précis ici — une cotation exacte
// sur un pool CL demande la math sqrtPrice du slot0, pas disponible simplement ; acceptable sur ces
// montants minces (top-up gas), comme l'ancien code tolérait déjà minOut=0 en repli silencieux.
// Revert on-chain (receipt status 0) : la tx a échoué sans déplacer de fonds, un nouvel essai est sûr.
const isOnchainRevert = (e) => e?.code === 'CALL_EXCEPTION' && !!e?.receipt;

// Attend la confirmation d'une tx DÉJÀ envoyée, en lecture seule sur les autres RPC si le premier
// ne répond pas — ne la renvoie jamais. Incident du 29/10 : une erreur de lecture juste après un
// swap+unwrap réussis faisait tout refaire sur le RPC suivant (complément gas fait 2 fois).
async function confirmSentTx(tx) {
  try { return await tx.wait(); }
  catch (e) {
    if (isOnchainRevert(e)) throw e;
    for (const url of RPC_URLS) {
      try {
        const r = await new ethers.JsonRpcProvider(url).waitForTransaction(tx.hash, 1, 60000);
        if (r?.status === 1) return r;
        if (r?.status === 0) throw Object.assign(new Error(`tx ${tx.hash} revert on-chain`), { code: 'CALL_EXCEPTION', receipt: r });
      } catch (e2) { if (isOnchainRevert(e2)) throw e2; }
    }
    throw Object.assign(new Error(`tx ${tx.hash} envoyée mais confirmation introuvable — pas de renvoi`), { code: 'UNCONFIRMED' });
  }
}

async function convertUsdcToEth(usdcAmount) {
  if (!usdcAmount || usdcAmount < 0.01) return { skipped: 'insufficient', usdcAmount };
  const amountIn = ethers.parseUnits(usdcAmount.toFixed(6), 6);
  // Passe à true dès qu'un swap est parti sans revert : à partir de là, plus jamais de nouvel essai
  // sur un autre RPC (il referait le swap).
  let committed = false;
  for (const url of RPC_URLS) {
    try {
      const provider = new ethers.JsonRpcProvider(url);
      const wallet   = new ethers.Wallet(process.env.PRIVATE_KEY.trim(), provider);

      // N'approuver que si nécessaire — approuver à chaque appel (même déjà illimité depuis la
      // toute première fois) causait un "already known" quand cette boucle multi-RPC retentait un
      // appel précédent : la tx d'approve déjà en mempool se faisait renvoyer à l'identique avec le
      // même nonce (25/10, incident sur la distribution AERO quotidienne).
      const ERC20_ALLOWANCE_IFACE = new ethers.Interface(['function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
      const currentAllowance = await new ethers.Contract(USDC_ADDRESS, ERC20_ALLOWANCE_IFACE, provider).allowance(wallet.address, METAROUTER);
      if (currentAllowance < amountIn) {
        const txApp = await sendTxResilient(wallet, {
          to: USDC_ADDRESS,
          data: ERC20_ALLOWANCE_IFACE.encodeFunctionData('approve', [METAROUTER, ethers.MaxUint256]),
        });
        await txApp.wait();
      }

      // 3 tentatives sur un revert on-chain (congestion/MEV transitoire, même schéma observé toute
      // la semaine sur les autres swaps Metarouter) avant de passer au RPC suivant — minOut reste à
      // 0n (montant trop mince pour justifier la math sqrtPrice d'une cotation précise, cf. note
      // ci-dessus), ce n'est pas un problème de slippage mais de timing d'inclusion (26/10).
      let txSwap, swapReceipt, wethReceivedRaw = 0n, lastSwapErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          txSwap = await metarouterSwapExactIn({
            commandByte: CMD_CL_SWAP_EXACT_IN,
            pools: [POOL_ADDRESS_2],
            tokenIn: USDC_ADDRESS,
            amountInRaw: amountIn,
            minAmountOutRaw: 0n,
            wallet,
          });
        } catch (e) {
          // Envoi ambigu (la tx a peut-être été diffusée) : jamais de nouvel essai.
          if (isAmbiguousSend(e)) { committed = true; throw e; }
          lastSwapErr = e;
          if (attempt < 2) await new Promise(r => setTimeout(r, 2000));
          continue;
        }
        try {
          swapReceipt = await confirmSentTx(txSwap);
        } catch (e) {
          if (!isOnchainRevert(e)) { committed = true; throw e; }
          lastSwapErr = e;
          if (attempt < 2) await new Promise(r => setTimeout(r, 2000));
          continue;
        }
        committed = true;
        wethReceivedRaw = parseWethReceived(swapReceipt, wallet.address);
        lastSwapErr = null;
        break;
      }
      if (lastSwapErr) throw lastSwapErr;
      if (wethReceivedRaw <= 0n) return { error: 'no_weth_received', usdcAmount };

      const txUnwrap = await sendTxResilient(wallet, {
        to:   WETH_ADDRESS,
        data: DAILY_WETH_IFACE.encodeFunctionData('withdraw', [wethReceivedRaw]),
      });
      await confirmSentTx(txUnwrap);

      return { ok: true, usdcSpent: usdcAmount, ethReceived: parseFloat(ethers.formatUnits(wethReceivedRaw, 18)), swapHash: txSwap.hash, unwrapHash: txUnwrap.hash };
    } catch (e) {
      if (committed || url === RPC_URLS[RPC_URLS.length - 1]) return { error: e.message ?? String(e), usdcAmount, committed };
    }
  }
  return { error: 'all_rpcs_failed', usdcAmount };
}

// Swap la totalité du solde AERO du wallet vers USDC — utilisé UNIQUEMENT par dailyAeroDistribution.
// C'est le seul endroit où l'AERO est encore converti en USDC (14/10) : toutes les collectes de la
// journée (Règles 2/3/5, claim du gauge ci-dessous) laissent l'AERO tel quel dans le wallet.
const DAILY_AERO_SWAP_IFACE = new ethers.Interface(['function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, (address from, address to, bool stable, address factory)[] routes, address to, uint256 deadline) returns (uint256[] amounts)']);
function parseUsdcReceivedFromAero(receipt, walletAddress) {
  if (!receipt?.logs) return 0n;
  const walletTopic = ethers.zeroPadValue(walletAddress, 32).toLowerCase();
  let total = 0n;
  for (const log of receipt.logs) {
    if (!log?.address || log.address.toLowerCase() !== USDC_ADDRESS.toLowerCase()) continue;
    if (!log.topics || log.topics[0] !== DAILY_TRANSFER_TOPIC) continue;
    if (!log.topics[2] || log.topics[2].toLowerCase() !== walletTopic) continue;
    try { total += BigInt(log.data); } catch (_) {}
  }
  return total;
}
// Migré vers le Metarouter (23/10) : swap V2 exact-in sur le pool AERO/USDC "Basic Volatile" du
// nouveau protocole Aero, avec le NOUVEAU token AERO (différent de l'ancien — voir constante
// NEW_AERO). minOut calculé directement depuis les réserves du pool (x*y=k, pool V2 simple),
// contrairement au CL où cette cotation demanderait la math sqrtPrice.
const V2_GET_RESERVES_IFACE = new ethers.Interface(['function getReserves() view returns (uint256 _reserve0, uint256 _reserve1, uint256 _blockTimestampLast)']);
async function convertAeroToUsdc(aeroAmountRaw) {
  if (!aeroAmountRaw || aeroAmountRaw <= 0n) return { skipped: 'insufficient' };
  // Même garde que convertUsdcToEth : un swap parti sans revert n'est jamais refait sur un autre RPC.
  let committed = false;
  for (const url of RPC_URLS) {
    try {
      const provider = new ethers.JsonRpcProvider(url);
      const wallet   = new ethers.Wallet(process.env.PRIVATE_KEY.trim(), provider);

      // N'approuver que si nécessaire — voir même correctif dans convertUsdcToEth (25/10).
      const ERC20_ALLOWANCE_IFACE = new ethers.Interface(['function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
      const currentAllowance = await new ethers.Contract(NEW_AERO, ERC20_ALLOWANCE_IFACE, provider).allowance(wallet.address, METAROUTER);
      if (currentAllowance < aeroAmountRaw) {
        const txApp = await sendTxResilient(wallet, {
          to: NEW_AERO,
          data: ERC20_ALLOWANCE_IFACE.encodeFunctionData('approve', [METAROUTER, ethers.MaxUint256]),
        });
        await txApp.wait();
      }

      // AERO = token0, USDC = token1 sur ce pool (confirmé on-chain le 23/10).
      const quoteMinOut = async (tolerance1000) => {
        try {
          const resHex = await ethCall(AERO_USDC_POOL_V2, V2_GET_RESERVES_IFACE.encodeFunctionData('getReserves', []));
          const [reserve0, reserve1] = V2_GET_RESERVES_IFACE.decodeFunctionResult('getReserves', resHex);
          // Formule constant-product simplifiée, fee ~0,3% déjà couverte par la marge de slippage.
          const amountOut = (aeroAmountRaw * reserve1) / (reserve0 + aeroAmountRaw);
          return amountOut * tolerance1000 / 1000n;
        } catch (_) { return 0n; }
      };

      // 3 tentatives, tolérance de slippage croissante (3% / 5% / 8%) — incident du 29/10 : 3%
      // fixe sur les 3 essais faisait échouer systématiquement une dizaine de tentatives d'affilée
      // (pool pourtant très liquide, ~30M$ — le prix bougeait visiblement plus que 3% entre la
      // lecture des réserves et l'inclusion on-chain). Réserves aussi relues à chaque tentative
      // (plus l'ancien minOut figé calculé une seule fois avant la boucle), pas juste la tolérance.
      let txSwap, swapReceipt, usdcReceivedRaw = 0n, lastSwapErr = null;
      for (const [attempt, tolerance] of [970n, 950n, 920n].entries()) {
        try {
          const minOut = await quoteMinOut(tolerance);
          txSwap = await metarouterSwapExactIn({
            commandByte: CMD_V2_SWAP_EXACT_IN,
            pools: [AERO_USDC_POOL_V2],
            tokenIn: NEW_AERO,
            amountInRaw: aeroAmountRaw,
            minAmountOutRaw: minOut,
            wallet,
          });
        } catch (e) {
          // Envoi ambigu (la tx a peut-être été diffusée) : jamais de nouvel essai.
          if (isAmbiguousSend(e)) { committed = true; throw e; }
          lastSwapErr = e;
          if (attempt < 2) await new Promise(r => setTimeout(r, 2000));
          continue;
        }
        try {
          swapReceipt = await confirmSentTx(txSwap);
        } catch (e) {
          if (!isOnchainRevert(e)) { committed = true; throw e; }
          lastSwapErr = e;
          if (attempt < 2) await new Promise(r => setTimeout(r, 2000));
          continue;
        }
        committed = true;
        usdcReceivedRaw = parseUsdcReceivedFromAero(swapReceipt, wallet.address);
        lastSwapErr = null;
        break;
      }
      if (lastSwapErr) throw lastSwapErr;
      if (usdcReceivedRaw <= 0n) return { error: 'no_usdc_received' };

      return { ok: true, usdcReceived: parseFloat(ethers.formatUnits(usdcReceivedRaw, 6)), swapHash: txSwap.hash };
    } catch (e) {
      if (committed || url === RPC_URLS[RPC_URLS.length - 1]) return { error: e.message ?? String(e), committed };
    }
  }
  return { error: 'all_rpcs_failed' };
}

// Distribution quotidienne de l'AERO (une fois par jour à 6h Paris, remplace l'ancienne Règle 4) :
//   1. Réclame l'AERO encore en attente dans le gauge (swapAero:false → le claim a lieu, l'AERO
//      reste en AERO dans le wallet, rejoint ce que les Règles 2/3/5 ont déjà laissé dans la
//      journée — aucune collecte ne swap plus l'AERO depuis le 14/10).
//   2. Swap la totalité du solde AERO du wallet en USDC (un seul swap, sur un montant conséquent —
//      le gas reste négligeable, contrairement à l'ancien swap par petit événement).
//   3. Complément gas (16/10) : si le solde ETH natif du wallet vaut moins de 5$, convertit assez
//      d'USDC (prélevé sur le gain AERO ci-dessus) pour compléter jusqu'à 5$ — pas un pourcentage
//      fixe, juste ce qu'il faut. Remplace l'ancien taux fixe de 7%.
//   4. Sur ce qui reste de l'USDC obtenu : envoi vers DESTINATION_WALLET du montant dû (voir
//      DAILY_DISTRIB : 5 % de la valeur initiale par mois), le reste reste dans le wallet.
// Virement USDC vers DESTINATION_WALLET. Ne renvoie JAMAIS une tx déjà partie : seuls les échecs où
// rien n'a été diffusé (ou revert on-chain confirmé) sont retentés sur le RPC suivant.
// Retourne { txHash } ou { error, retryable } — retryable = rien n'est parti, un nouvel essai est sûr.
async function sendExternalUsdc(amountUsd, source, wait = true) {
  const dest = process.env.DESTINATION_WALLET;
  if (!dest) return { error: 'no_dest_wallet' };
  const amount = ethers.parseUnits(String(amountUsd), 6);
  const BAL_IFACE = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);

  // Attend que le solde USDC soit visible (05/11 : juste après le swap, les nœuds en retard
  // refusaient l'estimation de gas du virement pour solde insuffisant, sur tous les RPC d'affilée).
  const owner = new ethers.Wallet(process.env.PRIVATE_KEY.trim()).address;
  let seen = false;
  for (let i = 0; i < (wait ? 10 : 1) && !seen; i++) {
    try {
      const [bal] = ethers.AbiCoder.defaultAbiCoder().decode(['uint256'], await ethCall(USDC_ADDRESS, BAL_IFACE.encodeFunctionData('balanceOf', [owner])));
      seen = bal >= amount;
    } catch (_) {}
    if (!seen && wait) await new Promise(r => setTimeout(r, 3000));
  }
  // wait=false (rattrapage) : le solde a pu être réinvesti entre-temps → on abandonne, sans réessai.
  if (!seen) return { error: 'transfer_failed: solde USDC insuffisant ou illisible', retryable: wait };

  let lastErr = '';
  for (const url of RPC_URLS) {
    let tx;
    try {
      const provider = new ethers.JsonRpcProvider(url);
      const wallet   = new ethers.Wallet(process.env.PRIVATE_KEY.trim(), provider);
      tx = await sendTxResilient(wallet, {
        to:   USDC_ADDRESS,
        data: (new ethers.Interface(['function transfer(address,uint256) returns (bool)'])).encodeFunctionData('transfer', [dest, amount]),
      });
    } catch (e) {
      if (isAmbiguousSend(e)) return { error: `transfer_ambiguous:${e.hashes?.[0] ?? ''}` };
      lastErr = e?.shortMessage ?? e?.message ?? String(e);
      continue; // rien n'est parti : essai sûr sur le RPC suivant
    }
    // Virement parti : on attend sa confirmation sans jamais le renvoyer (sinon virement en double).
    try {
      await confirmSentTx(tx);
    } catch (e) {
      if (isOnchainRevert(e)) { lastErr = e?.shortMessage ?? e?.message ?? String(e); continue; } // revert on-chain : aucun USDC envoyé
      return { error: `transfer_unconfirmed:${tx.hash}` };
    }
    try {
      const sqlDb = neon(process.env.DATABASE_URL);
      await sqlDb`INSERT INTO dest_transfers (amount_usdc, source, tx_hash, pool_num)
                  VALUES (${amountUsd}, ${source}, ${tx.hash}, ${2})`;
    } catch (_) {}
    return { txHash: tx.hash };
  }
  return { error: `transfer_failed: ${lastErr.slice(0, 200)}`, retryable: true };
}

// Retente un virement externe resté en attente (échec sûr du 6h). Une seule fois par tick, et la
// clé n'est supprimée qu'après un succès OU une situation incertaine (jamais de renvoi à l'aveugle).
async function retryPendingExternal() {
  const pending = await kv.get('p2_pending_external').catch(() => null);
  if (!pending?.amount) return null;
  const r = await sendExternalUsdc(pending.amount, pending.source ?? 'daily_6am_25pct', false);
  if (pending.source === DAILY_DISTRIB.SOURCE && countsAsPaid(r)) await addDistribPaid(pending.amount);
  if (r.txHash || (r.error && !r.retryable)) await kv.del('p2_pending_external').catch(() => {});
  return r;
}

// ── Distribution externe cumulée (14/12) ─────────────────────────────────────────────────────────
// Un virement au résultat incertain compte comme payé : mieux vaut manquer un jour que l'envoyer deux fois.
function countsAsPaid(r) {
  return !!r.txHash || /^transfer_(ambiguous|unconfirmed)/.test(r.error ?? '');
}

// null si l'état est illisible : dans ce cas on n'envoie rien (sinon « déjà payé » repartirait de 0).
async function readDistribState() {
  try {
    const s = await kv.get(DAILY_DISTRIB.KEY);
    return s?.start === DAILY_DISTRIB.START ? s : { start: DAILY_DISTRIB.START, paid: 0 };
  } catch (_) { return null; }
}

async function addDistribPaid(amount) {
  const s = await readDistribState();
  if (!s) return;
  await kv.set(DAILY_DISTRIB.KEY, { ...s, paid: parseFloat((s.paid + amount).toFixed(6)) }).catch(() => {});
}

// Total des objectifs quotidiens de START à aujourd'hui inclus (dates de Paris).
function distribAccrued() {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
  let total = 0;
  for (let t = Date.parse(DAILY_DISTRIB.START); t <= Date.parse(today); t += 86400000) {
    const d = new Date(t);
    const daysInMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    total += INITIAL_POOL2_VALUE * DAILY_DISTRIB.PCT_MONTH / daysInMonth;
  }
  return total;
}

// ── Claim Autopilot (14/11) ──────────────────────────────────────────────────────────────────────
// Rewards USDC de l'Autopilot (sAERO). Même appel que l'interface Aero : claim(address token,
// address to) sur le contrat ci-dessous, retrouvé dans une vraie transaction du wallet (07/11,
// 0xd635…8806 : token = USDC, to = wallet). L'appel en lecture (eth_call) renvoie le montant claimable
// en USDC (6 décimales) — il sert de simulation gratuite avant tout envoi.
const AUTOPILOT_CLAIM        = '0xafa7ca53e0a63d94218728842ed286308435dd86';
const AUTOPILOT_CLAIM_IFACE  = new ethers.Interface(['function claim(address token, address to) returns (uint256)']);
const AUTOPILOT_MIN_USDC_RAW = 500000n; // 0,50 $ : on ne claim que si le montant dépasse ce seuil

// Jeudi matin (Paris, 6h–12h), une seule tentative aboutie par jour. Ne renvoie jamais une tx déjà
// partie : seules les erreurs où rien n'a été diffusé (lecture, estimation de gas) sont retentées au tick suivant.
async function autopilotClaimThursday() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Paris', weekday: 'short', hour: '2-digit', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  if (parts.weekday !== 'Thu') return null;
  const hour = parseInt(parts.hour, 10);
  if (hour < 6 || hour >= 12) return null;
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const DONE_KEY = 'p2_autopilot_claim_done';
  if ((await kv.get(DONE_KEY).catch(() => null)) === today) return null;
  const markDone = () => kv.set(DONE_KEY, today, { ex: 3 * 86400 }).catch(() => {});

  const privateKey = process.env.PRIVATE_KEY;
  if (!privateKey) return { error: 'no_private_key' };
  const owner = new ethers.Wallet(privateKey.trim()).address;
  const data  = AUTOPILOT_CLAIM_IFACE.encodeFunctionData('claim', [USDC_ADDRESS, owner]);

  // 1. Montant claimable (lecture seule) — échec = rien n'est parti, on retentera au prochain tick.
  let claimable;
  try {
    const hex = await ethCallFrom(AUTOPILOT_CLAIM, data, owner);
    [claimable] = ethers.AbiCoder.defaultAbiCoder().decode(['uint256'], hex);
  } catch (e) { return { error: `read_failed: ${e?.message ?? e}`.slice(0, 200) }; }
  const claimableUsd = parseFloat(ethers.formatUnits(claimable, 6));
  if (claimable <= AUTOPILOT_MIN_USDC_RAW) {
    await markDone();
    return { skipped: 'below_threshold', claimableUsd };
  }

  // 2. Envoi (gas limit = estimation ×2 comme les autres appels Aero), jamais renvoyé.
  let lastErr = '';
  for (const url of RPC_URLS) {
    let tx;
    try {
      const provider = new ethers.JsonRpcProvider(url);
      const wallet   = new ethers.Wallet(privateKey.trim(), provider);
      const est      = await provider.estimateGas({ to: AUTOPILOT_CLAIM, from: owner, data });
      tx = await sendTxResilient(wallet, { to: AUTOPILOT_CLAIM, data, gasLimit: est * 2n });
    } catch (e) {
      if (isAmbiguousSend(e)) {
        await markDone();
        await sendErrorEmail('[CryptoYieldTracker] Claim Autopilot — envoi ambigu', `claimableUsd: ${claimableUsd}\nhash: ${e.hashes?.[0] ?? 'n/a'}`);
        return { error: `claim_ambiguous:${e.hashes?.[0] ?? ''}`, claimableUsd };
      }
      lastErr = e?.shortMessage ?? e?.message ?? String(e);
      continue; // rien n'est parti : essai sûr sur le RPC suivant
    }
    try {
      await confirmSentTx(tx);
    } catch (e) {
      if (isOnchainRevert(e)) { lastErr = e?.shortMessage ?? e?.message ?? String(e); continue; } // revert : rien reçu, essai sûr
      await markDone();
      return { error: `claim_unconfirmed:${tx.hash}`, claimableUsd };
    }
    await markDone();
    return { ok: true, claimableUsd, txHash: tx.hash };
  }
  return { error: `claim_failed: ${lastErr.slice(0, 200)}`, claimableUsd };
}

async function dailyAeroDistribution(base, price) {
  const out = {};

  try {
    const r = await fetch(`${base}/api/claimAero`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ poolNum: 2, swapAero: false, source: 'daily_6am_claim' }),
      signal: AbortSignal.timeout(60000),
    });
    out.claim = await r.json();
  } catch (e) { out.claim = { error: e.message ?? String(e) }; }

  let aeroBalRaw = 0n;
  try {
    const privateKey = process.env.PRIVATE_KEY;
    const wallet      = new ethers.Wallet(privateKey.trim());
    const balHex      = await ethCall(NEW_AERO, (new ethers.Interface(['function balanceOf(address) view returns (uint256)'])).encodeFunctionData('balanceOf', [wallet.address]));
    [aeroBalRaw] = ethers.AbiCoder.defaultAbiCoder().decode(['uint256'], balHex);
  } catch (_) {}
  out.aeroBalance = parseFloat(ethers.formatUnits(aeroBalRaw, 18));
  if (aeroBalRaw <= 0n) return { ...out, skipped: 'insufficient' };

  out.swap = await convertAeroToUsdc(aeroBalRaw);
  let bank = out.swap?.ok ? out.swap.usdcReceived : 0;
  out.bank = bank;
  if (bank < 0.01) {
    // Échec du swap (pas juste "rien à faire" — il y avait bien de l'AERO) : alerter, et laisser
    // writeDailyAeroBatchDone NON écrit côté appelant pour que ça retente au tick suivant tant qu'on
    // est encore dans l'heure 6h, au lieu de rester bloqué en AERO non distribué jusqu'au lendemain
    // (bug du 20/10 : le swap avait échoué silencieusement et la journée était quand même marquée faite).
    await sendErrorEmail(
      '[CryptoYieldTracker] Distribution quotidienne AERO — échec du swap',
      `aeroBalance: ${out.aeroBalance}\nswap: ${JSON.stringify(out.swap)}`,
    );
    return { ...out, skipped: 'swap_failed' };
  }

  // Ligne « AERO 6h » sur la page Résultats : USDC reçu du swap (avant complément gas et envoi des 25 %).
  // Fees = 100 %, Gain = 75 % (calculés côté /api/results). Isolé : n'impacte jamais la distribution.
  try {
    const sqlDb = neon(process.env.DATABASE_URL);
    await sqlDb`INSERT INTO lp_events (action1, pool_num, fees_usdc) VALUES ('DAILY_AERO', ${2}, ${bank})`;
  } catch (_) {}

  // Retrait d'AERO sans fermeture de position (16/10) : remet à 0 le point de départ utilisé pour
  // calculer le %/mois affiché sur la page (voir profile/page.js, aeroClockResetAt) — sinon ce taux
  // se dilue sur toute la durée de vie de la position alors que l'AERO vient d'être vidé.
  await kv.set('p2_aero_clock_reset_at', Date.now(), { ex: 30 * 86400 }).catch(() => {});

  // Complément gas : seulement si le solde ETH natif actuel vaut moins de 5$, et seulement le
  // manquant (jamais plus que ce que le gain AERO permet).
  const MIN_ETH_USD = 5;
  try {
    const ethBal    = await getWalletEthNative();
    const ethValueUsd = price ? ethBal * price : null;
    out.ethBalanceUsd = ethValueUsd;
    if (ethValueUsd !== null && ethValueUsd < MIN_ETH_USD) {
      const complement = parseFloat(Math.min(MIN_ETH_USD - ethValueUsd, bank).toFixed(6));
      out.gasComplement = complement;
      if (complement > 0.01) {
        out.ethTopUp = await convertUsdcToEth(complement);
        // committed : le swap est parti (seul l'unwrap ou sa confirmation a échoué) — l'USDC est déjà dépensé.
        if (out.ethTopUp?.ok || out.ethTopUp?.committed) bank = parseFloat((bank - complement).toFixed(6));
      }
    }
  } catch (e) { out.gasComplementError = e.message ?? String(e); }
  out.bankAfterGas = bank;

  // Un virement du jour précédent encore en attente est déjà inclus dans le montant dû : on l'abandonne
  // pour ne pas l'envoyer deux fois.
  const pendingPrev = await kv.get('p2_pending_external').catch(() => null);
  if (pendingPrev?.source === DAILY_DISTRIB.SOURCE) await kv.del('p2_pending_external').catch(() => {});

  const distrib = await readDistribState();
  const due = distrib ? Math.max(0, distribAccrued() - distrib.paid) : 0;
  const toExternal = parseFloat(Math.max(0, Math.min(due, bank)).toFixed(6));
  out.distribDue = parseFloat(due.toFixed(6));
  out.toExternal = toExternal;
  if (!distrib) out.externalError = 'distrib_state_unreadable';

  if (toExternal > 0.01) {
    const r = await sendExternalUsdc(toExternal, DAILY_DISTRIB.SOURCE);
    if (countsAsPaid(r)) await addDistribPaid(toExternal);
    if (r.txHash) out.externalTxHash = r.txHash;
    if (r.error) {
      out.externalError = r.error;
      // Échec sûr (rien n'est parti) : on mémorise le montant, les ticks suivants le retentent
      // (05/11 : virement raté juste après le swap, la journée était marquée faite → perdu de vue).
      if (r.retryable) await kv.set('p2_pending_external', { amount: toExternal, source: DAILY_DISTRIB.SOURCE, ts: Date.now() }, { ex: 3 * 86400 }).catch(() => {});
    }
  }

  if (out.externalError || out.ethTopUp?.error) {
    await sendErrorEmail(
      '[CryptoYieldTracker] Distribution quotidienne AERO — problème',
      `aeroBalance: ${out.aeroBalance}\nbank (USDC): ${out.bank}\nethBalanceUsd: ${out.ethBalanceUsd ?? 'n/a'}\ngasComplement: ${out.gasComplement ?? 'n/a'}\nbankAfterGas: ${out.bankAfterGas}\ntoExternal: ${toExternal}\nexternalError: ${out.externalError ?? 'n/a'}\nethTopUp: ${JSON.stringify(out.ethTopUp)}`,
    );
  }

  out.ok = true;
  return out;
}

// Snapshot partagé (part WETH + total revenus/AERO) pour les vérifications non urgentes (Règle 4 ;
// revenueGate alimente aussi l'ancienne Règle 1c, désactivée) — rafraîchi au maximum une fois toutes
// les ~20 minutes (au lieu d'à chaque tick, soit
// toutes les 5 min). Calculé directement depuis Redis + RPC (liquidityL stocké par autoStart,
// wallet balances, AERO earned du gauge) — sans passer par /api/positions2 ni par Neon, tant que le
// nécessaire est disponible en Redis. Sinon (ex. position recréée via retry-stake, qui n'écrit pas
// liquidityL), repli sur l'ancienne méthode (positions2, qui elle touche Neon).
// Contexte : un compute Neon sollicité au moins une fois toutes les 5 min ne se rendort jamais
// (quota d'heures de calcul du plan free explosé le 26/09) ; les sorties de zone (Règles 2/3,
// détection du prix hors range) restent lues depuis Redis à chaque tick, sans changement — seules
// ces vérifications secondaires tolèrent une donnée vieille de quelques minutes.
async function getGateSnapshotDirect(lpState, rtConfig, rMin, rMax, price) {
  const tokenId = lpState?.token_id;
  const L       = rtConfig?.liquidityL;
  if (!tokenId || !L || isNaN(rMin) || isNaN(rMax) || !price) return null;

  const sqrtPa = Math.sqrt(rMin);
  const sqrtPb = Math.sqrt(rMax);
  const sqrtPc = Math.sqrt(Math.min(Math.max(price, rMin), rMax));
  const wethPoolUsd = L * (1 / sqrtPc - 1 / sqrtPb) * price;
  const usdcPoolUsd = L * (sqrtPc - sqrtPa);

  const [wethWalletUsdRaw, usdcWalletUsd, totalAeros] = await Promise.all([
    getWalletWeth(), getWalletUsdc(), getAeroUsdValue(tokenId).catch(() => 0),
  ]);
  const wethWalletUsd = wethWalletUsdRaw * price;
  const totalUsd      = wethPoolUsd + usdcPoolUsd + wethWalletUsd + usdcWalletUsd;
  // Ratio pool SEUL (18/10) — le solde wallet inutilisé (ex. l'USDC gardé chaque jour par la
  // distribution 6h) ne doit pas diluer ce ratio : sinon les Règles 2/3 ne se déclenchent plus une
  // fois ce solde devenu significatif, alors que la LP elle-même est déjà à 100% hors range.
  const poolUsd       = wethPoolUsd + usdcPoolUsd;
  const wethRatio      = poolUsd > 0 ? wethPoolUsd / poolUsd : null;

  let openingLp = parseFloat((await kv.get('p2_opening_lp').catch(() => null)) ?? 0) || null;
  let revenueGate = null;
  if (openingLp != null) {
    const totalRevenus = wethPoolUsd + usdcPoolUsd + totalAeros + usdcWalletUsd + wethWalletUsd - openingLp;
    revenueGate = { totalRevenus, totalAeros };
  }
  return { wethRatio, revenueGate };
}

async function getGateSnapshotViaApi(base) {
  try {
    const r   = await fetch(`${base}/api/positions2`, { signal: AbortSignal.timeout(15000) });
    const d   = await r.json();
    const pos = d.positions?.[0];
    if (!pos) return null;

    const wethPoolUsd   = parseFloat(pos.pool?.find(t => t.symbol === 'WETH')?.usd ?? 0);
    const usdcPoolUsd   = parseFloat(pos.pool?.find(t => t.symbol === 'USDC')?.usd ?? 0);
    const wethWalletUsd = parseFloat(d.wethWalletUSD ?? 0);
    const usdcWalletUsd = parseFloat(d.usdcWallet ?? 0);
    const totalUsd      = wethPoolUsd + usdcPoolUsd + wethWalletUsd + usdcWalletUsd;
    // Ratio pool seul (18/10) — voir getGateSnapshotDirect, même raison (repli API, même formule).
    const poolUsd       = wethPoolUsd + usdcPoolUsd;
    const wethRatio      = poolUsd > 0 ? wethPoolUsd / poolUsd : null;

    let revenueGate = null;
    if (d.openingLp != null) {
      const totalAeros   = parseFloat(pos.aeroRevenueUSD ?? 0) || 0;
      const totalRevenus = parseFloat(pos.totalPoolUSD ?? 0) + totalAeros + usdcWalletUsd + wethWalletUsd - parseFloat(d.openingLp ?? 0);
      revenueGate = { totalRevenus, totalAeros };
    }
    return { wethRatio, revenueGate };
  } catch (_) { return null; }
}

async function getGateSnapshot(base, lpState, rtConfig, rMin, rMax, price) {
  // Le calcul direct ne touche jamais Neon (Redis + RPC uniquement) — recalculé à chaque tick, sans
  // coût supplémentaire et sans le risque de wethRatio périmé jusqu'à 20 min qu'un cache impliquerait
  // (vécu le 29/09 : détection de la Règle 4 retardée après une longue sortie de range). Le cache de
  // 20 min ne protège que l'ancien repli (getGateSnapshotViaApi), qui lui touche Neon.
  const direct = await getGateSnapshotDirect(lpState, rtConfig, rMin, rMax, price).catch(() => null);
  if (direct) return direct;

  const cached = await kv.get('p2_gate_snapshot').catch(() => null);
  if (cached) return cached;

  const snapshot = await getGateSnapshotViaApi(base);
  if (!snapshot) return null;

  await kv.set('p2_gate_snapshot', snapshot, { ex: 20 * 60 }).catch(() => {});
  return snapshot;
}

async function clearAlgoState() {
  await Promise.all([
    kv.del(REDIS_KEYS.POSITION_STATE),
    kv.del(REDIS_KEYS.HEDGE_STATE),
    kv.del(REDIS_KEYS.OOR_SINCE),
    kv.del('p2_edge_streak'),
    kv.del('p2_live_range'),
    kv.del('p2_oor_count'),
    kv.del('p2_oor_low'),
    kv.del('p2_low_zone_bits'),
    kv.del('p2_high_zone_bits'),
  ]);
}

// Spread des 20 derniers prix (même calcul que le spread check de réouverture). Renvoie true si > 1,5 %.
// Écrit le spread dans result pour le diagnostic. Lecture impossible → false (comportement inchangé).
async function rebalanceSpreadTooHigh(result) {
  try {
    const recent = await getLastNPrices(20);
    if (recent.length < 10) return false;
    const minP = Math.min(...recent), maxP = Math.max(...recent);
    const spread = (maxP - minP) / ((minP + maxP) / 2) * 100;
    result.rebalanceSpread = parseFloat(spread.toFixed(2));
    return spread > 1.5;
  } catch (_) { return false; }
}

/**
 * Collecte les AERO (pendant que la position est encore stakée), ferme la LP,
 * puis rouvre immédiatement avec tout le capital disponible au ratio voulu.
 * keepCurrentRatio : ignore targetRatio et rouvre avec les proportions WETH/USDC déjà
 * présentes dans le wallet après fermeture (pas de swap pour forcer un ratio) — Règle 1.
 * explicitRangePct : largeur de range imposée (percentile24h × multiplicateur de la règle).
 * aeroLowSplit : fraction AERO envoyée au wallet externe — true = 25% (Règle 2), false = 50% (Règle 3).
 * Spread check (1,5% sur les 20 derniers prix) avant la réouverture : si le marché est trop agité,
 * la réouverture est sautée (capital laissé dans le wallet), la Règle 1 la reprendra au tick
 * suivant une fois le marché calmé.
 */
async function runCollect(base, price, targetRatio = 0.5, closeReason = null, rangeMultiplier = 1, keepCurrentRatio = false, explicitRangePct = null, aeroLowSplit = true, skipAero = false, sourceOverride = null, blockReopen = false) {
  const out = {};

  let feesCollected = 0;
  if (!skipAero) {
    // Collect AERO avant fermeture — position encore stakée, getReward fonctionne. swapAero:false
    // (14/10) : l'AERO claimé reste en AERO dans le wallet, converti en USDC uniquement par la
    // distribution quotidienne de 6h (Règle 4) — pas à chaque collecte.
    for (const step of [1, 2]) {
      try {
        // step2 a besoin de wethBefore (solde WETH juste avant le claim du gauge, renvoyé par
        // step1) pour ne vendre QUE les fees réellement collectées — sans ça, wethBefore vaut 0
        // côté serveur et step2 traite TOUT le solde WETH du wallet comme des "fees" à vendre,
        // y compris un dépôt manuel qui traînerait là au même moment (incident du 25/10 : ~$190
        // de WETH déposé vendus à un prix ridicule sur l'ancien routeur, jamais migré pour cette
        // étape précise).
        const body = step === 2 ? { step, poolNum: 2, noTransfer: true, swapAero: false, wethBefore: out.step1?.wethBefore } : { step, poolNum: 2, noTransfer: true, swapAero: false };
        const r = await fetch(`${base}/api/collectFees`, {
          method:  'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body:    JSON.stringify(body),
          signal:  AbortSignal.timeout(120000),
        });
        out[`step${step}`] = await r.json();
      } catch (e) { out[`step${step}Error`] = e.message; }
    }
    out.aeroSplit = { skipped: 'kept_as_aero' };
  } else {
    // Garde-fou largeur : pas de retrait AERO sur ce rebalance, juste un redimensionnement de la
    // position — on laisse l'AERO continuer à courir sur le gauge jusqu'au prochain claim.
    // (Plus utilisé par aucune règle depuis le 10/10 — la Règle 5 envoie maintenant aussi 25%,
    // comme un trigger bas. Conservé pour un éventuel futur appel avec skipAero=true.)
    out.aeroSplit = { skipped: 'no_aero_on_shrink' };
  }

  // skipAero : aeroSplitFraction=null coupe aussi l'envoi externe du résidu AERO côté closePositions
  // (le unstake peut auto-régler des rewards en attente, mais on ne les envoie pas — ils restent en
  // USDC dans le wallet, repris proprement au prochain vrai cycle de collecte).
  try   { out.closeLP = await closeLP(base, true, closeReason, feesCollected, skipAero ? null : (aeroLowSplit ? 0.25 : 0.4), sourceOverride); }
  catch (e) { out.closeLPError = e.message; }

  // Fermeture ratée (exception ou {error} dans la réponse) → ne pas ouvrir une nouvelle position
  // par-dessus une fermeture incertaine. Le tick suivant reroutera correctement une fois l'état
  // réel resynchronisé (le mail d'erreur est déjà envoyé par /api/closePositions).
  if (out.closeLPError || out.closeLP?.error) {
    out.reopenSkippedCloseFailed = true;
    return out;
  }

  // Réinitialiser l'état algo
  await clearAlgoState();

  // Blocage à la sortie basse ou haute : on ne rouvre pas, le capital est basculé à 100% du côté qui
  // profite de la tendance en cours (USDC en bas pour ne plus subir la baisse ; WETH en haut pour ne
  // pas rater la suite de la hausse — voir discussion du 24/11). La Règle 1 rouvrira une fois le prix
  // calmé ou au bout du garde-fou MAX_H (voir LOW_BLOCK/HIGH_BLOCK dans cronKv.js).
  if (blockReopen) {
    const isHigh = blockReopen === 'high';
    const BLOCK  = isHigh ? HIGH_BLOCK : LOW_BLOCK;

    // Sideline (interrupteur p2_sideline_on) : pas de swap ni de blocage, le capital est placé dans un range
    // d'un seul côté collé au prix (WETH au-dessus après sortie basse, USDC en dessous après sortie haute).
    // En cas d'échec d'ouverture : aucun swap de secours (risque de double envoi si le mint est passé) — le
    // capital reste dans le wallet et la Règle 1 rouvre en 50/50 au tick suivant (aucune position, aucun blocage).
    if (await isSidelineOn()) {
      const side = isHigh ? 'usdc' : 'weth';
      const pctS = await getPercentileRange();
      const p24S = pctS && pctS.cnt >= 10 && pctS.p05 > 0 ? (pctS.p95 - pctS.p05) / pctS.p05 * 100 : null;
      const widthS = Math.max(p24S ?? 0, LOW_LADDER.FLOOR) * LOW_LADDER.MUL0;
      await kv.del('p2_pending_reopen').catch(() => {});
      let sl;
      try { sl = await autoStart({ base, price, targetRatio: 0.5, explicitRangePct: widthS, sideline: side }); }
      catch (e) { sl = { error: String(e?.message ?? e).slice(0, 200) }; }
      out.sideline = { side, ...sl };
      if (sl.error || sl.skipped) {
        out.sidelineFailed = true;
      } else {
        await kv.set(SIDELINE.KEY, { side, since: Date.now(), widthPct: parseFloat(widthS.toFixed(2)), price, tickLowerPrice: sl.pool?.tickLowerPrice ?? null, tickUpperPrice: sl.pool?.tickUpperPrice ?? null }, { ex: 48 * 3600 }).catch(() => {});
        await saveRangeAndLowTrigger(out, price);
      }
      return out;
    }
    const blockState = { since: Date.now(), reason: isHigh ? 'high_exit' : 'two_consecutive_low_exits', swapped: null };
    await kv.set(BLOCK.KEY, blockState, { ex: 48 * 3600 }).catch(() => {});
    await kv.del('p2_pending_reopen').catch(() => {});
    out.reopenBlocked = true;
    // Un seul essai, JAMAIS retenté automatiquement (règle « aucune tx en double ») ; la page pools
    // signale un échec éventuel.
    try {
      const sr = await fetch(`${base}/api/${isHigh ? 'swap-usdc-weth' : 'swap-weth-usdc'}`, { method: 'POST', headers: authHeaders(), signal: AbortSignal.timeout(60000) });
      const sd = await sr.json();
      out.blockSwap = sd;
      blockState.swapped = !!(sd.ok && !sd.error);
    } catch (e) {
      out.blockSwap = { error: e.message };
      blockState.swapped = false;
    }
    await kv.set(BLOCK.KEY, blockState, { ex: 48 * 3600 }).catch(() => {});
    return out;
  }

  // Ratio effectif : soit le ratio cible fourni (swap forcé, Règles 2/3), soit (keepCurrentRatio,
  // Règle 1) les proportions WETH/USDC réellement présentes dans le wallet après la fermeture —
  // aucun swap forcé dans ce cas.
  let effectiveTargetRatio = targetRatio;
  if (keepCurrentRatio) {
    const [usdcBal, wethBal] = await Promise.all([getWalletUsdc(), getWalletWeth()]);
    const capital = usdcBal + wethBal * price;
    effectiveTargetRatio = capital > 0 ? (wethBal * price) / capital : 0.5;
    out.keptRatio = parseFloat(effectiveTargetRatio.toFixed(4));
  }

  // Spread check : marché trop agité → ne pas rouvrir tout de suite. Le capital reste dans le
  // wallet (non réinvesti) ; la position étant fermée, la Règle 1 la rouvrira au tick suivant dès
  // que le marché se sera calmé.
  const recentPrices = await getLastNPrices(20);
  if (recentPrices.length >= 10) {
    const minP   = Math.min(...recentPrices);
    const maxP   = Math.max(...recentPrices);
    const mid    = (minP + maxP) / 2;
    const spread = (maxP - minP) / mid * 100;
    out.spread = parseFloat(spread.toFixed(2));
    if (spread > 1.5) {
      out.reopenSkippedSpread = true;
      // Mémorise les paramètres de la réouverture voulue : la Règle 1 (aucune position) les
      // reprendra au tick suivant au lieu d'ouvrir en gardant les proportions du wallet.
      // highExit/since : après une sortie haute, l'attente est plafonnée (MAX_HIGH_EXIT_WAIT_MIN).
      await kv.set('p2_pending_reopen', {
        targetRatio: effectiveTargetRatio, rangeMultiplier, explicitRangePct,
        highExit: closeReason === 'high_trigger', since: Date.now(),
      }, { ex: 24 * 3600 }).catch(() => {});
      return out;
    }
  }

  // Rouvrir LP avec tout le capital disponible au ratio cible, au prix de marché réel.
  out.autoStart = await autoStart({ base, price, targetRatio: effectiveTargetRatio, rangeMultiplier, explicitRangePct });

  await saveRangeAndLowTrigger(out, price);
  await kv.del('p2_pending_reopen').catch(() => {});

  return out;
}

// Sauvegarde le range réouvert. Les anciennes bornes basse/haute (p2_live_range.lowTrigger/
// highTrigger) ont disparu avec le système de triggers de prix/K dynamique (05/10) — plus aucune
// règle n'en a besoin, les Règles 2/3 se décidant directement sur le ratio WETH de la position.
async function saveRangeAndLowTrigger(out, price) {
  if (!out.autoStart?.pool?.tickLowerPrice || !out.autoStart?.pool?.tickUpperPrice) return;
  const newRMin = out.autoStart.pool.tickLowerPrice;
  const newRMax = out.autoStart.pool.tickUpperPrice;
  await writeP2Range(newRMin, newRMax, price);
}

/**
 * Recrée une position LP avec toute la liquidité disponible au ratio de tendance.
 */
async function autoStart({ base, price, targetRatio = 0.5, rangeMultiplier = 4, explicitRangePct = null, sideline = null }) {
  const result = { action: 'auto_start' };

  // 1. Capital disponible = USDC + WETH dans le wallet. L'AERO réclamé par les Règles 2/3/5 reste
  // en AERO (14/10, jamais swappé avant la distribution de 6h) — il n'entre donc jamais dans ce
  // calcul et ne peut pas être redéployé par erreur dans une réouverture (incident du 13/10, qui
  // avait motivé une première version de cette protection basée sur une banque USDC séparée,
  // devenue inutile puisque l'AERO ne transite plus jamais par de l'USDC avant 6h).
  const [usdcBal, wethBal] = await Promise.all([getWalletUsdc(), getWalletWeth()]);
  const capital = usdcBal + wethBal * price;
  if (capital < 10) return { ...result, skipped: true, reason: `Capital insuffisant : $${capital.toFixed(2)}` };
  result.capital     = parseFloat(capital.toFixed(2));
  result.targetRatio = targetRatio;

  // 2. Range dynamique = rangeMultiplier × percentile 24h (min 2%, fallback 10%), ou explicitRangePct
  // si fourni (ex. Règle 2 : range actuel × 2, indépendant de la volatilité 24h).
  let p24h     = null;
  let rangePct;
  if (explicitRangePct !== null) {
    rangePct = parseFloat(explicitRangePct.toFixed(2));
  } else {
    const pct24h = await getPercentileRange();
    p24h = pct24h && pct24h.cnt >= 10 && pct24h.p05 > 0
      ? (pct24h.p95 - pct24h.p05) / pct24h.p05 * 100
      : null;
    rangePct = parseFloat((p24h !== null ? p24h * rangeMultiplier : 10).toFixed(2));
  }

  const halfFrac = rangePct / 200;
  const minPrice = parseFloat((price / (1 + halfFrac)).toFixed(2));
  const maxPrice = parseFloat((price * (1 + halfFrac)).toFixed(2));
  result.rangePct   = rangePct;
  result.percentile = p24h !== null ? parseFloat(p24h.toFixed(2)) : null;

  // 3. Créer la LP au ratio cible
  const poolRes = await fetch(`${base}/api/createPosition`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body:    JSON.stringify({
      amountUSDC:   capital,
      minPrice,
      maxPrice,
      currentPrice: price,
      rangePercent: rangePct,
      targetRatio,
      poolNum:      ALGO_CONFIG.POOL_NUM,
      exactBounds:  false,
      sideline,   // 'weth' | 'usdc' | null — range d'un seul côté (SIDELINE), ignoré sinon
    }),
    signal: AbortSignal.timeout(180000),
  });
  const pool = await poolRes.json();
  if (pool.error) return { ...result, error: `createPosition : ${pool.error}` };
  result.pool = { tickLowerPrice: pool.tickLowerPrice, tickUpperPrice: pool.tickUpperPrice };

  // Convertir le WETH résiduel en USDC (jamais en sideline : le wallet ne contient que de la poussière,
  // et aucun swap supplémentaire ne doit modifier le capital placé)
  if (!sideline) try {
    const swapRes  = await fetch(`${base}/api/swap-weth-usdc`, { method: 'POST', headers: authHeaders(), signal: AbortSignal.timeout(45000) });
    const swapData = await swapRes.json();
    if (swapData.ok && !swapData.skipped) result.wethSwapped = swapData.wethSwapped;
  } catch (_) {}

  // 5. Sauvegarder la config runtime (sans short)
  const Pa     = pool.tickLowerPrice;
  const Pb     = pool.tickUpperPrice;
  const sqrtPa = Math.sqrt(Pa);
  const sqrtPb = Math.sqrt(Pb);
  const P0_lp  = Math.sqrt(Pa * Pb);
  const L      = capital / (2 * Math.sqrt(P0_lp) - P0_lp / sqrtPb - sqrtPa);

  await kv.set(REDIS_KEYS.RUNTIME_CONFIG, {
    capital, rangePct, liquidityL: L,
    startedAt: new Date().toISOString(),
  }, { ex: 30 * 86400 });
  // Invalide le snapshot wethRatio/revenueGate (Règle 4) : sinon il resterait valable jusqu'à
  // 20 min après cette réouverture, calculé avec le liquidityL/range de l'ANCIENNE position — a
  // provoqué une boucle de 11 rouvertures en 38 min le 27/09 (Règle 4 se redéclenchant à tort sur un
  // wethRatio obsolète). Chaque réouverture passe par autoStart(), donc c'est le seul point commun
  // à toutes les règles (1, 2, 3, 4).
  await kv.del('p2_gate_snapshot').catch(() => {});
  await kv.del(REDIS_KEYS.POSITION_STATE);
  await kv.del(REDIS_KEYS.HEDGE_STATE);
  await kv.del(REDIS_KEYS.OOR_SINCE);
  await kv.set('p2_hedge_fees', 0, { ex: 30 * 86400 });

  // 6. Total au démarrage (Redis + Neon)
  try {
    const openingTotal = parseFloat(capital.toFixed(2));
    // openingLp = capital réellement déployé dans la LP, hors solde resté inutilisé dans le wallet
    // (résidu de swap/arrondi après createPosition + swap-weth-usdc)
    const [usdcDust, wethDust] = await Promise.all([getWalletUsdc(), getWalletWeth()]);
    const dustUsd  = usdcDust + wethDust * price;
    const openingLp = parseFloat(Math.max(0, capital - dustUsd).toFixed(2));
    await kv.set('p2_opening_total', openingTotal, { ex: 30 * 86400 });
    await kv.set('p2_opening_lp',   openingLp, { ex: 30 * 86400 });
    result.openingTotal = openingTotal;
    result.openingLp    = openingLp;

    if (process.env.DATABASE_URL && pool.tokenId) {
      const sql = neon(process.env.DATABASE_URL);
      await sql`UPDATE lp_events SET total_at_open = ${openingTotal} WHERE token_id = ${pool.tokenId} AND COALESCE(pool_num, 2) = 2`;
    }
  } catch (_) {}

  return result;
}

// Cycle court (29/10) : analyse de 215 cycles — un cycle de moins de ~4h ne rembourse pas son coût
// de rééquilibrage (swap + gas + perte à la sortie), même avec l'AERO. Depuis le 07/11, toute
// réouverture après une sortie (basse ou haute) est ouverte 2x plus large (plancher 1,5% appliqué
// avant le doublement) ; la Règle 5 (resserrage) attend MIN_CYCLE_HOURS pour ne pas défaire le x2.
const MIN_CYCLE_HOURS = 4;

function positionAgeHours(lpState) {
  const t = lpState?.created_at ? new Date(lpState.created_at).getTime() : NaN;
  return Number.isFinite(t) ? (Date.now() - t) / 3.6e6 : null;
}

// Sorties basses consécutives encore dans la fenêtre de LOW_BLOCK.WINDOW_H (horodatages en ms).
async function readLowStreak() {
  const arr = await kv.get(LOW_BLOCK.STREAK_KEY).catch(() => null);
  const now = Date.now();
  return Array.isArray(arr) ? arr.filter(t => Number.isFinite(t) && now - t < LOW_BLOCK.WINDOW_H * 3600000) : [];
}

// La position a-t-elle vraiment été fermée par runCollect ? (sinon on ne compte pas la sortie)
function collectClosedOk(c) {
  return !!c && !c.closeLPError && !c.closeLP?.error && !c.reopenSkippedCloseFailed;
}

// Largeur de réouverture d'un rééquilibrage (Règles 2/3) : 2 x percentile (plancher 1,5% avant
// doublement), quelle que soit la durée du cycle précédent. La Règle 5 resserre ensuite à 4h.
function rebalanceWidth(p24h) {
  return Math.max(p24h, LOW_LADDER.FLOOR) * 2;
}

/**
 * Point d'entrée principal, appelé depuis cron/route.js.
 */
export async function botLoop({ base, price }) {
  const result = { price, ts: new Date().toISOString() };

  if (!price) {
    result.skipped = true;
    result.reason  = 'prix indisponible';
    return result;
  }

  if (!BOT_ENABLED) {
    result.action = 'bot_disabled';
    await logBotTick(kv, result);
    return result;
  }

  // 1. État LP + config runtime + compteur de confirmation Règles 2/3 (en parallèle)
  const [lpState, rtConfig, oorCountRaw] = await Promise.all([
    readLpState(ALGO_CONFIG.POOL_NUM),
    kv.get(REDIS_KEYS.RUNTIME_CONFIG),
    kv.get('p2_oor_count').catch(() => null),
  ]);

  const hasLP   = !!(lpState && lpState.action2 === null);
  let rMin = hasLP ? parseFloat(lpState.range_min) : null;
  let rMax = hasLP ? parseFloat(lpState.range_max) : null;

  // Règle 4 (14/10 — remplace l'ancien claim périodique 24h glissantes ; complément gas revu le
  // 16/10) : une fois par jour à 6h Paris, réclame l'AERO encore en attente dans le gauge (rejoint
  // ce que les Règles 2/3/5 ont laissé en AERO dans la journée), swap la totalité du solde AERO du
  // wallet en USDC en un seul coup. Si le solde ETH natif du wallet vaut moins de 5$, complète
  // jusqu'à 5$ en prélevant sur ce gain AERO (pas un pourcentage fixe). Sur ce qui reste : le montant dû
  // (DAILY_DISTRIB, 5 %/mois) vers DESTINATION_WALLET, le reste reste en USDC dans le wallet. Gating par date Paris
  // (wasDailyAeroBatchDone), pas un intervalle glissant — ne se déclenche qu'une fois par jour, à
  // heure fixe.
  // 13/11 : tourne aussi sans position (blocage après sortie basse) — claimAero répond alors « skipped »
  // (aucune position en DB) et on convertit/distribue quand même l'AERO déjà présent dans le wallet.
  {
    const parisHour = parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hour12: false }).format(new Date()), 10);
    // Sans position : rattrapage dès que possible après 6h si la distribution du jour n'a pas été faite.
    if ((parisHour === 6 || (!hasLP && parisHour >= 6)) && !(await wasDailyAeroBatchDone(2).catch(() => false))) {
      result.dailyAeroBatch = await dailyAeroDistribution(base, price);
      // Ne marque "fait" que si ça a vraiment réussi, ou s'il n'y avait rien à distribuer —
      // sur un échec de swap (skipped: 'swap_failed'), on NE marque PAS, pour retenter au
      // prochain tick tant qu'on est encore dans l'heure 6h (20/10, voir dailyAeroDistribution).
      const batchOk = result.dailyAeroBatch?.ok || result.dailyAeroBatch?.skipped === 'insufficient';
      if (batchOk) await writeDailyAeroBatchDone(2).catch(() => {});
    }
  }

  // Claim des rewards USDC de l'Autopilot : jeudi matin uniquement, si le montant dépasse 0,50 $.
  try {
    const apClaim = await autopilotClaimThursday();
    if (apClaim) result.autopilotClaim = apClaim;
  } catch (e) { result.autopilotClaim = { error: String(e?.message ?? e).slice(0, 200) }; }

  // Virement externe resté en attente après un échec sûr (voir sendExternalUsdc) : on retente.
  try {
    const pendingExt = await retryPendingExternal();
    if (pendingExt) result.pendingExternal = pendingExt;
  } catch (_) {}

  // Range réel (fallback si absent de lpState, ex. juste après un retry-stake)
  if (hasLP && (rMin == null || isNaN(rMin))) {
    const lr = await readP2Range();
    if (lr?.min) {
      rMin = parseFloat(lr.min);
      rMax = parseFloat(lr.max);
      console.log(`[botLoop] range lu depuis p2_live_range: ${rMin}–${rMax}`);
    }
  }

  const centerPrice = (!isNaN(rMin) && !isNaN(rMax) && rMin > 0 && rMax > 0)
    ? Math.sqrt(rMin * rMax)
    : null;

  result.hasLP       = hasLP;
  result.rMin        = rMin ?? null;
  result.rMax        = rMax ?? null;
  result.centerPrice = centerPrice ? parseFloat(centerPrice.toFixed(2)) : null;
  result.poolNum     = ALGO_CONFIG.POOL_NUM;

  // 25/12 : un tick de reprise interrompu (limite de 300 s) peut laisser un état de blocage alors que la
  // position est déjà ouverte. Si la position est plus récente que le blocage, l'état est périmé : on l'efface
  // (sinon la sortie suivante le prendrait pour un blocage en cours).
  if (hasLP && lpState.created_at) {
    try {
      const openedAt = new Date(lpState.created_at).getTime();
      for (const key of [LOW_BLOCK.KEY, HIGH_BLOCK.KEY]) {
        const b = await kv.get(key).catch(() => null);
        if (b?.since && Number.isFinite(openedAt) && openedAt > b.since) {
          await kv.del(key).catch(() => {});
          (result.staleBlockCleared ??= []).push(key);
        }
      }
    } catch (_) {}
  }

  // Sideline (31/12) : une position d'un seul côté est volontairement à 100 % WETH ou 100 % USDC — les
  // Règles 2/3 et le rebalance de largeur ne doivent PAS s'appliquer. On ne regarde que : range traversé
  // (prix sorti par le côté opposé → capital converti) ou timeout SIDELINE.MAX_H, puis fermeture et
  // réouverture 50/50. Pas de confirmation sur plusieurs ticks (le sideline est un ordre limite).
  {
    const sl = await kv.get(SIDELINE.KEY).catch(() => null);
    if (sl) {
      if (!hasLP) {
        // Rien à surveiller : position fermée → on abandonne l'état, la Règle 1 rouvre en 50/50.
        await kv.del(SIDELINE.KEY).catch(() => {});
        result.sidelineCleared = true;
      } else {
        const ageH    = (Date.now() - (sl.since ?? 0)) / 3.6e6;
        const filled  = sl.side === 'weth' ? (rMax > 0 && price >= rMax) : (rMin > 0 && price <= rMin);
        const timeout = ageH >= SIDELINE.MAX_H;
        result.sideline = { side: sl.side, ageH: parseFloat(ageH.toFixed(2)), filled, timeout };
        if (!filled && !timeout) {
          result.action = 'sideline_wait';
          await logBotTick(kv, result);
          return result;
        }
        result.action = filled ? 'sideline_filled' : 'sideline_timeout';
        // Découpe AERO à la fermeture : type « basse » (25 %) si le prix a baissé (range WETH non vendu ou
        // range USDC acheté), type « haute » (40 %) sinon.
        const lowType = sl.side === 'weth' ? !filled : filled;
        result.collect = await runCollect(base, price, 0.5, filled ? 'sideline_filled' : 'sideline_timeout', 1, false, null, lowType, false, null, false);
        if (collectClosedOk(result.collect)) {
          await kv.del(SIDELINE.KEY).catch(() => {});
          await kv.del('p2_oor_count').catch(() => {});
          await kv.del('p2_oor_low').catch(() => {});
        }
        await logBotTick(kv, result);
        return result;
      }
    }
  }

  // Règles 2 et 3 : déclenchées sur le ratio WETH du POOL SEUL (18/10 — exclut les soldes wallet,
  // qui diluaient le ratio au fil du temps à mesure que l'USDC gardé par la distribution 6h
  // s'accumulait, empêchant ces règles de se redéclencher), confirmées sur 5 ticks consécutifs —
  // même compteur/dots que l'ancien système (p2_oor_count/p2_oor_low, affichés sur la page pools),
  // pour ne pas rebalancer sur un ratio qui ne fait que passer la frontière un instant. oorLow=true
  // (dots rouges) = Règle 2 (trigger bas) ; oorLow=false (dots cyan) = Règle 3.
  if (hasLP) {
    const wethRatio = (await getGateSnapshot(base, lpState, rtConfig, rMin, rMax, price))?.wethRatio ?? null;
    result.wethRatio = wethRatio;

    const inLowZone  = wethRatio !== null && wethRatio >= 0.95;
    const inHighZone = wethRatio !== null && wethRatio <= 0.05;

    if (inLowZone || inHighZone) {
      const newCount = (parseInt(oorCountRaw) || 0) + 1;
      await kv.set('p2_oor_count', newCount, { ex: 30 * 86400 });
      await kv.set('p2_oor_low', inLowZone ? 1 : 0, { ex: 30 * 86400 });
      result.oorCount = newCount;
      result.isOORLow = inLowZone;

      if (newCount < 5) {
        result.action = 'oor_waiting';
        await logBotTick(kv, result);
        return result;
      }

      await kv.del('p2_oor_count').catch(() => {});
      await kv.del('p2_oor_low').catch(() => {});

      if (inLowZone) {
        // Règle 2 : trigger bas (position quasi entièrement en WETH) — collecte AERO (25%
        // envoyé/75% gardé), ferme et rouvre à 75% WETH (swap forcé), largeur = percentile24h × 1.25.
        // Plancher 1.5% (04/10) : évite une range trop étroite si le percentile24h est anormalement
        // bas, qui ferait ressortir la position presque aussitôt, en boucle.
        const pctData2 = await getPercentileRange();
        const p24h2    = pctData2 && pctData2.cnt >= 10 && pctData2.p05 > 0
          ? (pctData2.p95 - pctData2.p05) / pctData2.p05 * 100
          : null;
        const width2 = rebalanceWidth(p24h2, lpState);
        result.action          = 'low_trigger';
        result.percentileRange = p24h2 !== null ? parseFloat(p24h2.toFixed(2)) : null;
        result.newRangePct     = parseFloat(width2.toFixed(2));
        // Blocage (07/11) : si une sortie basse a déjà eu lieu dans les dernières 24h sans sortie haute
        // entre-temps, cette 2e sortie basse consécutive ferme SANS rouvrir (backtest : chute réduite
        // d'environ 6 $ sur le 5/11). Reprise gérée par la Règle 1 une fois le prix calmé.
        // 12/11 : blocage dès la 1re sortie basse (reprise : 1 h d'attente et 60 min sans nouveau plus bas, voir Règle 1).
        const prevLow  = await readLowStreak();
        const blockNow = true;
        result.lowStreakPrev = prevLow.length;
        result.collect = await runCollect(base, price, 0.75, 'low_trigger', 1, false, width2, true, false, null, blockNow);
        if (collectClosedOk(result.collect)) {
          await kv.del(LOW_LADDER.KEY).catch(() => {});
          if (blockNow) { await kv.del(LOW_BLOCK.STREAK_KEY).catch(() => {}); result.lowBlocked = true; }
          else          { await kv.set(LOW_BLOCK.STREAK_KEY, [...prevLow, Date.now()], { ex: LOW_BLOCK.WINDOW_H * 3600 }).catch(() => {}); }
        }
        await logBotTick(kv, result);
        return result;
      }

      // Règle 3 : trigger haut (position quasi entièrement en USDC) — collecte AERO (40%
      // envoyé/60% gardé), ferme et BLOQUE la réouverture (24/11, miroir de la Règle 2 côté bas :
      // whipsaws mesurés en données réelles — ex. 4 sorties hautes en cascade le 22/11 en moins de
      // 4h, positions tenant 3,2h en moyenne après une sortie haute). Pendant le blocage, le capital
      // passe en WETH (pas USDC) pour ne pas rater la suite d'une hausse en cours — voir HIGH_BLOCK
      // dans cronKv.js. Pas de largeur à calculer ici : la Règle 1 rouvrira à largeur normale (×1,
      // jamais élargie côté haut — backtest du 12/11 : ×2 perdait ~7$ en moyenne).
      const pctData3 = await getPercentileRange();
      const p24h3    = pctData3 && pctData3.cnt >= 10 && pctData3.p05 > 0
        ? (pctData3.p95 - pctData3.p05) / pctData3.p05 * 100
        : null;
      result.action          = 'high_trigger';
      result.percentileRange = p24h3 !== null ? parseFloat(p24h3.toFixed(2)) : null;
      result.collect = await runCollect(base, price, 0.25, 'high_trigger', 1, false, null, false, false, null, 'high');
      // Une sortie haute casse la série de sorties basses consécutives, et abandonne toute échelle
      // x3/x2 en cours (la prochaine réouverture vient d'un blocage haut tout neuf, pas de la Règle 2).
      if (collectClosedOk(result.collect)) {
        await kv.del(LOW_BLOCK.STREAK_KEY).catch(() => {});
        await kv.del(LOW_LADDER.KEY).catch(() => {});
      }
      await logBotTick(kv, result);
      return result;
    }

    // Ratio hors des deux zones → reset compteur
    if (oorCountRaw) { await kv.del('p2_oor_count').catch(() => {}); await kv.del('p2_oor_low').catch(() => {}); }

    // Rebalance sans swap (30/11) : à chaque tick, si le percentile24h s'écarte d'au moins ROLL_PT point(s)
    // de la référence (= range actuel / multiple en cours), dans un sens ou dans l'autre, on re-cale le range
    // à max(p24h, plancher) × multiple, SANS swap (mêmes proportions WETH/USDC). Le multiple est celui de
    // l'échelle : après une sortie basse ×3 pendant T1_H heures puis ×2 ; après une sortie haute ×2 en
    // permanence (échelle « perm »). Sans clé d'échelle (démarrage manuel), on se comporte comme ×2 permanent.
    // La Règle 5 (shrink en moitié haute) est supprimée : ce rebalance la remplace.
    if (!isNaN(rMin) && !isNaN(rMax)) {
      const rangePctActuel5 = (rMax - rMin) / rMin * 100;
      const pctData5        = await getPercentileRange();
      const p24h5           = pctData5 && pctData5.cnt >= 10 && pctData5.p05 > 0
        ? (pctData5.p95 - pctData5.p05) / pctData5.p05 * 100
        : null;
      const upperHalf5 = rMax > rMin && price > 0 && (price - rMin) / (rMax - rMin) > 0.5;
      const MIN_DIFF_PT = 0.05; // évite un rebalance « à vide » si la largeur cible = la largeur actuelle

      const ladder = await kv.get(LOW_LADDER.KEY).catch(() => null);
      const perm   = !ladder || !!ladder.perm;
      // Diagnostic (visible dans botMetrics / debug-kv) : état de l'échelle à chaque tick.
      result.ladderDiag = !ladder ? 'absent' : {
        stage: ladder.stage ?? 0,
        perm,
        ref: ladder.refP24h ?? null,
        ageH: parseFloat(((Date.now() - (ladder.since ?? 0)) / 3.6e6).toFixed(1)),
        p24h: p24h5 !== null ? parseFloat(p24h5.toFixed(2)) : null,
        range: parseFloat(rangePctActuel5.toFixed(2)),
        upperHalf: upperHalf5,
      };
      if (p24h5 !== null && Number.isFinite(rangePctActuel5)) {
        let curStage = perm ? 1 : (ladder.stage ?? 0);
        const ladderBase = ladder ? { since: ladder.since, perm: !!ladder.perm } : null;
        const keepLadder = () => ladderBase
          ? kv.set(LOW_LADDER.KEY, { ...ladderBase, stage: curStage, refP24h: p24h5 }, { ex: 72 * 3600 }).catch(() => {})
          : Promise.resolve();

        // Passage ×3 → ×2 après T1_H heures (échelle de reprise après sortie basse uniquement).
        // Ignoré quand MUL0 === MUL1 (x1 partout, 30/11) : le passage d'étape ne change rien à la
        // largeur cible et provoquait un rebalance inutile toutes les 6 h ; seul ROLL_PT déclenche.
        if (!perm && curStage === 0 && LOW_LADDER.MUL0 !== LOW_LADDER.MUL1) {
          const ladAgeH = (Date.now() - (ladder.since ?? 0)) / 3.6e6;
          if (ladAgeH >= LOW_LADDER.T1_H) {
            const widthL = Math.max(p24h5, LOW_LADDER.FLOOR) * LOW_LADDER.MUL1;
            curStage = 1;
            if (Math.abs(rangePctActuel5 - widthL) > MIN_DIFF_PT) {
              // 05/12 : un rebalance n'est pas urgent — si le marché est agité (spread > 1,5 % sur les 20
              // derniers prix), on garde la position et on réessaie au tick suivant, au lieu de fermer puis
              // de rester hors position faute de pouvoir rouvrir (spread check de runCollect).
              if (await rebalanceSpreadTooHigh(result)) {
                result.action = 'rebalance_spread_skip';
                await logBotTick(kv, result);
                return result;
              }
              result.action          = 'ladder_shrink';
              result.ladderStage     = 1;
              result.rangePctActuel  = parseFloat(rangePctActuel5.toFixed(2));
              result.percentileRange = parseFloat(p24h5.toFixed(2));
              result.newRangePct     = parseFloat(widthL.toFixed(2));
              result.collect = await runCollect(base, price, 0.5, 'width_shrink_rebalance', 1, true, widthL, true, false, 'width_shrink_25pct');
              if (collectClosedOk(result.collect)) await keepLadder();
              await logBotTick(kv, result);
              return result;
            }
            // Range déjà au bon niveau : on passe simplement à l'étape ×2.
            await keepLadder();
          }
        }

        // Rebalance ±ROLL_PT vs la référence, au multiple en cours.
        const mult   = curStage === 0 ? LOW_LADDER.MUL0 : LOW_LADDER.MUL1;
        const curRef = rangePctActuel5 / mult;
        if (result.ladderDiag && typeof result.ladderDiag === 'object') result.ladderDiag.refUsed = parseFloat(curRef.toFixed(2));
        if (Math.abs(p24h5 - curRef) >= LOW_LADDER.ROLL_PT) {
          const widthR = Math.max(p24h5, LOW_LADDER.FLOOR) * mult;
          if (Math.abs(rangePctActuel5 - widthR) > MIN_DIFF_PT) {
            // 05/12 : un rebalance n'est pas urgent — si le marché est agité (spread > 1,5 % sur les 20
            // derniers prix), on garde la position et on réessaie au tick suivant, au lieu de fermer puis
            // de rester hors position faute de pouvoir rouvrir (spread check de runCollect).
            if (await rebalanceSpreadTooHigh(result)) {
              result.action = 'rebalance_spread_skip';
              await logBotTick(kv, result);
              return result;
            }
            result.action          = 'ladder_rolldown';
            result.ladderStage     = curStage;
            result.rangePctActuel  = parseFloat(rangePctActuel5.toFixed(2));
            result.percentileRange = parseFloat(p24h5.toFixed(2));
            result.newRangePct     = parseFloat(widthR.toFixed(2));
            result.collect = await runCollect(base, price, 0.5, 'width_shrink_rebalance', 1, true, widthR, true, false, 'width_shrink_25pct');
            if (collectClosedOk(result.collect)) await keepLadder();
            await logBotTick(kv, result);
            return result;
          }
        }
      }
    }
  }

  // Règle 1 : aucune position → auto-start
  if (!hasLP) {
    // Vérifier si Redis est désynchronisé (position active en DB, Redis dit CLOSE_OK) — mais ne
    // restaure cette ligne que si le NFT existe encore réellement on-chain avec de la liquidité.
    // Sans cette vérification, une ligne lp_events restée bloquée à action2 IS NULL (ex. l'UPDATE
    // de closePositions censé marquer CLOSE_OK n'a pas matché, alors que le NFT a bien été brûlé)
    // est restaurée en Redis à chaque tick pour toujours — ce qui bloque la Règle 1 indéfiniment
    // (incident du 05/10 : "execution reverted: ID" sur la page pools, aucune réouverture).
    try {
      const sqlCheck = neon(process.env.DATABASE_URL);
      const dbRows = await sqlCheck`
        SELECT * FROM lp_events
        WHERE action1 = 'CREATE_OK' AND action2 IS NULL AND token_id IS NOT NULL
          AND COALESCE(pool_num, 2) = ${ALGO_CONFIG.POOL_NUM}
        ORDER BY id DESC LIMIT 1
      `;
      const staleTokenId = dbRows[0]?.token_id;
      if (staleTokenId) {
        let stillExists = false;
        try {
          const posHex = await ethCall(NFPM_ADDRESS, '0x99fbab88' + BigInt(staleTokenId).toString(16).padStart(64, '0'));
          const hex = posHex.startsWith('0x') ? posHex.slice(2) : posHex;
          const liquidityHex = hex.slice(7 * 64, 8 * 64);
          stillExists = liquidityHex ? BigInt('0x' + liquidityHex) > 0n : false;
        } catch (e) {
          // "execution reverted" = réponse ferme de la blockchain (NFT brûlé, pas une panne réseau)
          stillExists = !/revert/i.test(e.message ?? '');
        }
        if (stillExists) {
          await writeLpState(ALGO_CONFIG.POOL_NUM, dbRows[0]);
          result.action = 'redis_restored';
          await logBotTick(kv, result);
          return result;
        }
        // Ligne DB périmée (NFT confirmé disparu) : la clôturer pour de bon, sinon elle revient à
        // chaque tick et la Règle 1 ne peut plus jamais s'exécuter.
        try {
          await sqlCheck`UPDATE lp_events SET action2 = 'CLOSE_OK', closed_at = NOW(), close_reason = 'orphan_stale_row'
                          WHERE token_id = ${staleTokenId} AND action1 = 'CREATE_OK' AND action2 IS NULL`;
        } catch (_) {}
      }
    } catch (_) {}

    // Blocage après une sortie basse (07/11 ; dès la 1re depuis le 12/11) : on ne rouvre qu'après
    // LOW_BLOCK.MIN_H d'attente ET LOW_BLOCK.NO_NEW_LOW_MIN minutes sans nouveau plus bas.
    // Garde-fou : reprise forcée au bout de LOW_BLOCK.MAX_H même sans calme, pour ne pas rester
    // inactif indéfiniment. Reprise à 50 % de WETH, range = 2 x percentile (swap fait par createPosition).
    const lowBlock = await kv.get(LOW_BLOCK.KEY).catch(() => null);
    if (lowBlock) {
      const waitedH  = (Date.now() - (lowBlock.since ?? 0)) / 3.6e6;
      const rangePct = await getRecentRangePct(LOW_BLOCK.CALM_MIN);
      // 12/11 : « calme » = pas de nouveau plus bas depuis LOW_BLOCK.NO_NEW_LOW_MIN minutes
      // (plus bas des prix CRON depuis le début du blocage ; null → pas calme, reprise forcée à MAX_H).
      const lowSince = await getLowSince(lowBlock.since ?? 0);
      const minSinceLow = lowSince ? (Date.now() - lowSince.ts) / 60000 : null;
      const calm     = minSinceLow !== null && minSinceLow >= LOW_BLOCK.NO_NEW_LOW_MIN;
      const forced   = waitedH >= LOW_BLOCK.MAX_H;
      result.lowBlock = {
        waitedH:  parseFloat(waitedH.toFixed(2)),
        rangePct: rangePct !== null ? parseFloat(rangePct.toFixed(2)) : null,
        lowPrice: lowSince ? lowSince.price : null,
        minSinceLow: minSinceLow !== null ? Math.round(minSinceLow) : null,
        calm, forced,
      };
      // 22/12 : si le prix remonte de BOUNCE_PCT % au-dessus du plus bas depuis la sortie basse, on rouvre sans
      // attendre la fin du délai (la remontée ne se rattrape plus sinon). Même reprise que d'habitude.
      const bounce = !!lowSince && price > 0 && price >= lowSince.price * (1 + LOW_BLOCK.BOUNCE_PCT / 100);
      if (bounce) result.lowBlock.bounce = true;
      if (!bounce && (waitedH < LOW_BLOCK.MIN_H || (!calm && !forced))) {
        result.action = 'low_block_wait';
        await logBotTick(kv, result);
        return result;
      }
      const pctDataB = await getPercentileRange();
      const p24hB    = pctDataB && pctDataB.cnt >= 10 && pctDataB.p05 > 0
        ? (pctDataB.p95 - pctDataB.p05) / pctDataB.p05 * 100
        : null;
      // 12/11 : reprise en x3 (échelle x3 → x2 → x1, voir LOW_LADDER et Règle 5).
      const widthB = Math.max(p24hB, LOW_LADDER.FLOOR) * LOW_LADDER.MUL0;
      result.autoStart = await autoStart({ base, price, targetRatio: 0.5, explicitRangePct: widthB });
      if (!result.autoStart.skipped && !result.autoStart.error) {
        await kv.set(LOW_LADDER.KEY, { since: Date.now(), stage: 0, refP24h: p24hB }, { ex: 72 * 3600 }).catch(() => {});
        await saveRangeAndLowTrigger(result, price);
        await kv.del(LOW_BLOCK.KEY).catch(() => {});
        await kv.del('p2_pending_reopen').catch(() => {});
      }
      result.action = result.autoStart.skipped ? 'auto_start_skipped' : 'low_block_resumed';
      await logBotTick(kv, result);
      return result;
    }

    // Blocage après une sortie haute (24/11) : miroir du blocage bas ci-dessus, avec un garde-fou
    // plus court (HIGH_BLOCK.MAX_H, 6h au lieu de 12h) — rater la suite d'une vraie hausse coûte plus
    // cher que rater un creux, donc on force la reprise plus vite si le calme ne vient pas. Reprise à
    // 50% WETH, largeur normale ×1 (jamais élargie côté haut, voir Règle 3).
    const highBlock = await kv.get(HIGH_BLOCK.KEY).catch(() => null);
    if (highBlock) {
      const waitedH  = (Date.now() - (highBlock.since ?? 0)) / 3.6e6;
      const highSince = await getHighSince(highBlock.since ?? 0);
      const minSinceHigh = highSince ? (Date.now() - highSince.ts) / 60000 : null;
      const calm     = minSinceHigh !== null && minSinceHigh >= HIGH_BLOCK.NO_NEW_HIGH_MIN;
      const forced   = waitedH >= HIGH_BLOCK.MAX_H;
      result.highBlock = {
        waitedH:  parseFloat(waitedH.toFixed(2)),
        highPrice: highSince ? highSince.price : null,
        minSinceHigh: minSinceHigh !== null ? Math.round(minSinceHigh) : null,
        calm, forced,
      };
      // Filet de sécurité (14/12) : le capital est en WETH (swapped) ; si le prix passe HIGH_BLOCK.STOP_PCT %
      // sous le plus haut atteint depuis la sortie haute, on repasse tout en USDC puis on attend la fin du
      // délai habituel pour rouvrir. Marqué « stopped » AVANT l'envoi : un seul essai, jamais retenté.
      if (highBlock.swapped === true && !highBlock.stopped && highSince && price > 0
          && price < highSince.price * (1 - HIGH_BLOCK.STOP_PCT / 100)) {
        await kv.set(HIGH_BLOCK.KEY, { ...highBlock, stopped: true, stopAt: Date.now(), stopPrice: price, stopSwapOk: null }, { ex: 48 * 3600 }).catch(() => {});
        try {
          const sr = await fetch(`${base}/api/swap-weth-usdc`, { method: 'POST', headers: authHeaders(), signal: AbortSignal.timeout(60000) });
          const sd = await sr.json();
          result.highStopSwap = sd;
          await kv.set(HIGH_BLOCK.KEY, { ...highBlock, stopped: true, stopAt: Date.now(), stopPrice: price, stopSwapOk: !!(sd.ok && !sd.error) }, { ex: 48 * 3600 }).catch(() => {});
        } catch (e) {
          result.highStopSwap = { error: e.message };
        }
        result.action = 'high_stop_sold';
        await logBotTick(kv, result);
        return result;
      }
      if (waitedH < HIGH_BLOCK.MIN_H || (!calm && !forced)) {
        result.action = 'high_block_wait';
        await logBotTick(kv, result);
        return result;
      }
      const pctDataH = await getPercentileRange();
      const p24hH    = pctDataH && pctDataH.cnt >= 10 && pctDataH.p05 > 0
        ? (pctDataH.p95 - pctDataH.p05) / pctDataH.p05 * 100
        : null;
      const widthH = Math.max(p24hH, LOW_LADDER.FLOOR) * LOW_LADDER.MULH; // 30/11 : ×2 permanent côté haut
      result.autoStart = await autoStart({ base, price, targetRatio: 0.5, explicitRangePct: widthH });
      if (!result.autoStart.skipped && !result.autoStart.error) {
        await saveRangeAndLowTrigger(result, price);
        await kv.set(LOW_LADDER.KEY, { since: Date.now(), stage: 1, perm: true, refP24h: p24hH }, { ex: 72 * 3600 }).catch(() => {});
        await kv.del(HIGH_BLOCK.KEY).catch(() => {});
        await kv.del('p2_pending_reopen').catch(() => {});
      }
      result.action = result.autoStart.skipped ? 'auto_start_skipped' : 'high_block_resumed';
      await logBotTick(kv, result);
      return result;
    }

    // Réouverture retardée par le spread check (Règles 2/3) : lue ici car elle sert aussi au plafond.
    const pending = await kv.get('p2_pending_reopen').catch(() => null);

    // Spread check : marché trop agité → attendre. Sauf après une sortie haute (montée, 04/11) :
    // l'attente est plafonnée à MAX_HIGH_EXIT_WAIT_MIN minutes, puis on rouvre malgré l'agitation
    // pour ne pas rater la hausse. Sortie basse : attente inchangée.
    const MAX_HIGH_EXIT_WAIT_MIN = 10;
    const highWaitExpired = !!pending?.highExit && (Date.now() - (pending.since ?? 0)) >= MAX_HIGH_EXIT_WAIT_MIN * 60000;
    const recentPrices = await getLastNPrices(20);
    if (recentPrices.length >= 10) {
      const minP   = Math.min(...recentPrices);
      const maxP   = Math.max(...recentPrices);
      const mid    = (minP + maxP) / 2;
      const spread = (maxP - minP) / mid * 100;
      result.spread = parseFloat(spread.toFixed(2));
      if (spread > 1.5 && !highWaitExpired) {
        result.action = 'auto_start_spread_skip';
        await logBotTick(kv, result);
        return result;
      }
      if (spread > 1.5 && highWaitExpired) result.spreadWaitCapped = true;
    }

    // Règle 1 : aucune position → ouvre en gardant les proportions WETH/USDC déjà présentes dans
    // le wallet (pas de swap forcé), largeur = percentile24h brut. Sauf si une réouverture a été
    // retardée par le spread check (Règles 1/2/3) : on reprend alors exactement ses paramètres au
    // lieu de repartir de zéro.
    if (pending) {
      result.autoStart = await autoStart({
        base, price,
        targetRatio:      pending.targetRatio ?? 0.5,
        rangeMultiplier:  pending.rangeMultiplier ?? 1,
        explicitRangePct: pending.explicitRangePct ?? null,
      });
      result.pendingReopen = true;
      if (!result.autoStart.skipped && !result.autoStart.error) {
        await saveRangeAndLowTrigger(result, price);
        await kv.del('p2_pending_reopen').catch(() => {});
        await kv.del(LOW_LADDER.KEY).catch(() => {});
      }
    } else {
      // Garder les proportions WETH/USDC déjà présentes dans le wallet (aucune LP à fermer ici,
      // donc lues directement, pas via keepCurrentRatio de runCollect) — plafonnées à 70/30 (05/10) :
      // un ratio trop loin de 50/50 force le centre du range (étroit, percentile24h) à se placer
      // presque collé à un bord, où le ratio "correct" est hyper-sensible au prix — tout mouvement
      // pendant les ~30-60s de swaps/confirmations du mint peut alors laisser une grosse part du
      // capital non déployée (incident du 05/10 : $281 sur $607 restés inutilisés dans le wallet).
      const [usdcBal1, wethBal1] = await Promise.all([getWalletUsdc(), getWalletWeth()]);
      const capital1   = usdcBal1 + wethBal1 * price;
      const rawRatio1  = capital1 > 0 ? (wethBal1 * price) / capital1 : 0.5;
      const keptRatio1 = Math.min(0.70, Math.max(0.30, rawRatio1));
      result.rawKeptRatio = parseFloat(rawRatio1.toFixed(4));
      result.keptRatio    = parseFloat(keptRatio1.toFixed(4));

      // Largeur = max(percentile24h, 1.5% plancher absolu) — plancher ajouté le 04/10 (incident où
      // percentile24h est tombé à 0.47%, donnant une range si étroite que la position ressortait
      // presque aussitôt, en boucle).
      const pctData1 = await getPercentileRange();
      const p24h1    = pctData1 && pctData1.cnt >= 10 && pctData1.p05 > 0
        ? (pctData1.p95 - pctData1.p05) / pctData1.p05 * 100
        : null;
      const width1   = Math.max(p24h1, LOW_LADDER.FLOOR) * LOW_LADDER.MULH;
      result.autoStart = await autoStart({ base, price, targetRatio: keptRatio1, explicitRangePct: width1 });
      if (!result.autoStart.skipped && !result.autoStart.error) {
        await saveRangeAndLowTrigger(result, price);
        await kv.del(LOW_LADDER.KEY).catch(() => {});
      }
    }
    result.action    = result.autoStart.skipped ? 'auto_start_skipped' : 'auto_started';
    await logBotTick(kv, result);
    return result;
  }

  // En range, position active → rien à faire
  result.action = 'in_range_ok';

  await logBotTick(kv, result);
  return result;
}

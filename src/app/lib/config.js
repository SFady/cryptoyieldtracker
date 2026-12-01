export const POOL_ADDRESS   = process.env.POOL_ADDRESS   ?? "0xb2cc224c1c9fee385f8ad6a55b4d94e92359dc59";
// Migration Aerodrome → Aero (22/10) : nouveau pool WETH/USDC du protocole fusionné, confirmé
// on-chain (token0=WETH, token1=USDC, factory=0x9cb22058...ad07a76). L'ancien pool Aerodrome legacy
// était 0x3fe04a59ebd38cf06080a6f60a98d124eb59392a.
export const POOL_ADDRESS_2 = process.env.POOL_ADDRESS_2 ?? "0x4A7af46bC8aBc00048c6c7920a1488DAF568366c";
// Nouveau NFPM du protocole fusionné (confirmé : nfpm.factory() pointe vers la factory ci-dessus).
// Ancien NFPM Aerodrome legacy : 0xe1f8cd9ac4e4a65f54f38a5cdafca44f6dd68b53.
// Paramétrable (28/10, même repli que POOL_ADDRESS_2 ci-dessus) : tant que la variable d'env n'est
// pas posée sur Vercel, cette ligne renvoie exactement la même adresse qu'avant — aucun changement
// de comportement pour la pool2 en prod.
export const NFPM_ADDRESS   = process.env.NFPM_ADDRESS   ?? "0x4857DB576eE0e45F10525eC59527BfD10beeC60b";
// Gauge du pool WETH/USDC ci-dessus (confirmé : gauge.pool() == POOL_ADDRESS_2). En dur plutôt que
// résolu dynamiquement via VOTER.gauges(pool) — cette fonction revert sur le nouveau Voter du
// protocole fusionné (interface différente, jamais trouvé l'équivalent qui marche). Un seul pool/
// gauge géré ici, pas besoin de résolution dynamique.
// Paramétrable (28/10), même repli sans danger que ci-dessus : valeur par défaut identique à celle
// déjà en dur tant que GAUGE_ADDRESS_2 n'est pas défini dans l'environnement Vercel.
export const GAUGE_ADDRESS_2 = process.env.GAUGE_ADDRESS_2 ?? "0x46a9dCa72D78366571bE583aa69C1DC16E6889fB";

// Pool3 (25/10) : dormante, jamais activée (cron pas câblé, pas de PRIVATE_KEY_3 configurée dans ce
// repo) — adresses paramétrables via variables d'env pour préparer le terrain sans rien lancer.
// Repli sur celles de la pool2 par défaut, pour que getPoolAddress(3)/getGaugeAddress(3) renvoient
// toujours une adresse valide tant qu'aucune vraie pool3 n'est configurée (plutôt que de se rabattre
// silencieusement sur POOL_ADDRESS, la pool 1 legacy, sans rapport).
// Valeur initiale de la pool 2 (WETH/USDC) en $ : référence fixe pour un gain cumulé depuis le début.
// Renvoyée par /api/positions2 (initialPoolValue) ; la valeur d'ouverture de chaque position reste inchangée.
export const INITIAL_POOL2_VALUE = 448.86;

// Prix initial du WETH (en $) associé à cette valeur initiale de la pool 2 : référence fixe pour
// comparer le prix actuel. Renvoyé par /api/positions2 (initialWethPrice).
export const INITIAL_POOL2_WETH_PRICE = 1657.44;

// Part de WETH dans la valeur initiale de la pool 2 (0.5 = départ à 50/50) : sert au repère « hold de la
// même répartition » (part WETH × coef prix + part USDC). Renvoyé par /api/positions2 (initialWethShare).
export const INITIAL_POOL2_WETH_SHARE = 0.5;

export const POOL_ADDRESS_3  = process.env.POOL_ADDRESS_3  ?? POOL_ADDRESS_2;
export const GAUGE_ADDRESS_3 = process.env.GAUGE_ADDRESS_3 ?? GAUGE_ADDRESS_2;

export function getPoolAddress(poolNum) {
  if (poolNum === 3) return POOL_ADDRESS_3;
  if (poolNum === 2) return POOL_ADDRESS_2;
  return POOL_ADDRESS;
}

export function getGaugeAddress(poolNum) {
  return poolNum === 3 ? GAUGE_ADDRESS_3 : GAUGE_ADDRESS_2;
}

import { neon } from "@neondatabase/serverless";
import { DAILY_DISTRIB } from "../../lib/cronKv";

export const runtime = "nodejs";

const sql = neon(process.env.DATABASE_URL);

export async function GET() {
  try {
    let rows;
    try {
      // weth_price_close (13/11) : colonne créée à la 1re fermeture suivante ; absente avant → repli.
      try {
        rows = await sql`
          SELECT id, token_id, pool_num, total_at_open, usdc_on_close, close_reason, fees_usdc, weth_price, weth_price_close, range_min, range_max, range_pct, created_at, closed_at
          FROM lp_events
          WHERE action1 = 'CREATE_OK'
            AND COALESCE(pool_num, 2) = 2
            AND created_at >= '2026-12-01 00:00:00+01'
            AND (closed_at IS NULL OR closed_at > '2026-12-01 00:00:00+01')
          ORDER BY id DESC
          LIMIT 200
        `;
      } catch (_) {
        rows = await sql`
          SELECT id, token_id, pool_num, total_at_open, usdc_on_close, close_reason, fees_usdc, weth_price, NULL AS weth_price_close, range_min, range_max, range_pct, created_at, closed_at
          FROM lp_events
          WHERE action1 = 'CREATE_OK'
            AND COALESCE(pool_num, 2) = 2
            AND created_at >= '2026-12-01 00:00:00+01'
            AND (closed_at IS NULL OR closed_at > '2026-12-01 00:00:00+01')
          ORDER BY id DESC
          LIMIT 200
        `;
      }
    } catch (_) {
      // close_reason/fees_usdc pas encore migrées en prod
      rows = await sql`
        SELECT id, token_id, pool_num, total_at_open, usdc_on_close, NULL AS close_reason, NULL AS fees_usdc, weth_price, range_min, range_max, range_pct, created_at, closed_at
        FROM lp_events
        WHERE action1 = 'CREATE_OK'
          AND COALESCE(pool_num, 2) = 2
          AND created_at >= '2026-12-01 00:00:00+01'
          AND (closed_at IS NULL OR closed_at > '2026-12-01 00:00:00+01')
        ORDER BY id DESC
        LIMIT 200
      `;
    }

    // Transferts vers le wallet externe (sorties Règles 2/3/1e/1f, claims AERO manuel, matinal 7h
    // [désactivé] ou périodique 24h [Règle 5]) — à réintégrer dans usdc_on_close, sinon le montant
    // envoyé apparaît comme une perte alors qu'il est juste déplacé hors du wallet du bot. Fenêtre =
    // toute la durée de vie du cycle (created_at → closed_at), pas seulement les minutes précédant
    // la fermeture : un claim survenant en plein milieu d'un cycle doit aussi être réintégré.
    let transfers = [];
    try {
      transfers = await sql`
        SELECT amount_usdc, pool_num, created_at
        FROM dest_transfers
        WHERE source IN ('edge_low_25pct', 'edge_high_50pct', 'claimAero', 'morning_claim_25pct', 'periodic_24h_claim', 'width_shrink_25pct')
        ORDER BY created_at ASC
      `;
    } catch (_) {}

    // Claims AERO manuel/matinal (getReward hors fermeture) — fees_usdc y stocke le delta complet
    // (part envoyée + part gardée dans le wallet), matché précisément par token_id.
    let aeroClaimByToken = {};
    try {
      const claimRows = await sql`
        SELECT token_id, fees_usdc
        FROM lp_events
        WHERE action1 = 'AERO_CLAIM' AND COALESCE(pool_num, 2) = 2 AND fees_usdc IS NOT NULL
      `;
      for (const c of claimRows) {
        aeroClaimByToken[c.token_id] = (aeroClaimByToken[c.token_id] ?? 0) + parseFloat(c.fees_usdc);
      }
    } catch (_) {}

    // Prix de sortie des anciens cycles (colonne weth_price_close absente) : approximé par le prix
    // d'ouverture de la position suivante si elle a rouvert moins de 5 min après (shrinks, sorties
    // hautes). Après un blocage (réouverture des heures plus tard), pas d'approximation → null.
    const byOpen = [...rows].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    const closePriceApprox = (r) => {
      if (!r.closed_at) return null;
      const c = new Date(r.closed_at).getTime();
      const next = byOpen.find(x => (x.pool_num ?? 2) === (r.pool_num ?? 2) && new Date(x.created_at).getTime() > new Date(r.created_at).getTime());
      if (!next || next.weth_price === null) return null;
      const gap = new Date(next.created_at).getTime() - c;
      return gap >= -60000 && gap <= 5 * 60000 ? parseFloat(next.weth_price) : null;
    };

    const rowsById = Object.fromEntries(rows.map(r => [r.id, new Date(r.closed_at ?? r.created_at).getTime()]));
    const results = rows.map(r => {
      const before = r.total_at_open !== null ? parseFloat(r.total_at_open) : null;
      let after    = r.usdc_on_close !== null ? parseFloat(r.usdc_on_close) : null;

      // sentOut : part effectivement sortie du wallet (edge_low/high + claims) — à réintégrer dans
      // "after", sinon l'argent envoyé apparaît comme une perte alors qu'il est juste déplacé.
      let sentOut = 0;
      if (after !== null) {
        const openAt  = new Date(r.created_at).getTime();
        const closeAt = r.closed_at ? new Date(r.closed_at).getTime() : Date.now();
        for (const t of transfers) {
          if ((t.pool_num ?? 2) !== (r.pool_num ?? 2)) continue;
          const tAt = new Date(t.created_at).getTime();
          if (tAt >= openAt && tAt <= closeAt) sentOut += parseFloat(t.amount_usdc);
        }
      }
      if (sentOut > 0) after = parseFloat((after + sentOut).toFixed(6));

      // Fees affichées = AERO collecté à la fermeture (fees_usdc) + AERO des claims manuel/matinal
      // sur cette position (delta complet, envoyé + gardé) — edge_low/high ne sont PAS réajoutés
      // ici, ils sont déjà comptés dans fees_usdc (même close event).
      const claimTotal = aeroClaimByToken[r.token_id] ?? 0;
      const aeroUsdc    = (r.fees_usdc !== null ? parseFloat(r.fees_usdc) : 0) + claimTotal;

      // 29/10 : l'AERO n'est pas dans usdc_on_close (il reste en AERO dans le wallet jusqu'à la
      // distribution de 6h, qui en envoie 25% au wallet externe). On compte les 75% gardés dans le
      // wallet, affichés dans la colonne Fees et ajoutés au gain. (Léger doublon avec le résidu AERO
      // vendu à la fermeture, déjà dans "after" : quelques centimes.)
      const aeroKept = parseFloat((aeroUsdc * 0.75).toFixed(6));
      const delta = (before !== null && after !== null) ? parseFloat((after - before + aeroKept).toFixed(2)) : null;
      return {
        id:         r.id,
        tokenId:    r.token_id,
        poolNum:    r.pool_num ?? 2,
        date:       new Date(r.created_at).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" }),
        closedDate: r.closed_at ? new Date(r.closed_at).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" }) : null,
        before,
        after,
        aeroUsdc: (r.fees_usdc !== null || claimTotal > 0) ? aeroKept : null,
        delta,
        closeReason: r.close_reason,
        wethPriceAtOpen: r.weth_price !== null ? parseFloat(r.weth_price) : null,
        wethPriceAtClose: r.weth_price_close !== null && r.weth_price_close !== undefined ? parseFloat(r.weth_price_close) : closePriceApprox(r),
        wethPriceAtCloseApprox: (r.weth_price_close === null || r.weth_price_close === undefined) && closePriceApprox(r) !== null,
        rangeMin: r.range_min !== null ? parseFloat(r.range_min) : null,
        rangeMax: r.range_max !== null ? parseFloat(r.range_max) : null,
        rangePct: r.range_pct !== null ? parseFloat(r.range_pct) : null,
      };
    });

    // Lignes « AERO 6h » : une par distribution quotidienne (événement DAILY_AERO). Ouverture = fermeture =
    // heure de la collecte ; Fees = 100 % de l'USDC reçu du swap AERO. Gain = fees − montant envoyé au wallet
    // externe à partir de DAILY_DISTRIB.START ; 75 % pour les lignes plus anciennes (25 % envoyés).
    try {
      const dailyRows = await sql`
        SELECT id, fees_usdc, created_at
        FROM lp_events
        WHERE action1 = 'DAILY_AERO' AND COALESCE(pool_num, 2) = 2 AND fees_usdc IS NOT NULL
          AND created_at >= '2026-12-01 00:00:00+01'
        ORDER BY created_at DESC
        LIMIT 200
      `;
      const fmt = (d) => new Date(d).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" });
      // Envois quotidiens : rattachés à la dernière collecte qui les précède (un réessai tardif compris).
      const sentRows = await sql`
        SELECT amount_usdc, created_at FROM dest_transfers
        WHERE source = ${DAILY_DISTRIB.SOURCE} AND COALESCE(pool_num, 2) = 2
      `;
      const sentById = {};
      for (const t of sentRows) {
        const at = new Date(t.created_at).getTime();
        const row = dailyRows.find(d => new Date(d.created_at).getTime() <= at); // dailyRows : plus récent d'abord
        if (row) sentById[row.id] = (sentById[row.id] ?? 0) + parseFloat(t.amount_usdc);
      }
      const startMs = Date.parse(`${DAILY_DISTRIB.START}T00:00:00+01:00`);
      for (const d of dailyRows) {
        const fees = parseFloat(d.fees_usdc);
        const kept = new Date(d.created_at).getTime() >= startMs ? fees - (sentById[d.id] ?? 0) : fees * 0.75;
        results.push({
          id: `daily-${d.id}`, tokenId: null, poolNum: 2,
          date: fmt(d.created_at), closedDate: fmt(d.created_at),
          before: null, after: null,
          aeroUsdc: fees, delta: parseFloat(kept.toFixed(2)),
          closeReason: 'daily_aero',
          wethPriceAtOpen: null, wethPriceAtClose: null, wethPriceAtCloseApprox: false,
          rangeMin: null, rangeMax: null, rangePct: null,
          _t: new Date(d.created_at).getTime(),
        });
      }
      if (dailyRows.length > 0) {
        const tOf = (r) => r._t ?? (rowsById[r.id] ?? 0);
        results.sort((a, b) => tOf(b) - tOf(a));
      }
    } catch (_) {}

    return Response.json({ results });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}

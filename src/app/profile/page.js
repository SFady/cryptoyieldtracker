"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "../context/AuthContext";


export default function ProfilePage() {
  const { activeUser } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (activeUser !== "set3") router.replace("/home");
  }, [activeUser, router]);


  const [walletShort2, setWalletShort2] = useState("");
  const [pos2, setPos2]           = useState(null);
  const [usdcWallet2, setUsdcWallet2] = useState(null);
  const [wethWallet2, setWethWallet2] = useState(null);
  const [wethWalletUSD2, setWethWalletUSD2] = useState(null);
  const [ethWallet2, setEthWallet2] = useState(null);
  const [ethWalletUSD2, setEthWalletUSD2] = useState(null);
  const [aeroWallet2, setAeroWallet2] = useState(null);
  const [aeroWalletUSD2, setAeroWalletUSD2] = useState(null);
  const [percentileRange2, setPercentileRange2] = useState(null);
  const [lastCronAt2, setLastCronAt2] = useState(null);
  const [edgeStreak2, setEdgeStreak2] = useState({ zone: null, count: 0 });
  const [oorCount2, setOorCount2]     = useState(0);
  const [oorLow2, setOorLow2]         = useState(false);
  const [wethRatio2, setWethRatio2] = useState(null);
  const [loading2, setLoading2]   = useState(true);
  const [error2, setError2]       = useState(null);
  const [openingTotal2, setOpeningTotal2] = useState(null);
  const [openingLp2, setOpeningLp2] = useState(null);
  const [aeroClockResetAt2, setAeroClockResetAt2] = useState(null);
  const [initialPoolValue2, setInitialPoolValue2] = useState(null);
  const [initialWethPrice2, setInitialWethPrice2] = useState(null);
  const [initialWethShare2, setInitialWethShare2] = useState(null);
  const [ethPrice2, setEthPrice2] = useState(null);
  const [lowBlock2, setLowBlock2] = useState(null);
  const [lowStreakAt2, setLowStreakAt2] = useState(null);
  const [ladderMult2, setLadderMult2] = useState(null);
  const [lowStreakWindowH2, setLowStreakWindowH2] = useState(24);
  const [highBlock2, setHighBlock2] = useState(null);
  const [spreadInfo2, setSpreadInfo2] = useState(null);
  const [sidelineOn2, setSidelineOn2] = useState(false);
  const [sideline2, setSideline2]     = useState(null);
  const [sidelineBusy2, setSidelineBusy2] = useState(false);
  const toggleSideline2 = async () => {
    setSidelineBusy2(true);
    try {
      const r = await fetch("/api/sideline", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: !sidelineOn2 }) });
      const d = await r.json();
      if (d.ok) setSidelineOn2(d.on);
    } catch (_) {}
    setSidelineBusy2(false);
  };

  const [pos3, setPos3]          = useState(null);
  const [usdcWallet3, setUsdcWallet3] = useState(null);
  const [wethWallet3, setWethWallet3] = useState(null);
  const [wethWalletUSD3, setWethWalletUSD3] = useState(null);
  const [percentileRange3, setPercentileRange3] = useState(null);
  const [lastCronAt3, setLastCronAt3] = useState(null);
  const [blockedByError3, setBlockedByError3] = useState(false);
  const [blockReason3, setBlockReason3] = useState(null);
  const [rebalanceBlock3, setRebalanceBlock3] = useState(null);
  const [walletShort3, setWalletShort3] = useState("");
  const [loading3, setLoading3]   = useState(true);
  const [error3, setError3]       = useState(null);

  const SHOW_POOL2 = true;
  const SHOW_POOL3 = false;

  useEffect(() => {
    if (SHOW_POOL2) {
      fetch("/api/positions2")
        .then((r) => r.json())
        .then((d) => { if (d.error) throw new Error(d.error); setWalletShort2(d.walletShort ?? ""); setPos2(d.positions ?? []); setUsdcWallet2(d.usdcWallet ?? null); setEthPrice2(d.ethPrice ?? null); setWethWallet2(d.wethWallet ?? null); setWethWalletUSD2(d.wethWalletUSD ?? null); setEthWallet2(d.ethWallet ?? null); setEthWalletUSD2(d.ethWalletUSD ?? null); setAeroWallet2(d.aeroWallet ?? null); setAeroWalletUSD2(d.aeroWalletUSD ?? null); setPercentileRange2(d.percentileRangePct ?? null); setLastCronAt2(d.lastCronAt ?? null); setEdgeStreak2(d.edgeStreak ?? { zone: null, count: 0 }); setOorCount2(d.oorCount ?? 0); setOorLow2(d.oorLow ?? false); setWethRatio2(d.wethRatio ?? null); setOpeningTotal2(d.openingTotal ?? null); setOpeningLp2(d.openingLp ?? null); setAeroClockResetAt2(d.aeroClockResetAt ?? null); setInitialPoolValue2(d.initialPoolValue ?? null); setInitialWethPrice2(d.initialWethPrice ?? null); setInitialWethShare2(d.initialWethShare ?? null); setLowBlock2(d.lowBlock ?? null); setLowStreakAt2(d.lowStreakAt ?? null); setLowStreakWindowH2(d.lowStreakWindowH ?? 24); setHighBlock2(d.highBlock ?? null); setSidelineOn2(!!d.sidelineOn); setSideline2(d.sideline ?? null); setSpreadInfo2({ now: d.spreadNow ?? null, limit: d.spreadLimit ?? 1.5, wait: d.spreadWait ?? null }); setLadderMult2(d.ladderMult ?? null); })
        .catch((e) => setError2(e.message))
        .finally(() => setLoading2(false));
    }

    if (!SHOW_POOL3) return;
    fetch("/api/positions3")
      .then((r) => r.json())
      .then((d) => { setBlockedByError3(d.blockedByError ?? false); setBlockReason3(d.blockReason ?? null); setRebalanceBlock3(d.rebalanceBlock ?? null); setWalletShort3(d.walletShort ?? ""); if (d.error) throw new Error(d.error); setPos3(d.positions ?? []); setUsdcWallet3(d.usdcWallet ?? null); setWethWallet3(d.wethWallet ?? null); setWethWalletUSD3(d.wethWalletUSD ?? null); setPercentileRange3(d.percentileRangePct ?? null); setLastCronAt3(d.lastCronAt ?? null); })
      .catch((e) => setError3(e.message))
      .finally(() => setLoading3(false));
  }, []);

  return (
    <>
      {/* ── Wallet 2 : WETH/USDC ── */}
      {SHOW_POOL2 && (() => {
        const total2 = pos2
          ? pos2.reduce((s, p) => {
              const aeroFees    = parseFloat(p.aeroRevenueUSD ?? "0");
              const tradingFees = (p.fees ?? []).reduce((a, f) => a + parseFloat(f.usd || "0"), 0);
              return s + parseFloat(p.totalPoolUSD ?? "0") + aeroFees + tradingFees;
            }, 0)
            + parseFloat(usdcWallet2 || 0)
            + parseFloat(wethWalletUSD2 || 0)
            + parseFloat(aeroWalletUSD2 || 0)
          : null;
        const delta2 = total2 !== null && openingTotal2 !== null ? total2 - openingTotal2 : null;

        return (
          <>
            <SectionHeader label="WETH / USDC" wallet={walletShort2} positions={pos2} totalOverride={total2} openingTotal={openingTotal2} mt />
            <div style={{ padding: "4px 0 2px 0", marginBottom: 10, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              {percentileRange2 !== null && (
                <span style={{
                  fontSize: "0.65rem", fontFamily: "monospace",
                  padding: "2px 8px", borderRadius: 4,
                  background: "rgba(124,77,255,0.08)", border: "1px solid rgba(124,77,255,0.25)", color: "#a78bfa",
                }}>
                  Range percentile 24h : {percentileRange2}%
                </span>
              )}
              {lastCronAt2 && (
                <span style={{
                  fontSize: "0.65rem", fontFamily: "monospace",
                  padding: "2px 8px", borderRadius: 4,
                  background: "rgba(34,197,94,0.08)", border: "1px solid rgba(34,197,94,0.25)", color: "#86efac",
                }}>
                  Dernier cron : {new Date(lastCronAt2).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
              {pos2 && pos2[0] && pos2[0].isStaked !== undefined && (
                <span style={{
                  fontSize: "0.65rem", fontFamily: "monospace",
                  padding: "2px 8px", borderRadius: 4,
                  background: pos2[0].isStaked ? "rgba(0,229,160,0.08)" : "rgba(255,159,74,0.08)",
                  border: `1px solid ${pos2[0].isStaked ? "rgba(0,229,160,0.25)" : "rgba(255,159,74,0.25)"}`,
                  color: pos2[0].isStaked ? "#00e5a0" : "#ff9f4a",
                }}>
                  {pos2[0].isStaked ? "✓ Staké" : "⚠ Non-staké"}{ladderMult2 ? ` · x${ladderMult2}` : ""}
                </span>
              )}
              {(() => {
                // Valeur actuelle de la pool (total en haut à droite) − valeur d'un simple hold de la même répartition :
                // initiale × (part WETH × coef + part USDC), avec coef = prix actuel du WETH / prix initial du WETH.
                const cur = parseFloat(pos2?.[0]?.wethPrice ?? "0");
                if (total2 === null || !(initialPoolValue2 > 0) || !(initialWethPrice2 > 0) || !(initialWethShare2 >= 0 && initialWethShare2 <= 1) || !(cur > 0)) return null;
                const coef = cur / initialWethPrice2;
                const hold = initialPoolValue2 * (initialWethShare2 * coef + (1 - initialWethShare2));
                const diff = total2 - hold;
                return (
                  <span title={`Total ${total2.toFixed(2)} − hold ${hold.toFixed(2)} = ${initialPoolValue2} × (${initialWethShare2} × ${coef.toFixed(3)} + ${(1 - initialWethShare2).toFixed(2)}) (WETH ${cur.toFixed(2)} / ${initialWethPrice2})`} style={{
                    fontSize: "0.65rem", fontFamily: "monospace",
                    padding: "2px 8px", borderRadius: 4,
                    background: "rgba(98,126,234,0.08)", border: "1px solid rgba(98,126,234,0.3)", color: "#8fa4f0",
                  }}>
                    {diff >= 0 ? "+" : "-"}${Math.abs(diff).toFixed(2)}
                  </span>
                );
              })()}
            </div>
            <div style={{
              fontSize: "0.7rem", fontFamily: "monospace", lineHeight: 1.6,
              padding: "8px 12px", marginBottom: 10, borderRadius: 8,
              background: sidelineOn2 ? "rgba(80,200,140,0.08)" : "rgba(150,150,150,0.08)",
              border: `1px solid ${sidelineOn2 ? "rgba(80,200,140,0.4)" : "rgba(150,150,150,0.3)"}`,
              color: sidelineOn2 ? "#8fe0b4" : "#aaa",
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <span style={{ fontWeight: 700 }}>Sideline : {sidelineOn2 ? "ACTIVÉ" : "éteint"}</span>
                <button onClick={toggleSideline2} disabled={sidelineBusy2} style={{ fontSize: "0.65rem", fontFamily: "monospace", padding: "2px 10px", borderRadius: 4, cursor: "pointer", background: "transparent", border: "1px solid currentColor", color: "inherit" }}>
                  {sidelineOn2 ? "Éteindre" : "Allumer"}
                </button>
              </div>
              <div>
                {sidelineOn2
                  ? "Après une sortie, le capital n'est plus swappé ni bloqué : il est placé dans un range d'un seul côté collé au prix, comme un ordre limite (WETH au-dessus du prix après une sortie basse, USDC en dessous après une sortie haute)."
                  : "Éteint : après une sortie, le bot swappe tout le capital (WETH→USDC en bas, USDC→WETH en haut) puis attend le calme avant de rouvrir en 50/50."}
              </div>
              {sideline2 && (
                <div style={{ marginTop: 4 }}>
                  <div style={{ fontWeight: 700 }}>
                    En cours : range 100 % {sideline2.side === "weth" ? "WETH (vendu en USDC si le prix monte)" : "USDC (converti en WETH si le prix baisse)"}
                  </div>
                  <div>
                    Depuis {sideline2.since ? new Date(sideline2.since).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—"}
                    {sideline2.lower != null && sideline2.upper != null ? ` · range ${Number(sideline2.lower).toFixed(2)} – ${Number(sideline2.upper).toFixed(2)}` : ""}
                    {ethPrice2 ? ` · ETH $${parseFloat(ethPrice2).toFixed(2)}` : ""}
                  </div>
                  {(() => {
                    const px = ethPrice2 ? parseFloat(ethPrice2) : null;
                    const lo = sideline2.lower != null ? Number(sideline2.lower) : null;
                    const hi = sideline2.upper != null ? Number(sideline2.upper) : null;
                    const leftMin = sideline2.since ? Math.max(0, Math.round(sideline2.maxH * 60 - (Date.now() - sideline2.since) / 60000)) : null;
                    const where = (px && lo != null && hi != null)
                      ? (px < lo ? `prix EN DESSOUS du range (${(lo - px).toFixed(2)} $ sous la borne basse)`
                        : px > hi ? `prix AU-DESSUS du range (${(px - hi).toFixed(2)} $ au-dessus de la borne haute)`
                        : "prix DANS le range (position en cours de conversion)")
                      : null;
                    return (
                      <div style={{ fontWeight: 700 }}>
                        {where ?? "position du prix inconnue"}
                        {leftMin !== null ? ` · timeout dans ${Math.floor(leftMin / 60)} h ${String(leftMin % 60).padStart(2, "0")} min` : ""}
                      </div>
                    );
                  })()}
                  <div>
                    Fin : quand le prix {sideline2.side === "weth" ? "dépasse la borne haute" : "passe sous la borne basse"} (capital converti) ou après {sideline2.maxH} h — puis fermeture et réouverture 50/50.
                  </div>
                </div>
              )}
            </div>
            {lowBlock2 && (() => {
              const waitedMin = lowBlock2.since ? Math.max(0, Math.round((Date.now() - lowBlock2.since) / 60000)) : null;
              const fmtDur    = (m) => m === null ? "—" : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
              const since     = lowBlock2.since ? new Date(lowBlock2.since).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";
              const rangeTxt  = lowBlock2.rangePct != null ? `${lowBlock2.rangePct.toFixed(2)} %` : "—";
              const sinceLowMin = lowBlock2.minSinceLow ?? null;
              const calmOk    = sinceLowMin !== null && sinceLowMin >= lowBlock2.noNewLowMin;
              const waitOk    = waitedMin !== null && waitedMin >= lowBlock2.minH * 60;
              return (
                <div style={{
                  fontSize: "0.7rem", fontFamily: "monospace", lineHeight: 1.6,
                  padding: "8px 12px", marginBottom: 10, borderRadius: 8,
                  background: "rgba(201,112,112,0.10)", border: "1px solid rgba(201,112,112,0.4)", color: "#e8a0a0",
                }}>
                  <div style={{ fontWeight: 700, color: "#ff8a8a" }}>⛔ Réouverture bloquée — sortie basse</div>
                  <div>
                    Bloquée depuis {since} ({fmtDur(waitedMin)}){ethPrice2 ? ` · ETH $${parseFloat(ethPrice2).toFixed(2)}` : ""} ·{" "}
                    {lowBlock2.swapped === false
                      ? <span style={{ color: "#ff8a8a", fontWeight: 700 }}>⚠ swap WETH→USDC échoué : le capital reste en WETH (exposé à la baisse)</span>
                      : lowBlock2.swapped === true ? "capital passé en USDC dans le wallet" : "capital en attente dans le wallet"}
                  </div>
                  <div>
                    Reprise quand : attente ≥ {lowBlock2.minH} h {waitOk ? "✓" : "✗"} · sans nouveau plus bas depuis {lowBlock2.noNewLowMin} min
                    {" "}(actuel : {sinceLowMin !== null ? fmtDur(sinceLowMin) : "—"}{lowBlock2.lowPrice != null ? `, plus bas ${lowBlock2.lowPrice.toFixed(2)}` : ""}) {calmOk ? "✓" : "✗"} — reprise forcée après {lowBlock2.maxH} h
                  </div>
                  {lowBlock2.bouncePct != null && lowBlock2.lowPrice != null && (
                    <div>
                      Reprise immédiate si le prix remonte de {lowBlock2.bouncePct} % au-dessus du plus bas : ≥ {(lowBlock2.lowPrice * (1 + lowBlock2.bouncePct / 100)).toFixed(2)}
                      {ethPrice2 && parseFloat(ethPrice2) >= lowBlock2.lowPrice * (1 + lowBlock2.bouncePct / 100) ? " ✓" : " ✗"}
                    </div>
                  )}
                </div>
              );
            })()}
            {highBlock2 && (() => {
              const waitedMin = highBlock2.since ? Math.max(0, Math.round((Date.now() - highBlock2.since) / 60000)) : null;
              const fmtDur    = (m) => m === null ? "—" : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
              const since     = highBlock2.since ? new Date(highBlock2.since).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";
              const sinceHighMin = highBlock2.minSinceHigh ?? null;
              const calmOk    = sinceHighMin !== null && sinceHighMin >= highBlock2.noNewHighMin;
              const waitOk    = waitedMin !== null && waitedMin >= highBlock2.minH * 60;
              return (
                <div style={{
                  fontSize: "0.7rem", fontFamily: "monospace", lineHeight: 1.6,
                  padding: "8px 12px", marginBottom: 10, borderRadius: 8,
                  background: "rgba(0,229,160,0.08)", border: "1px solid rgba(0,229,160,0.4)", color: "#8fe8c0",
                }}>
                  <div style={{ fontWeight: 700, color: "#4ae8a8" }}>⛔ Réouverture bloquée — sortie haute</div>
                  <div>
                    Bloquée depuis {since} ({fmtDur(waitedMin)}){ethPrice2 ? ` · ETH $${parseFloat(ethPrice2).toFixed(2)}` : ""} ·{" "}
                    {highBlock2.swapped === false
                      ? <span style={{ color: "#ff8a8a", fontWeight: 700 }}>⚠ swap USDC→WETH échoué : le capital reste en USDC (expose à rater la hausse)</span>
                      : highBlock2.stopped
                        ? (highBlock2.stopSwapOk === false
                            ? <span style={{ color: "#ff8a8a", fontWeight: 700 }}>⚠ filet de sécurité déclenché mais le swap WETH→USDC a échoué : le capital reste en WETH</span>
                            : "filet de sécurité déclenché : tout le WETH vendu en USDC, en attente de la reprise")
                        : highBlock2.swapped === true ? `capital passé en WETH dans le wallet (pour ne pas rater la suite de la hausse) · vendu en USDC si le prix tombe de ${highBlock2.stopPct} % sous le plus haut` : "capital en attente dans le wallet"}
                  </div>
                  <div>
                    Reprise quand : attente ≥ {highBlock2.minH} h {waitOk ? "✓" : "✗"} · sans nouveau plus haut depuis {highBlock2.noNewHighMin} min
                    {" "}(actuel : {sinceHighMin !== null ? fmtDur(sinceHighMin) : "—"}{highBlock2.highPrice != null ? `, plus haut ${highBlock2.highPrice.toFixed(2)}` : ""}) {calmOk ? "✓" : "✗"} — reprise forcée après {highBlock2.maxH} h
                  </div>
                </div>
              );
            })()}
            {!lowBlock2 && !highBlock2 && pos2 && pos2.length === 0 && spreadInfo2 && spreadInfo2.now !== null && spreadInfo2.now > spreadInfo2.limit && (() => {
              // Position fermée et marché agité : la Règle 1 attend que l'écart des 20 derniers prix repasse sous le seuil.
              const w         = spreadInfo2.wait;
              const waitedMin = w?.since ? Math.max(0, Math.round((Date.now() - w.since) / 60000)) : null;
              const fmtDur    = (m) => m === null ? "—" : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
              const since     = w?.since ? new Date(w.since).toLocaleString("fr-FR", { hour: "2-digit", minute: "2-digit" }) : null;
              return (
                <div style={{
                  fontSize: "0.7rem", fontFamily: "monospace", lineHeight: 1.6,
                  padding: "8px 12px", marginBottom: 10, borderRadius: 8,
                  background: "rgba(255,159,74,0.08)", border: "1px solid rgba(255,159,74,0.4)", color: "#ffc48a",
                }}>
                  <div style={{ fontWeight: 700, color: "#ff9f4a" }}>⏳ Réouverture en attente — marché agité</div>
                  <div>
                    Écart des 20 derniers prix : {spreadInfo2.now.toFixed(2)} % (seuil {spreadInfo2.limit} %)
                    {since ? ` · en attente depuis ${since} (${fmtDur(waitedMin)})` : ""}
                    {ethPrice2 ? ` · ETH ${parseFloat(ethPrice2).toFixed(2)}` : ""}
                  </div>
                  <div>
                    Reprise dès que l'écart repasse sous {spreadInfo2.limit} %{w?.highExit ? " — reprise forcée 10 min après une sortie haute" : ""}
                  </div>
                </div>
              );
            })()}
            {!lowBlock2 && lowStreakAt2 && (() => {
              const ageMin = Math.max(0, Math.round((Date.now() - lowStreakAt2) / 60000));
              const left   = Math.max(0, lowStreakWindowH2 * 60 - ageMin);
              return (
                <div style={{
                  fontSize: "0.68rem", fontFamily: "monospace",
                  padding: "6px 12px", marginBottom: 10, borderRadius: 8,
                  background: "rgba(240,180,41,0.08)", border: "1px solid rgba(240,180,41,0.35)", color: "#f0b429",
                }}>
                  ⚠ 1 sortie basse il y a {Math.floor(ageMin / 60)} h {String(ageMin % 60).padStart(2, "0")} min — une 2ᵉ consécutive dans les {Math.floor(left / 60)} h {String(left % 60).padStart(2, "0")} min bloquera la réouverture (une sortie haute remet le compteur à zéro)
                </div>
              );
            })()}
            {loading2 && <Spinner label="Découverte des positions…" />}
            {error2   && <ErrorBox msg={error2} />}

            {pos2 && pos2.length === 0 && !loading2 && (
              <>
                <Empty />
                {ethPrice2 && (
                  <div style={{ fontSize: "0.75rem", fontFamily: "monospace", color: "#8fa4f0", marginBottom: 10 }}>ETH = ${parseFloat(ethPrice2).toFixed(2)}</div>
                )}
                {(parseFloat(usdcWallet2 || 0) > 0 || parseFloat(wethWallet2 || 0) > 0 || parseFloat(aeroWallet2 || 0) > 0) && (
                  <div style={{ background: "rgba(20,26,36,0.95)", border: "1px solid rgba(124,77,255,0.15)", borderRadius: 12, overflow: "hidden", marginBottom: 12 }}>
                    <Section label="Solde non utilisé">
                      {parseFloat(usdcWallet2 || 0) > 0 && (
                        <TokenRow token={{ symbol: "USDC", balance: usdcWallet2, usd: usdcWallet2 }} accent="#00e5a0" />
                      )}
                      {parseFloat(wethWallet2 || 0) > 0 && (
                        <TokenRow token={{ symbol: "WETH", balance: wethWallet2, usd: wethWalletUSD2 ?? "0.00" }} accent="#627eea" />
                      )}
                      {parseFloat(aeroWallet2 || 0) > 0 && (
                        <TokenRow token={{ symbol: "AERO", balance: aeroWallet2, usd: aeroWalletUSD2 ?? "0.00" }} accent="#e86c00" />
                      )}
                    </Section>
                  </div>
                )}
              </>
            )}
            {pos2 && pos2.map((p, i) => <PositionCard key={p.tokenId} pos={p} showFeePercent showCollect poolNum={2} usdcWallet={i === 0 ? usdcWallet2 : null} wethWallet={i === 0 ? wethWallet2 : null} wethWalletUSD={i === 0 ? wethWalletUSD2 : null} ethWallet={i === 0 ? ethWallet2 : null} ethWalletUSD={i === 0 ? ethWalletUSD2 : null} aeroWallet={i === 0 ? aeroWallet2 : null} aeroWalletUSD={i === 0 ? aeroWalletUSD2 : null} edgeStreak={sideline2 ? { zone: null, count: 0 } : edgeStreak2} oorCount={sideline2 ? 0 : oorCount2} oorLow={sideline2 ? false : oorLow2} wethRatio={sideline2 ? null : wethRatio2} openingDelta={delta2} openingTotal={openingTotal2} openingLp={openingLp2} aeroClockResetAt={aeroClockResetAt2} />)}
          </>
        );
      })()}

      {/* ── Wallet 3 : WETH/USDC ── */}
      {SHOW_POOL3 && (() => {
        const total3 = pos3
          ? pos3.reduce((s, p) => {
              const aeroFees = parseFloat(p.aeroRevenueUSD ?? "0");
              return s + parseFloat(p.totalPoolUSD ?? "0") + aeroFees;
            }, 0)
            + parseFloat(usdcWallet3 || 0)
            + parseFloat(wethWalletUSD3 || 0)
          : null;
        return (
          <>
            <SectionHeader label="WETH / USDC" wallet={walletShort3} positions={pos3} totalOverride={total3} mt />
            <div style={{ padding: "4px 0 2px 0", marginBottom: 10, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              {percentileRange3 !== null && (
                <span style={{
                  fontSize: "0.65rem", fontFamily: "monospace",
                  padding: "2px 8px", borderRadius: 4,
                  background: "rgba(124,77,255,0.08)", border: "1px solid rgba(124,77,255,0.25)", color: "#a78bfa",
                }}>
                  Range percentile 24h : {percentileRange3}%
                </span>
              )}
              {lastCronAt3 && (
                <span style={{
                  fontSize: "0.65rem", fontFamily: "monospace",
                  padding: "2px 8px", borderRadius: 4,
                  background: "rgba(34,197,94,0.08)", border: "1px solid rgba(34,197,94,0.25)", color: "#86efac",
                }}>
                  Dernier cron : {new Date(lastCronAt3).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
              {blockedByError3 && (
                <span style={{
                  fontSize: "0.65rem", fontFamily: "monospace",
                  padding: "2px 8px", borderRadius: 4,
                  background: "rgba(180,100,100,0.12)", border: "1px solid rgba(180,100,100,0.4)", color: "#f87171",
                }}>
                  ⚠ Cas bloqués — dernière erreur : {blockReason3}
                </span>
              )}
              {rebalanceBlock3?.blocked && (
                <span style={{
                  fontSize: "0.65rem", fontFamily: "monospace",
                  padding: "2px 8px", borderRadius: 4,
                  background: "rgba(240,180,41,0.10)", border: "1px solid rgba(240,180,41,0.4)", color: "#f0b429",
                }}>
                  ⏳ Rebalance bloqué — déblocage à {new Date(rebalanceBlock3.unlockAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
            </div>
            {loading3 && <Spinner label="Découverte des positions…" />}
            {error3   && <ErrorBox msg={error3} />}
            {pos3 && pos3.length === 0 && !loading3 && (
              <>
                <Empty />
                {(parseFloat(usdcWallet3 || 0) > 0 || parseFloat(wethWallet3 || 0) > 0) && (
                  <div style={{ background: "rgba(20,26,36,0.95)", border: "1px solid rgba(124,77,255,0.15)", borderRadius: 12, overflow: "hidden", marginBottom: 12 }}>
                    <Section label="Solde non utilisé">
                      {parseFloat(usdcWallet3 || 0) > 0 && (
                        <TokenRow token={{ symbol: "USDC", balance: usdcWallet3, usd: usdcWallet3 }} accent="#00e5a0" />
                      )}
                      {parseFloat(wethWallet3 || 0) > 0 && (
                        <TokenRow token={{ symbol: "WETH", balance: wethWallet3, usd: wethWalletUSD3 ?? "0.00" }} accent="#627eea" />
                      )}
                    </Section>
                  </div>
                )}
              </>
            )}
            {pos3 && pos3.map((p, i) => <PositionCard key={p.tokenId} pos={p} showFeePercent showCollect poolNum={3} usdcWallet={i === 0 ? usdcWallet3 : null} wethWallet={i === 0 ? wethWallet3 : null} wethWalletUSD={i === 0 ? wethWalletUSD3 : null} />)}
          </>
        );
      })()}

    </>
  );
}

// ── Composants ────────────────────────────────────────────────────────────────

function SectionHeader({ label, wallet, positions, mt, includeAero, extraUSD = 0, totalOverride = null, openingTotal = null }) {
  const total = totalOverride !== null
    ? totalOverride.toFixed(2)
    : positions && positions.length > 0
      ? (positions.reduce((s, p) => {
          const aero = includeAero ? parseFloat(p.aeroRevenueUSD ?? 0) : 0;
          return s + parseFloat(p.totalUSD) + aero;
        }, 0) + extraUSD).toFixed(2)
      : null;
  return (
    <div className="section-header" style={mt ? { marginTop: 28 } : {}}>
      <span style={{
        fontSize: "0.95rem", fontWeight: 700, color: "#ffffff", fontFamily: "monospace",
        padding: "4px 12px", background: "rgba(124,77,255,0.12)",
        border: "1px solid rgba(124,77,255,0.3)", borderRadius: 6,
      }}>
        {label}
      </span>
      {wallet && (
        <span style={{
          fontSize: "0.72rem", color: "#6666aa", fontFamily: "monospace",
          padding: "3px 8px", background: "rgba(124,77,255,0.06)",
          border: "1px solid rgba(124,77,255,0.15)", borderRadius: 5,
        }}>
          {wallet}
        </span>
      )}
      {total && (
        <div style={{ marginLeft: "auto", display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 3 }}>
          <span className="perf-badge perf-badge--pos">
            ${total}
          </span>
          {openingTotal !== null && (
            <span style={{
              fontSize: "0.65rem", fontFamily: "monospace", fontWeight: 600,
              padding: "1px 6px", borderRadius: 4,
              color: "#6666aa",
              background: "rgba(255,255,255,0.04)",
              border: "1px solid rgba(255,255,255,0.08)",
            }}>
              Ouverture ${openingTotal.toFixed(2)}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function Spinner({ label }) {
  return (
    <div style={{ color: "#6666aa", fontFamily: "monospace", padding: "16px 0", display: "flex", alignItems: "center", gap: 10 }}>
      <span className="pulse-dot" />{label}
    </div>
  );
}

function ErrorBox({ msg }) {
  return (
    <div style={{
      color: "#c97070", background: "rgba(180,100,100,0.08)",
      border: "1px solid rgba(180,100,100,0.3)", borderRadius: 8,
      padding: "12px 16px", fontFamily: "monospace", fontSize: "0.85rem", marginBottom: 12,
    }}>
      ⚠ {msg}
    </div>
  );
}

function Empty() {
  return (
    <p style={{ color: "#6666aa", fontFamily: "monospace", fontSize: "0.85rem" }}>
      Aucune position active.
    </p>
  );
}

function PositionCard({ pos, showFeePercent, showCollect, poolNum, usdcWallet, wethWallet, wethWalletUSD, ethWallet = null, ethWalletUSD = null, aeroWallet = null, aeroWalletUSD = null, edgeStreak = null, oorCount = 0, oorLow = false, wethRatio = null, openingDelta = null, openingTotal = null, openingLp = null, aeroClockResetAt = null }) {
  const aeroUSD         = pos.aeroRevenueUSD ? parseFloat(pos.aeroRevenueUSD) : 0;
  const adjustedPoolUSD = parseFloat(pos.totalPoolUSD ?? 0);

  // Total revenus = pool + AERO + USDC wallet − ouverture (le résiduel USDC fait partie du capital,
  // donc la référence doit être openingTotal, pas openingLp qui exclut ce résiduel)
  const totalRevenus = openingTotal != null
    ? adjustedPoolUSD + aeroUSD + parseFloat(usdcWallet || 0) + parseFloat(wethWalletUSD || 0) - openingTotal
    : openingDelta;

  // Point de départ du %/mois et du "Ouvert depuis" : l'ouverture de position, SAUF si un retrait
  // d'AERO sans fermeture (distribution 6h) est plus récent — dans ce cas l'AERO vient d'être vidé,
  // le compteur doit repartir de ce retrait plutôt que de se diluer sur toute la vie de la position.
  const aeroRefTimestamp = (aeroClockResetAt && aeroClockResetAt > pos.openTimestamp)
    ? aeroClockResetAt
    : pos.openTimestamp;

  const aeroPct     = showFeePercent && aeroRefTimestamp && aeroUSD > 0.001
    ? (() => {
        const base  = (openingTotal ?? parseFloat(pos.totalPoolUSD)) || 1;
        const hours = Math.max(1 / 60, (Date.now() - aeroRefTimestamp) / 3_600_000);
        return ((aeroUSD / base) / hours * 24 * 30 * 100).toFixed(2);
      })()
    : null;
  const [collecting, setCollecting] = React.useState(false);
  const [collectResult, setCollectResult] = React.useState(null);
  const [confirming, setConfirming] = React.useState(false);
  const confirmTimer = React.useRef(null);


  function handleCollectClick() {
    if (collecting) return;
    if (!confirming) {
      setConfirming(true);
      confirmTimer.current = setTimeout(() => setConfirming(false), 3000);
    } else {
      clearTimeout(confirmTimer.current);
      setConfirming(false);
      handleCollect();
    }
  }

  async function handleCollect() {
    setCollecting(true);
    setCollectResult(null);
    try {
      const base = { poolNum, noTransfer: poolNum === 2 };

      // Étape 1 : getReward + withdraw + decreaseLiquidity + collect (~20s)
      const r1 = await fetch("/api/collectFees", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...base, step: 1 }),
      });
      const d1 = await r1.json();
      if (d1.error) { setCollectResult({ ok: false, msg: `[step1] ${d1.error}` }); return; }
      if (d1.skipped) { setCollectResult({ ok: true, msg: d1.reason }); return; }

      // Étape 2 : swap WETH + swap AERO (~15s)
      const r2 = await fetch("/api/collectFees", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...base, step: 2, wethBefore: d1.wethBefore, usdcBefore: d1.usdcBefore }),
      });
      await r2.json();

      // Étape 3 : transfer + log DB + restake (~15s)
      const r3 = await fetch("/api/collectFees", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...base, step: 3, rawTokenId: d1.rawTokenId, isStaked: d1.isStaked, usdcBefore: d1.usdcBefore }),
      });
      const d3 = await r3.json();

      if (d3.restakeError) setCollectResult({ ok: false, msg: `Collecté mais restake échoué — ${d3.restakeError}` });
      else setCollectResult({ ok: true, msg: "Collecté ✓" });
    } catch (e) {
      setCollectResult({ ok: false, msg: e.message });
    } finally {
      setCollecting(false);
    }
  }
  return (
    <div style={{
      background: "rgba(20,26,36,0.95)",
      border: `1px solid ${pos.inRange ? "rgba(0,229,160,0.25)" : "rgba(180,100,100,0.25)"}`,
      borderRadius: 12,
      overflow: "hidden",
      marginBottom: 12,
    }}>
      {/* Header */}
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between",
        padding: "12px 18px",
        background: "rgba(10,10,30,0.7)",
        borderBottom: "1px solid rgba(124,77,255,0.12)",
      }}>
        <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
          <span className="hide-mobile" style={{
            fontSize: "0.65rem", fontFamily: "monospace", fontWeight: 700,
            padding: "2px 7px", borderRadius: 4, whiteSpace: "nowrap",
            background: "rgba(0,82,255,0.12)", border: "1px solid rgba(0,82,255,0.3)", color: "#4488ff",
          }}>
            Base
          </span>
          {pos.protocol && (
            <span className="hide-mobile" style={{
              fontSize: "0.65rem", fontFamily: "monospace", fontWeight: 700,
              padding: "2px 7px", borderRadius: 4, whiteSpace: "nowrap",
              background: "rgba(164,119,255,0.1)", border: "1px solid rgba(164,119,255,0.3)", color: "#a477ff",
            }}>
              {pos.protocol}
            </span>
          )}
          {pos.rangePct && (
            <span style={{
              fontSize: "0.65rem", fontFamily: "monospace", fontWeight: 700,
              padding: "2px 7px", borderRadius: 4,
              background: "rgba(0,229,160,0.08)", border: "1px solid rgba(0,229,160,0.25)", color: "#00e5a0",
            }}>
              {pos.rangePct}%
            </span>
          )}
        </div>
        {pos.rangeLow && (
          <RangeBar low={pos.rangeLow} high={pos.rangeHigh} current={pos.wethPrice ?? pos.ethPrice} inRange={pos.inRange} oorCount={oorCount} oorLow={oorLow} />
        )}
      </div>

      {/* Pool amounts */}
      <Section label="En pool">
        {pos.pool.map((t) => <TokenRow key={t.symbol} token={t} accent="#eaf6ff" />)}
        {openingLp != null && (
          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", padding:"8px 18px", borderTop:"1px solid rgba(255,255,255,0.04)" }}>
            <span style={{ fontFamily:"monospace", fontSize:"0.75rem", color:"#6666aa" }}>Capital ouverture</span>
            <span style={{ fontFamily:"monospace", fontSize:"0.75rem", color:"#555577" }}>${openingLp.toFixed(2)}</span>
          </div>
        )}
        <TotalRow label="Total pool" value={`$${adjustedPoolUSD.toFixed(2)}`} />
      </Section>

      {/* Solde non utilisé */}
      {(usdcWallet !== null || wethWallet !== null || aeroWallet !== null) && (
        <Section label="Solde non utilisé">
          {usdcWallet && parseFloat(usdcWallet) > 0 && (
            <TokenRow token={{ symbol: "USDC", balance: usdcWallet, usd: usdcWallet }} accent="#00e5a0" />
          )}
          {wethWallet !== null && (
            <TokenRow token={{ symbol: "WETH", balance: wethWallet ?? "0.000000", usd: wethWalletUSD ?? "0.00" }} accent="#627eea" />
          )}
          {aeroWallet !== null && (
            <TokenRow token={{ symbol: "AERO", balance: aeroWallet ?? "0.000000", usd: aeroWalletUSD ?? "0.00" }} accent="#e86c00" />
          )}
        </Section>
      )}

      {/* Gas (ETH natif Base) */}
      {ethWallet !== null && (
        <Section label="Gas">
          <TokenRow token={{ symbol: "ETH", balance: ethWallet ?? "0.000000", usd: ethWalletUSD ?? "0.00" }} accent="#eaf6ff" />
        </Section>
      )}

      {/* Fees */}
      <Section label="Frais non collectés">
        {(pos.fees ?? []).filter(f => parseFloat(f.usd || "0") > 0.001).map(f => (
          <TokenRow key={f.symbol} token={f} accent={f.symbol === "USDC" ? "#00e5a0" : "#627eea"} />
        ))}
        {aeroUSD > 0.001 && (
          <TokenRow token={{ symbol: "AERO", balance: pos.aeroBalance ?? "", usd: aeroUSD.toFixed(2) }} accent="#e86c00" badge={aeroPct ? `${aeroPct}%/mois` : null} />
        )}
        <TotalRow label="Total revenus" value={totalRevenus != null ? `$${totalRevenus.toFixed(2)}` : "—"} highlight />
      </Section>

      {/* Footer */}
      <div style={{
        display: "flex", justifyContent: "space-between", alignItems: "center",
        padding: "10px 18px",
        background: "rgba(10,10,30,0.4)",
        borderTop: "1px solid rgba(124,77,255,0.1)",
        fontSize: "0.72rem", fontFamily: "monospace", color: "#6666aa",
      }}>
        <span>#{pos.tokenId}</span>
        {aeroRefTimestamp && (() => {
          const totalMin = Math.floor((Date.now() - aeroRefTimestamp) / 60_000);
          const h = Math.floor(totalMin / 60);
          const m = totalMin % 60;
          return <span>Ouvert depuis {h}h {String(m).padStart(2, "0")}min</span>;
        })()}
        {pos.ethPrice  && <span>ETH = ${pos.ethPrice}</span>}
        {pos.wethPrice && <span>ETH = ${pos.wethPrice}</span>}
        {pos.btcPrice  && <span>BTC = ${pos.btcPrice}</span>}
      </div>

      {/* Bouton collecter */}
      {showCollect && (
        <div style={{ padding: "10px 18px", borderTop: "1px solid rgba(124,77,255,0.1)", background: "rgba(10,10,30,0.4)" }}>
          <button
            onClick={handleCollectClick}
            disabled={collecting}
            style={{
              fontFamily: "monospace", fontSize: "0.78rem", fontWeight: 700,
              padding: "6px 16px", borderRadius: 6,
              cursor: collecting ? "not-allowed" : "pointer",
              background: collecting ? "rgba(124,77,255,0.05)" : confirming ? "rgba(240,180,41,0.15)" : "rgba(124,77,255,0.2)",
              border: `1px solid ${confirming ? "rgba(240,180,41,0.6)" : "rgba(124,77,255,0.4)"}`,
              color: collecting ? "#444466" : confirming ? "#f0b429" : "#c4a6ff",
              transition: "all 0.2s",
            }}
          >
            {collecting ? "En cours…" : confirming ? "⚠ CONFIRMER ?" : "Collecter fees + AERO → USDC"}
          </button>
          {collectResult && (
            <div style={{
              marginTop: 8, fontSize: "0.75rem", fontFamily: "monospace",
              color: collectResult.ok ? "#00e5a0" : "#c97070",
            }}>
              {collectResult.ok ? "✓" : "⚠"} {collectResult.msg}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Section({ label, children }) {
  return (
    <div style={{ borderBottom: "1px solid rgba(255,255,255,0.05)" }}>
      <div style={{
        padding: "7px 18px",
        fontSize: "0.7rem", fontFamily: "monospace", letterSpacing: "1.5px",
        textTransform: "uppercase", color: "#9988cc", fontWeight: 600,
        background: "rgba(124,77,255,0.08)",
      }}>
        {label}
      </div>
      {children}
    </div>
  );
}

function TokenRow({ token, accent, badge }) {
  return (
    <div style={{
      display: "flex", justifyContent: "space-between", alignItems: "center",
      padding: "9px 18px", borderBottom: "1px solid rgba(255,255,255,0.03)",
    }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <span style={{ fontFamily: "monospace", fontWeight: 600, color: accent, fontSize: "0.88rem" }}>
          {token.symbol}
        </span>
        {badge && (
          <span style={{
            fontSize: "0.7rem", fontFamily: "monospace", fontWeight: 700,
            padding: "2px 7px", borderRadius: 4,
            background: "rgba(240,180,41,0.12)", border: "1px solid rgba(240,180,41,0.3)",
            color: "#f0b429",
          }}>
            {badge}
          </span>
        )}
      </div>
      <div style={{ display: "flex", gap: 16, alignItems: "center" }}>
        <span style={{ fontFamily: "monospace", fontSize: "0.85rem", color: "#8888bb" }}>
          {token.balance}
        </span>
        {token.usd && (
          <span style={{ fontFamily: "monospace", fontWeight: 700, fontSize: "0.88rem", color: "#eaf6ff", minWidth: 70, textAlign: "right" }}>
            ${token.usd}
          </span>
        )}
      </div>
    </div>
  );
}

function TotalRow({ label, value, highlight, percent, percentSuffix = "%" }) {
  return (
    <div style={{
      display: "flex", justifyContent: "space-between", alignItems: "center",
      padding: highlight ? "10px 18px" : "8px 18px",
      background: highlight ? "rgba(240,180,41,0.07)" : "transparent",
      borderTop: highlight ? "1px solid rgba(240,180,41,0.2)" : "none",
    }}>
      <span style={{
        fontSize: highlight ? "0.8rem" : "0.75rem",
        fontFamily: "monospace",
        color: highlight ? "#f0b429" : "#6666aa",
        fontWeight: highlight ? 700 : 400,
        letterSpacing: highlight ? "0.5px" : 0,
      }}>
        {label}
      </span>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        {percent && (
          <span style={{
            fontSize: "0.7rem", fontFamily: "monospace", fontWeight: 700,
            padding: "2px 7px", borderRadius: 4,
            background: "rgba(240,180,41,0.12)", border: "1px solid rgba(240,180,41,0.3)",
            color: "#f0b429",
          }}>
            {percent}{percentSuffix}
          </span>
        )}
        <span style={{
          fontWeight: 700,
          fontFamily: "monospace",
          fontSize: highlight ? "1rem" : "0.88rem",
          color: highlight ? "#f0b429" : "#eaf6ff",
          textShadow: highlight ? "0 0 12px rgba(240,180,41,0.5)" : "none",
        }}>
          {value}
        </span>
      </div>
    </div>
  );
}

function RangeBar({ low, high, current, inRange, oorCount = 0, oorLow = false }) {
  const lo    = parseFloat(low);
  const hi    = parseFloat(high);
  const cur   = parseFloat(current);
  const color  = inRange ? "#00e5a0" : "#c97070";
  const TS = 8, TE = 92;
  const trackPct  = (v) => TS + ((v - lo) / (hi - lo)) * (TE - TS);
  const dotLeft   = Math.max(TS, Math.min(TE, trackPct(cur)));
  const dotLeftE1 = trackPct(lo + 0.05 * (hi - lo)); // repère 5% du bord bas
  const dotLeftE2 = trackPct(hi - 0.05 * (hi - lo)); // repère 5% du bord haut

  return (
    <div style={{ width: "100%" }}>
      <div style={{ display: "flex", alignItems: "stretch", width: "100%", height: 38, gap: 4 }}>
        {/* Barre */}
        <div style={{ flex: 1, position: "relative" }}>
          <div style={{ position: "absolute", left: `${TS}%`, right: `${100 - TE}%`, top: "50%", transform: "translateY(-50%)", height: 2, borderRadius: 1, background: inRange ? "rgba(0,229,160,0.35)" : "rgba(180,100,100,0.3)" }} />
          <div style={{ position: "absolute", left: `${dotLeftE1}%`, top: "28%", transform: "translateX(-50%)", width: 1, height: "44%", background: "rgba(200,200,225,0.35)" }} />
          <div style={{ position: "absolute", left: `${dotLeftE2}%`, top: "28%", transform: "translateX(-50%)", width: 1, height: "44%", background: "rgba(200,200,225,0.35)" }} />
          <span style={{ position: "absolute", left: `${dotLeft}%`, top: 2, transform: "translateX(-50%)", fontSize: "0.55rem", fontFamily: "monospace", fontWeight: 700, color, whiteSpace: "nowrap" }}>${cur.toFixed(0)}</span>
          <div style={{ position: "absolute", left: `${dotLeft}%`, top: "50%", transform: "translate(-50%, -50%)", width: 7, height: 7, borderRadius: "50%", background: color, boxShadow: `0 0 5px ${color}` }} />
          <span style={{ position: "absolute", left: `${TS}%`, bottom: 1, transform: "translateX(-50%)", fontSize: "0.55rem", fontFamily: "monospace", color: "#555599", whiteSpace: "nowrap" }}>${lo.toFixed(0)}</span>
          <span style={{ position: "absolute", left: `${TE}%`, bottom: 1, transform: "translateX(-50%)", fontSize: "0.55rem", fontFamily: "monospace", color: "#555599", whiteSpace: "nowrap" }}>${hi.toFixed(0)}</span>
        </div>
        {/* Panel droit */}
        <div style={{ flexShrink: 0, width: 36, display: "flex", flexDirection: "column", alignItems: "flex-end", justifyContent: "space-between", paddingTop: 1, paddingBottom: 2 }}>
          {/* IN / OUT */}
          <span style={{ fontSize: "0.5rem", fontFamily: "monospace", fontWeight: 700, color, whiteSpace: "nowrap", letterSpacing: "0.5px" }}>
            {inRange ? "● IN" : "● OUT"}
          </span>
          {/* 5 dots OOR haut (cyan) */}
          <div style={{ display: "flex", gap: 1 }}>
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} style={{ width: 3, height: 3, borderRadius: "50%", background: (!oorLow && i < oorCount) ? "#29b6f0" : "rgba(255,255,255,0.12)" }} />
            ))}
          </div>
          {/* 5 dots OOR bas (rouge) */}
          <div style={{ display: "flex", gap: 1 }}>
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} style={{ width: 3, height: 3, borderRadius: "50%", background: (oorLow && i < oorCount) ? "#c97070" : "rgba(255,255,255,0.12)" }} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

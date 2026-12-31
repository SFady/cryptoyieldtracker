import { kv } from "@vercel/kv";
import { SIDELINE, isSidelineOn } from "../../lib/cronKv";
import { isAuthorized, unauthorizedResponse } from "../../lib/apiAuth";

export const runtime = "nodejs";

// Interrupteur du mode sideline (pool 2). GET : état ; POST { on: true|false } : allume/éteint.
// Éteindre n'arrête pas un sideline déjà en cours : il se termine normalement (range traversé ou timeout).
export async function GET() {
  const state = await kv.get(SIDELINE.KEY).catch(() => null);
  return Response.json({ on: await isSidelineOn(), state });
}

export async function POST(req) {
  if (!isAuthorized(req)) return unauthorizedResponse();
  const { on } = await req.json().catch(() => ({}));
  if (typeof on !== "boolean") return Response.json({ error: "Paramètre on (booléen) requis" }, { status: 400 });
  await kv.set(SIDELINE.ON_KEY, on);
  return Response.json({ ok: true, on });
}

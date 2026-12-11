// Discharge Desk AI proxy – Cloudflare Workers entry point (free plan, no card).
// Secrets (Worker Settings -> Variables and Secrets): GEMINI_API_KEY, WARD_CODE.
// Optional vars: GEMINI_MODEL, GEMINI_TIER, ALLOWED_ORIGINS, RATE_PER_MINUTE.
import { makeConfig, handle, limited, codeOk, corsHeaders, HttpErr } from "./core.mjs";

export default {
  async fetch(req, env) {
    const cfg = { ...makeConfig(env), backend: "aistudio" };   // Vertex needs Google service-account auth; use Cloud Run for that
    const url = new URL(req.url), route = url.pathname, origin = req.headers.get("Origin") || "";
    const cors = corsHeaders(origin, cfg);
    const send = (status, obj) => new Response(status === 204 ? null : JSON.stringify(obj),
      { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors } });
    if (req.method === "OPTIONS") return send(cors["Access-Control-Allow-Origin"] ? 204 : 403, {});
    if (req.method === "GET" && route === "/healthz") return send(200, { ok: true, model: cfg.model, backend: "cloudflare+aistudio", tier: cfg.tier, configured: !!(cfg.apiKey && cfg.wardCode) });
    if (req.method !== "POST") return send(405, { detail: "POST only" });
    if (origin && !cors["Access-Control-Allow-Origin"]) return send(403, { detail: "Origin not allowed" });
    if (!cfg.apiKey) return send(503, { detail: "Server is missing GEMINI_API_KEY" });
    if (!(await codeOk(req.headers.get("X-Ward-Code"), cfg))) return send(401, { detail: "Wrong or missing ward code" });
    if (limited(req.headers.get("CF-Connecting-IP") || "?", cfg)) return send(429, { detail: "Too many requests – wait a minute" });
    const len = Number(req.headers.get("Content-Length") || 0);
    if (len > cfg.maxBytes) return send(413, { detail: "File too large" });
    try {
      const text = await req.text();
      if (text.length > cfg.maxBytes) throw new HttpErr(413, "File too large");
      const out = await handle(route, JSON.parse(text || "{}"), fetch, cfg);
      console.log(JSON.stringify({ route, bytes: text.length, ok: true }));   // metadata only – never patient content
      return send(200, out);
    } catch (e) {
      console.log(JSON.stringify({ route, ok: false, status: e.status || 500 }));
      return send(e.status || 500, { detail: e.status ? e.message : "Server error" });
    }
  },
};

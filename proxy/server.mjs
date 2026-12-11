// Discharge Desk AI proxy – Node / Cloud Run entry point. Zero dependencies (Node 20+).
// Logic lives in core.mjs (shared with the Cloudflare Worker in worker.mjs). See proxy/README.md.
import http from "node:http";
import { makeConfig, handle, limited, codeOk, corsHeaders, HttpErr } from "./core.mjs";
export { scrub, handle, SCHEMAS, ALLOWED_SECTIONS, gemini } from "./core.mjs";
export const CONFIG = makeConfig(process.env);

export function createServer(fetchImpl = fetch, cfg = CONFIG) {
  return http.createServer(async (req, res) => {
    const origin = req.headers.origin || "";
    const cors = corsHeaders(origin, cfg);
    const send = (status, obj) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
      res.end(JSON.stringify(obj));
    };
    const route = (req.url || "").split("?")[0];
    if (req.method === "OPTIONS") return send(cors["Access-Control-Allow-Origin"] ? 204 : 403, {});
    if (req.method === "GET" && route === "/healthz") return send(200, { ok: true, model: cfg.model, backend: cfg.backend, tier: cfg.tier || "free" });
    if (req.method !== "POST") return send(405, { detail: "POST only" });
    if (origin && !cors["Access-Control-Allow-Origin"]) return send(403, { detail: "Origin not allowed" });
    if (!(await codeOk(req.headers["x-ward-code"], cfg))) return send(401, { detail: "Wrong or missing ward code" });
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    if (limited(ip, cfg)) return send(429, { detail: "Too many requests – wait a minute" });
    let size = 0; const chunks = [];
    try {
      for await (const c of req) { size += c.length; if (size > cfg.maxBytes) throw new HttpErr(413, "File too large"); chunks.push(c); }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const out = await handle(route, body, fetchImpl, cfg);
      console.log(JSON.stringify({ route, bytes: size, ok: true }));   // metadata only – never patient content
      send(200, out);
    } catch (e) {
      console.log(JSON.stringify({ route, bytes: size, ok: false, status: e.status || 500 }));
      send(e.status || 500, { detail: e.status ? e.message : "Server error" });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!CONFIG.wardCode) { console.error("Set WARD_CODE"); process.exit(1); }
  if (CONFIG.backend !== "vertex" && !CONFIG.apiKey) { console.error("Set GEMINI_API_KEY"); process.exit(1); }
  createServer().listen(CONFIG.port, () => console.log(`AI proxy on :${CONFIG.port} (${CONFIG.backend}, ${CONFIG.model})`));
}

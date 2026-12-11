// Discharge Desk AI proxy – holds the Gemini key so it never ships inside the public PWA.
// Zero dependencies (Node 20+). Deploy on Cloud Run in asia-south1 (Mumbai); see proxy/README.md.
//
// The AI only DRAFTS. Every route returns raw material that the app then checks in code
// (numbers must appear in what was read/said, sections need verbatim quotes) and that a doctor
// must confirm. Nothing here signs, submits or edits a case.
//
// Routes (POST, JSON, header X-Ward-Code):
//   /v1/transcribe     {audio_b64, mime_type}                -> {transcript}
//   /v1/sections       {text, mode:"dictation"|"notes", sections:[...]} -> {sections:[{field,text,supporting_quote}]}
//   /v1/extract-labs   {image_b64, mime_type}                -> {collected_on_raw, rows:[...]}
//   /v1/extract-drugs  {image_b64, mime_type}                -> {rows:[...]}
//   GET /healthz
import http from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";

const env = process.env;
export const CONFIG = {
  port: Number(env.PORT || 8080),
  backend: env.GEMINI_BACKEND || "aistudio",           // "aistudio" (API key) or "vertex" (service account, region-pinned)
  apiKey: env.GEMINI_API_KEY || "",
  model: env.GEMINI_MODEL || "gemini-3.8-flash",
  tier: env.GEMINI_TIER === "paid" ? "paid" : "free",   // free-tier keys: Google may use inputs to improve products -> fictional data only
  vertexProject: env.VERTEX_PROJECT || "",
  vertexRegion: env.VERTEX_REGION || "asia-south1",
  wardCode: env.WARD_CODE || "",
  origins: (env.ALLOWED_ORIGINS || "https://osmosis0415-a11y.github.io").split(",").map(s => s.trim()).filter(Boolean),
  perMinute: Number(env.RATE_PER_MINUTE || 20),
  maxBytes: Number(env.MAX_BODY_BYTES || 9_000_000),
};

// ------------------------------------------------------------------ prompts
const NO_IDS = "Never output patient names, UHID/IP numbers, phone numbers or addresses, even if visible or spoken.";
const PROMPTS = {
  transcribe: `You transcribe a junior doctor's ward dictation from an Indian hospital. The doctor may speak English, \
Kannada, Hindi or a mix. Write exactly what was said, word for word, in the language it was spoken (use Latin letters \
for drug names and numbers as spoken). Do not summarise, correct, translate, reorder or add anything. If a word is \
unclear write [unclear]. ${NO_IDS} Replace any spoken name or ID with [redacted].`,
  sections: `You turn a junior doctor's dictated note or rough notes into English discharge-summary sections for an \
Indian teaching hospital, in standard Indian clinical shorthand. Rules:
- Only include what is in the input. Never add findings, vitals, lab values, doses, negatives ("no pallor"), \
diagnoses or plans that are not in the input.
- Keep every number exactly as written in the input.
- For each section, supporting_quote must be copied character-for-character from the input (the shortest span \
that supports the section).
- Only use the section names you are given. Omit a section if the input says nothing for it.
- ${NO_IDS}`,
  labs: `Read this lab report photo exactly as printed. Rules:
- Copy each result's characters exactly into raw_text, including units and arrows.
- If a character is unclear, smudged, cut off, or you are not certain, set legible=false and value=null. \
Never estimate, round, autocorrect, or infer from clinical context or other rows.
- Do not add rows that are not visible. Do not fill missing dates.
- ${NO_IDS}`,
  drugs: `Read this nursing drug chart / prescription photo exactly as written. One row per medicine line. Rules:
- raw_text is the whole line copied exactly.
- If dose, frequency or duration is unclear or not written, set it to null and legible=false. Never guess a dose.
- Do not add medicines that are not visible.
- ${NO_IDS}`,
};

const S = (type, extra = {}) => ({ type, ...extra });
const N = (type, extra = {}) => ({ type, nullable: true, ...extra });
const LAB_CODES = ["HB", "TLC", "PLT", "RBC", "PCV", "UREA", "CREAT", "NA", "K", "CL", "TBIL", "DBIL", "SGOT", "SGPT",
  "ALP", "ALB", "TP", "GGT", "RBS", "INR", "OTHER"];
export const SCHEMAS = {
  transcribe: S("OBJECT", { properties: { transcript: S("STRING") }, required: ["transcript"] }),
  sections: fields => S("OBJECT", { properties: { sections: S("ARRAY", { items: S("OBJECT", {
    properties: { field: S("STRING", { enum: fields }), text: S("STRING"), supporting_quote: S("STRING") },
    required: ["field", "text", "supporting_quote"] }) }) }, required: ["sections"] }),
  labs: S("OBJECT", { properties: {
    collected_on_raw: N("STRING"),
    rows: S("ARRAY", { items: S("OBJECT", { properties: {
      test_label: S("STRING"), test_code: N("STRING", { enum: LAB_CODES }), raw_text: S("STRING"), value: N("NUMBER"),
      unit: N("STRING"), reference_range: N("STRING"), legible: S("BOOLEAN") },
      required: ["test_label", "raw_text", "value", "legible"] }) }) }, required: ["rows"] }),
  drugs: S("OBJECT", { properties: { rows: S("ARRAY", { items: S("OBJECT", { properties: {
    raw_text: S("STRING"), form: N("STRING"), name: N("STRING"), dose_value: N("NUMBER"),
    dose_unit: N("STRING", { enum: ["mg", "g", "mcg", "IU", "ml", "units", "mEq"] }), route: N("STRING"),
    frequency_raw: N("STRING"), duration_raw: N("STRING"), legible: S("BOOLEAN") },
    required: ["raw_text", "name", "dose_value", "legible"] }) }) }, required: ["rows"] }),
};

export const ALLOWED_SECTIONS = ["chief_complaints", "history", "menstrual_history", "past_history", "examination",
  "per_speculum_vaginal", "per_rectal", "provisional_diagnosis", "final_diagnosis", "course_in_hospital", "advice_on_discharge", "follow_up",
  "condition_at_discharge", "personal_history", "family_history", "treatment"];

// Second line of de-identification (the app already removes the patient's name before sending).
export function scrub(text) {
  return String(text || "")
    .replace(/(?:\+?91[\s-]?)?\b[6-9]\d{4}[\s-]?\d{5}\b/g, "[phone]")          // Indian mobile numbers
    .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, "[id]")                       // Aadhaar-like
    .replace(/\b(?:UHID|IP|MRD|CR|Reg(?:istration)?)\s*(?:No\.?|Number|#)?\s*[:\-]?\s*[A-Z0-9\/-]{4,}/gi, "[id]")
    .replace(/\b[A-Z]{2,}\d{5,}\b/g, "[id]");
}

// ------------------------------------------------------------------ Gemini call
let tokenCache = { token: null, exp: 0 };
async function vertexToken(fetchImpl) {
  if (tokenCache.token && Date.now() < tokenCache.exp) return tokenCache.token;
  const r = await fetchImpl("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" } });
  const j = await r.json();
  tokenCache = { token: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 };
  return tokenCache.token;
}

export async function gemini({ system, parts, schema }, fetchImpl = fetch, cfg = CONFIG) {
  let url, headers = { "Content-Type": "application/json" };
  if (cfg.backend === "vertex") {
    url = `https://${cfg.vertexRegion}-aiplatform.googleapis.com/v1/projects/${cfg.vertexProject}/locations/${cfg.vertexRegion}/publishers/google/models/${cfg.model}:generateContent`;
    headers.Authorization = `Bearer ${await vertexToken(fetchImpl)}`;
  } else {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${cfg.model}:generateContent`;
    headers["x-goog-api-key"] = cfg.apiKey;
  }
  const body = (withSchema) => JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts }],
    generationConfig: { responseMimeType: "application/json", ...(withSchema ? { responseSchema: schema } : {}) },
  });
  let r = await fetchImpl(url, { method: "POST", headers, body: body(true) });
  if (r.status === 400) {
    // Some model versions reject parts of the schema; retry with JSON mode + the schema described in the prompt.
    parts = [...parts, { text: "Reply as JSON matching this schema: " + JSON.stringify(schema) }];
    r = await fetchImpl(url, { method: "POST", headers, body: body(false) });
  }
  if (!r.ok) throw new HttpErr(502, `AI service error (${r.status})`);
  const j = await r.json();
  if (j.promptFeedback?.blockReason) throw new HttpErr(422, "The AI declined this input. Enter the values by hand.");
  const cand = j.candidates?.[0];
  const text = (cand?.content?.parts || []).filter(p => !p.thought).map(p => p.text || "").join("");
  if (!text) throw new HttpErr(422, "The AI returned nothing. Enter the values by hand.");
  try { return JSON.parse(text); }
  catch { throw new HttpErr(502, "The AI reply was not readable. Try again or type the values."); }
}

class HttpErr extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// ------------------------------------------------------------------ handlers
const IMG = new Set(["image/jpeg", "image/png", "image/webp"]);
const AUD = new Set(["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/aac"]);
const b64ok = s => typeof s === "string" && s.length > 0 && /^[A-Za-z0-9+/=]+$/.test(s.slice(0, 2000));

export async function handle(route, body, fetchImpl = fetch, cfg = CONFIG) {
  if (route === "/v1/transcribe") {
    const mime = String(body.mime_type || "").split(";")[0];
    if (!AUD.has(mime) || !b64ok(body.audio_b64)) throw new HttpErr(400, "Send audio_b64 and an audio mime_type.");
    const out = await gemini({ system: PROMPTS.transcribe, schema: SCHEMAS.transcribe,
      parts: [{ inline_data: { mime_type: mime, data: body.audio_b64 } }, { text: "Transcribe this dictation." }] }, fetchImpl, cfg);
    return { transcript: scrub(String(out.transcript || "")), model: cfg.model };
  }
  if (route === "/v1/sections") {
    const text = scrub(body.text);
    if (!text.trim() || text.length > 20000) throw new HttpErr(400, "Send text (up to 20,000 characters).");
    const fields = (Array.isArray(body.sections) ? body.sections : ALLOWED_SECTIONS).filter(f => ALLOWED_SECTIONS.includes(f));
    const how = body.mode === "notes" ? "These are rough ward notes. Rewrite them into tidy sections." : "This is a dictated note.";
    const out = await gemini({ system: PROMPTS.sections, schema: SCHEMAS.sections(fields),
      parts: [{ text: `${how} Allowed sections: ${fields.join(", ")}.\n\nINPUT:\n${text}` }] }, fetchImpl, cfg);
    const sections = (out.sections || []).filter(s => s && fields.includes(s.field) && typeof s.text === "string")
      .map(s => ({ field: s.field, text: s.text, supporting_quote: String(s.supporting_quote || "") }));
    return { sections, input_used: text, model: cfg.model };
  }
  if (route === "/v1/extract-labs" || route === "/v1/extract-drugs") {
    const mime = String(body.mime_type || "");
    if (!IMG.has(mime) || !b64ok(body.image_b64)) throw new HttpErr(400, "Send image_b64 as JPEG, PNG or WebP.");
    const labs = route.endsWith("labs");
    const out = await gemini({ system: labs ? PROMPTS.labs : PROMPTS.drugs, schema: labs ? SCHEMAS.labs : SCHEMAS.drugs,
      parts: [{ inline_data: { mime_type: mime, data: body.image_b64 } },
        { text: labs ? "Extract every lab result row visible." : "Extract every medicine row visible." }] }, fetchImpl, cfg);
    const rows = Array.isArray(out.rows) ? out.rows.filter(r => r && typeof r.raw_text === "string") : [];
    return { ...(labs ? { collected_on_raw: out.collected_on_raw ?? null } : {}), rows, model: cfg.model };
  }
  throw new HttpErr(404, "Unknown route");
}

// ------------------------------------------------------------------ HTTP server
const hits = new Map();
function limited(ip, cfg) {
  const now = Date.now(), w = hits.get(ip)?.filter(t => now - t < 60000) || [];
  w.push(now); hits.set(ip, w);
  if (hits.size > 5000) hits.clear();
  return w.length > cfg.perMinute;
}
function codeOk(given, cfg) {
  if (!cfg.wardCode) return false;
  const a = createHash("sha256").update(String(given || "")).digest(), b = createHash("sha256").update(cfg.wardCode).digest();
  return timingSafeEqual(a, b);
}

export function createServer(fetchImpl = fetch, cfg = CONFIG) {
  return http.createServer(async (req, res) => {
    const origin = req.headers.origin || "";
    const cors = cfg.origins.includes(origin) ? {
      "Access-Control-Allow-Origin": origin, "Vary": "Origin",
      "Access-Control-Allow-Headers": "Content-Type, X-Ward-Code", "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Max-Age": "600" } : {};
    const send = (status, obj) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
      res.end(JSON.stringify(obj));
    };
    const route = (req.url || "").split("?")[0];
    if (req.method === "OPTIONS") return send(cors["Access-Control-Allow-Origin"] ? 204 : 403, {});
    if (req.method === "GET" && route === "/healthz") return send(200, { ok: true, model: cfg.model, backend: cfg.backend, tier: cfg.tier || "free" });
    if (req.method !== "POST") return send(405, { detail: "POST only" });
    if (origin && !cors["Access-Control-Allow-Origin"]) return send(403, { detail: "Origin not allowed" });
    if (!codeOk(req.headers["x-ward-code"], cfg)) return send(401, { detail: "Wrong or missing ward code" });
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    if (limited(ip, cfg)) return send(429, { detail: "Too many requests – wait a minute" });
    let size = 0; const chunks = [];
    try {
      for await (const c of req) { size += c.length; if (size > cfg.maxBytes) throw new HttpErr(413, "File too large"); chunks.push(c); }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const out = await handle(route, body, fetchImpl, cfg);
      // Log only metadata – never patient content.
      console.log(JSON.stringify({ route, bytes: size, ok: true }));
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

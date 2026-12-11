// AI drafting (Gemini via the hospital's own proxy – the key never lives in this app).
// The AI only drafts. Everything it returns is checked here in code before it touches a case:
//   * a number is kept only if it appears in the characters the AI says it read (photos)
//     or in what the doctor said/wrote (sections); otherwise it becomes blank for the JR to type
//   * a section is kept only if its supporting quote is really in the input, and it adds no new numbers
//   * every AI value is marked needs_confirmation, so the JR must check it and R14 blocks until they do
//   * the patient's name and IDs are removed before anything is sent
// Pure functions are exported for tests (tests/js/ai.test.mjs).

const CFG_KEY = "dd-ai";
export const aiConfig = () => { try { return JSON.parse(localStorage.getItem(CFG_KEY) || "null"); } catch { return null; } };
export const saveAiConfig = cfg => cfg ? localStorage.setItem(CFG_KEY, JSON.stringify(cfg)) : localStorage.removeItem(CFG_KEY);
export const aiReady = () => { const c = aiConfig(); return !!(c && c.url && c.code); };

// ------------------------------------------------------------------ de-identification
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function identifiers(c) {
  const p = c.patient || {}, a = c.admission || {};
  const names = [p.name, p.spouse_name, p.attendant_name].filter(Boolean)
    .flatMap(n => [n, ...String(n).split(/\s+/).filter(w => w.replace(/\W/g, "").length >= 3 && !/^(mrs?|ms|smt|shri|sri|w\/o|d\/o|s\/o)\.?$/i.test(w))]);
  const ids = [p.uhid, p.ip_number, p.attendant_phone, a.pmjay_beneficiary_id, a.preauth_number].filter(Boolean).map(String);
  return { names, ids };
}
export function redact(text, c) {
  let t = String(text || "");
  const { names, ids } = identifiers(c);
  for (const id of ids.sort((x, y) => y.length - x.length)) t = t.replace(new RegExp(escRe(id), "gi"), "[id]");
  for (const n of names.sort((x, y) => y.length - x.length)) t = t.replace(new RegExp(`\\b${escRe(n)}\\b`, "gi"), "[patient]");
  return t
    .replace(/(?:\+?91[\s-]?)?\b[6-9]\d{4}[\s-]?\d{5}\b/g, "[phone]")
    .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, "[id]");
}

// ------------------------------------------------------------------ grounding
const NUM = /-?\d+(?:\.\d+)?/g;
const numsIn = s => (String(s || "").match(NUM) || []).map(Number);
export function groundedNumber(value, raw) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return null;
  return numsIn(raw).includes(Number(value)) ? Number(value) : null;
}
const norm = s => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const PANEL_OF = { HB: "CBC", TLC: "CBC", PLT: "CBC", RBC: "CBC", PCV: "CBC", UREA: "RFT", CREAT: "RFT", NA: "ELECTROLYTES",
  K: "ELECTROLYTES", CL: "ELECTROLYTES", TBIL: "LFT", DBIL: "LFT", SGOT: "LFT", SGPT: "LFT", ALP: "LFT", ALB: "LFT", TP: "LFT",
  GGT: "LFT", RBS: "SUGAR", INR: "COAG" };
const prov = (source, raw, ref) => ({ source, raw_text: raw, image_ref: ref, confidence: null, needs_confirmation: true, confirmed_by: null, confirmed_at: null });

export function labRowsToPanels(sheet, imageRef) {
  const panels = {};
  for (const r of sheet.rows || []) {
    const code = r.test_code && r.test_code !== "OTHER" ? r.test_code : null;
    const value = r.legible ? groundedNumber(r.value, r.raw_text) : null;
    const panel = PANEL_OF[code || ""] || "OTHER";
    (panels[panel] ||= { panel, collected_at: null, reported_at: null, lab_name: null, results: [] }).results.push({
      test: code || String(r.test_label || "?").toUpperCase().slice(0, 16), value, unit: r.unit || null,
      reference_range: r.reference_range || null, flag: null, collected_at: null, provenance: prov("PHOTO", r.raw_text, imageRef) });
  }
  return Object.values(panels);
}

export function drugRowsToOrders(chart, imageRef, phase, startIndex, E) {
  return (chart.rows || []).map((r, i) => {
    const dose = r.legible ? groundedNumber(r.dose_value, r.raw_text) : null;
    const [freq, perDay] = E.parseFrequency(r.frequency_raw);
    return { id: `${phase === "INPATIENT" ? "ip" : "dc"}-ai${startIndex + i + 1}`, phase, form: (r.form || "").toUpperCase() || null,
      name: r.name || null, generic: E.normaliseGeneric(r.name), dose_value: dose, dose_unit: dose !== null ? (r.dose_unit || null) : null,
      route: r.route || null, frequency: freq || r.frequency_raw || null, doses_per_day: perDay,
      duration_days: E.parseDurationDays(r.duration_raw), start_date: null, stop_date: null, page_ref: null, indication_note: null,
      provenance: prov("PHOTO", r.raw_text, imageRef) };
  });
}

// A drafted section is kept only if (1) its quote is really in the input and (2) every number in it is in the input.
export function groundSections(sections, input) {
  const t = norm(input), inputNums = numsIn(input);
  const kept = {}, dropped = [];
  for (const s of sections || []) {
    const q = norm(s.supporting_quote);
    if (q.length < 3 || !t.includes(q)) { dropped.push({ field: s.field, why: "quote not found in what was said" }); continue; }
    const extra = numsIn(s.text).filter(n => !inputNums.includes(n));
    if (extra.length) { dropped.push({ field: s.field, why: `number(s) not in input: ${extra.join(", ")}` }); continue; }
    kept[s.field] = kept[s.field] ? `${kept[s.field]}\n${s.text}` : s.text;
  }
  return { kept, dropped };
}

// ------------------------------------------------------------------ transport
async function call(route, body) {
  const cfg = aiConfig();
  if (!cfg?.url || !cfg?.code) throw Object.assign(new Error("AI is not set up on this phone. Tap ⚙ AI on the board."), { status: 503 });
  let res;
  try {
    res = await fetch(cfg.url.replace(/\/+$/, "") + route, { method: "POST", signal: AbortSignal.timeout(90000),
      headers: { "Content-Type": "application/json", "X-Ward-Code": cfg.code }, body: JSON.stringify(body) });
  } catch (e) {
    throw Object.assign(new Error(e?.name === "TimeoutError" ? "The AI took too long – try again, or type the values." : "Can't reach the AI server – check the internet, or type the values."), { status: 503 });
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(j.detail || `AI server error ${res.status}`), { status: res.status });
  return j;
}

const toB64 = async blob => {
  const bytes = new Uint8Array(await blob.arrayBuffer()); let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// Shrink the photo (faster upload) and black out the top strip, where the patient's name usually is.
export async function prepareImage(file, maskTopPct = 0) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 1800 / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  const cv = Object.assign(document.createElement("canvas"), { width: w, height: h });
  const g = cv.getContext("2d"); g.drawImage(bmp, 0, 0, w, h);
  if (maskTopPct > 0) { g.fillStyle = "#000"; g.fillRect(0, 0, w, Math.round(h * maskTopPct / 100)); }
  const blob = await new Promise(r => cv.toBlob(r, "image/jpeg", 0.85));
  return { image_b64: await toB64(blob), mime_type: "image/jpeg" };
}

export async function aiTranscribe(blob) {
  const mime = (blob.type || "audio/webm").split(";")[0];
  return call("/v1/transcribe", { audio_b64: await toB64(blob), mime_type: mime });
}
export const aiSections = (text, mode, sections) => call("/v1/sections", { text, mode, sections });
export const aiExtract = (kind, img) => call(kind === "labs" ? "/v1/extract-labs" : "/v1/extract-drugs", img);
export async function aiHealth(url) {
  const r = await fetch(url.replace(/\/+$/, "") + "/healthz"); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json();
}

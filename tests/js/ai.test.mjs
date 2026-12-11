// Grounding + de-identification for AI drafts, and the proxy with a fake Gemini.
import assert from "node:assert/strict";
import { groundedNumber, labRowsToPanels, drugRowsToOrders, groundSections, redact } from "../../pwa/js/ai.js";
import * as E from "../../pwa/js/engine.js";
import { handle, createServer, scrub } from "../../proxy/server.mjs";

// numbers must be in the characters read
assert.equal(groundedNumber(9.8, "Hb 9.8 g/dL"), 9.8);
assert.equal(groundedNumber(8.9, "Hb 9.8 g/dL"), null);
assert.equal(groundedNumber(null, "Hb 9.8"), null);

const panels = labRowsToPanels({ rows: [
  { test_label: "Haemoglobin", test_code: "HB", raw_text: "Haemoglobin 9.8 g/dL", value: 9.8, unit: "g/dL", legible: true },
  { test_label: "Platelets", test_code: "PLT", raw_text: "Platelets 1.?5 lakh", value: 1.5, unit: "lakh", legible: false },
  { test_label: "Creatinine", test_code: "CREAT", raw_text: "Creat 1.2", value: 2.1, unit: "mg/dL", legible: true },
] }, "ref1");
const cbc = panels.find(p => p.panel === "CBC"), rft = panels.find(p => p.panel === "RFT");
assert.equal(cbc.results[0].value, 9.8);
assert.equal(cbc.results[1].value, null, "illegible -> blank");
assert.equal(rft.results[0].value, null, "number not in raw text -> blank");
assert.ok(panels.every(p => p.results.every(r => r.provenance.needs_confirmation && r.provenance.source === "PHOTO")));

const drugs = drugRowsToOrders({ rows: [
  { raw_text: "Inj Augmentin 1.2 g IV BD x 3 days", form: "Inj", name: "Augmentin", dose_value: 1.2, dose_unit: "g", frequency_raw: "BD", duration_raw: "x 3 days", legible: true },
  { raw_text: "Tab Paracetamol ??? mg TDS", form: "Tab", name: "Paracetamol", dose_value: 650, dose_unit: "mg", frequency_raw: "TDS", legible: true },
] }, "ref2", "INPATIENT", 0, E);
assert.equal(drugs[0].dose_value, 1.2); assert.equal(drugs[0].doses_per_day, 2); assert.equal(drugs[0].duration_days, 3);
assert.equal(drugs[1].dose_value, null, "guessed dose dropped"); assert.equal(drugs[1].dose_unit, null);
assert.ok(drugs.every(d => d.provenance.needs_confirmation));

const said = "G2P1L1 at 38 weeks, LSCS done for fetal distress, baby 2.8 kg, Hb 9.8 on day 2, stitches healthy";
const { kept, dropped } = groundSections([
  { field: "course_in_hospital", text: "Underwent LSCS for fetal distress. Baby 2.8 kg.", supporting_quote: "LSCS done for fetal distress, baby 2.8 kg" },
  { field: "examination", text: "BP 120/80, PR 84", supporting_quote: "stitches healthy" },
  { field: "history", text: "Known diabetic", supporting_quote: "known diabetic on metformin" },
], said);
assert.ok(kept.course_in_hospital);
assert.deepEqual(dropped.map(d => d.field).sort(), ["examination", "history"]);

const c = { patient: { name: "Asha Testcase", uhid: "TST-00042", spouse_name: "Kiran", attendant_phone: "9876543210" }, admission: {} };
const r = redact("Asha testcase w/o Kiran, UHID TST-00042, call 98765 43210. Asha had LSCS.", c);
assert.ok(!/asha|kiran|00042|43210/i.test(r), r);
assert.ok(/LSCS/.test(r));
assert.ok(!/9876543210|1234 5678 9012/.test(scrub("ph 9876543210 aadhaar 1234 5678 9012 UHID: AB12345")));

// proxy with a fake Gemini
const cfg = { backend: "aistudio", apiKey: "k", model: "test-model", wardCode: "ward-123", origins: ["https://osmosis0415-a11y.github.io"], perMinute: 100, maxBytes: 1e6 };
let lastBody = null, lastUrl = null, calls = 0;
const fakeFetch = async (url, opts) => {
  calls++; lastUrl = url; lastBody = JSON.parse(opts.body);
  const out = { rows: [{ test_label: "Hb", test_code: "HB", raw_text: "Hb 9.8", value: 9.8, legible: true }], collected_on_raw: null };
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }), { status: 200 });
};
const labs = await handle("/v1/extract-labs", { image_b64: "QUJD", mime_type: "image/jpeg" }, fakeFetch, cfg);
assert.equal(labs.rows[0].value, 9.8);
assert.match(lastUrl, /models\/test-model:generateContent$/);
assert.equal(lastBody.generationConfig.responseMimeType, "application/json");
assert.ok(lastBody.contents[0].parts[0].inline_data);
await assert.rejects(handle("/v1/extract-labs", { image_b64: "QUJD", mime_type: "application/pdf" }, fakeFetch, cfg), /JPEG/);

// schema rejected -> retried without schema
calls = 0;
let first = true;
const picky = async (url, opts) => { if (first) { first = false; return new Response("{}", { status: 400 }); } return fakeFetch(url, opts); };
await handle("/v1/extract-labs", { image_b64: "QUJD", mime_type: "image/png" }, picky, cfg);
assert.equal(first, false); assert.equal(calls, 1); assert.equal(lastBody.generationConfig.responseSchema, undefined);

// sections: unknown fields filtered, input scrubbed
const secFetch = async (url, opts) => {
  lastBody = JSON.parse(opts.body);
  const out = { sections: [{ field: "history", text: "x", supporting_quote: "x" }, { field: "evil", text: "y", supporting_quote: "y" }] };
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }), { status: 200 });
};
const sec = await handle("/v1/sections", { text: "pt ph 9876543210 c/o pain", mode: "notes", sections: ["history", "evil"] }, secFetch, cfg);
assert.deepEqual(sec.sections.map(s => s.field), ["history"]);
assert.ok(!JSON.stringify(lastBody).includes("9876543210"));

// HTTP layer: ward code + CORS
const srv = createServer(fakeFetch, cfg).listen(0);
const port = srv.address().port;
const post = (headers) => fetch(`http://127.0.0.1:${port}/v1/extract-labs`, { method: "POST", headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify({ image_b64: "QUJD", mime_type: "image/jpeg" }) });
assert.equal((await post({})).status, 401);
assert.equal((await post({ "X-Ward-Code": "ward-123", Origin: "https://evil.example" })).status, 403);
const ok = await post({ "X-Ward-Code": "ward-123", Origin: "https://osmosis0415-a11y.github.io" });
assert.equal(ok.status, 200); assert.equal(ok.headers.get("access-control-allow-origin"), "https://osmosis0415-a11y.github.io");
srv.close();
console.log("ai.test: all passed");

// Cloudflare Worker entry (bundle = what gets pasted in the dashboard)
{
  const { execSync } = await import("node:child_process");
  execSync("node scripts/bundle_worker.mjs");
  const realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  try {
    for (const mod of ["../../proxy/worker.mjs", "../../proxy/worker.bundle.js?x"]) {
      const w = (await import(mod.endsWith("?x") ? new URL(mod, import.meta.url).href : mod)).default;
      const env = { GEMINI_API_KEY: "k", WARD_CODE: "ward-123", GEMINI_MODEL: "m" };
      const mk = (h) => new Request("https://w.example/v1/extract-labs", { method: "POST", headers: { "Content-Type": "application/json", ...h },
        body: JSON.stringify({ image_b64: "QUJD", mime_type: "image/jpeg" }) });
      assert.equal((await w.fetch(mk({}), env)).status, 401);
      assert.equal((await w.fetch(mk({ "X-Ward-Code": "ward-123", Origin: "https://evil.example" }), env)).status, 403);
      const r = await w.fetch(mk({ "X-Ward-Code": "ward-123", Origin: "https://osmosis0415-a11y.github.io" }), env);
      assert.equal(r.status, 200); assert.equal((await r.json()).rows[0].value, 9.8);
      const h = await (await w.fetch(new Request("https://w.example/healthz"), env)).json();
      assert.equal(h.tier, "free"); assert.equal(h.configured, true);
    }
  } finally { globalThis.fetch = realFetch; }
  console.log("worker: passed");
}

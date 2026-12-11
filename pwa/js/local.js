// Browser-only backend for the GitHub Pages demo. Mirrors the routes of dsa/api.py so app.js
// works the same against the hospital server or this local store.
// DEMO ONLY: cases live in this phone's localStorage. Use de-identified data; nothing is uploaded anywhere.
import { FIXTURES } from "./data.js";
import * as E from "./engine.js";
import { chargeList } from "./charges.js";
import { parseLabText, pdfToText } from "./labpdf.js";
import * as AI from "./ai.js";

const KEY = "dd-cases-v1";
const read = () => JSON.parse(localStorage.getItem(KEY) || "{}");
const write = all => localStorage.setItem(KEY, JSON.stringify(all));
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function blankCase(id) {
  const prov = (source = "TYPED") => ({ source, raw_text: null, image_ref: null, confidence: null, needs_confirmation: false, confirmed_by: null, confirmed_at: null });
  return {
    schema_version: "1.0", case_id: id,
    patient: { name: null, age_years: null, sex: null, uhid: null, ip_number: null, ward: null, bed: null, address: null, attendant_name: null,
      attendant_relation: null, attendant_phone: null, spouse_name: null, blood_group: null },
    admission: { document_type: "DISCHARGE", outcome: null, department: null, unit: null, consultant: null, unit_chief: null, payer: null,
      pmjay_beneficiary_id: null, pmjay_package_code: null, tpa_name: null, preauth_number: null, date_of_admission: null, date_of_discharge: null, admission_type: null },
    labs: [], imaging: [], drug_chart: [],
    course: { chief_complaints: null, history: null, past_history: null, personal_history: null, family_history: null, menstrual_history: null,
      obstetric_history: null, examination: null, per_speculum_vaginal: null, per_rectal: null, delivery: null, provisional_diagnosis: null,
      final_diagnosis: null, comorbidities: [], course_in_hospital: null, procedures: [], inpatient_severity_criteria: [], condition_at_discharge: null,
      advice_on_discharge: null, follow_up: null, icu_transfers: [], death: null, provenance: prov("VOICE") },
    signatures: { department: null, jr_name: null, sr_name: null, consultant_name: null, unit_chief: null, duty_postgraduates: null, prepared_by: null,
      other_signatories: [], received_by: null },
    flags: [], status: "DRAFT", audit_trail: [], consultant_signoff: null,
    timeline: { discharge_decision_at: null, capture_started_at: null, jr_submitted_at: null, sr_reviewed_at: null, printed_at: null,
      consultant_signed_at: null, patient_left_at: null, expected_discharge_date: null },
  };
}

export function seedDemo(force = false) {
  if (!force && localStorage.getItem(KEY)) return;
  const all = {}, base = Date.now();
  Object.entries(FIXTURES).forEach(([k, fx], i) => {
    const c = structuredClone(fx);
    c.patient.bed = String(i + 1).padStart(2, "0");
    c.timeline.discharge_decision_at = new Date(base - 25 * 60000 * (Object.keys(FIXTURES).length - i)).toISOString(); // OBG cases first
    if (!["CLEAN", "B_CLEAN"].includes(k)) E.submitJr(c, "demo-jr");
    all[c.case_id] = c;
  });
  write(all);
}

let pdfjsP = null;
const pdfjs = () => (pdfjsP ||= import(new URL("../vendor/pdf.min.mjs", import.meta.url).href).then(m => {
  m.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdf.worker.min.mjs", import.meta.url).href; return m; }));
let docxP = null;
const docxLib = () => (docxP ||= new Promise((res, rej) => {
  if (window.docx) return res(window.docx);
  const s = document.createElement("script"); s.src = new URL("../vendor/docx.iife.js", import.meta.url).href;
  s.onload = () => res(window.docx); s.onerror = rej; document.head.appendChild(s);
}));

export async function localApi(method, path, body, me) {
  const all = read();
  const save = c => { all[c.case_id] = c; write(all); return c; };
  const get = id => { const c = all[id]; if (!c) throw new HttpError(404, "case not found"); return c; };
  const m = path.match(/^\/cases\/([^/]+)(?:\/(.*))?$/);
  try {
    if (path === "/board" && method === "GET") {
      return Object.values(all).filter(c => !c.timeline.patient_left_at).map(c => ({
        case_id: c.case_id, name: c.patient.name, ward: c.patient.ward, bed: c.patient.bed, uhid: c.patient.uhid, ip_number: c.patient.ip_number, department: c.admission.department,
        doc_type: c.admission.document_type, payer: c.admission.payer, status: c.status, decision_at: c.timeline.discharge_decision_at,
        open_blocks: E.openBlockers(c).length, open_warns: E.openWarnings(c).length, turnaround: E.turnaround(c),
      })).sort((a, b) => (a.decision_at || "9999").localeCompare(b.decision_at || "9999"));
    }
    if (path === "/rules") return E.RULE_CATALOG.map(([id, title]) => ({ id, title }));
    if (path === "/cases" && method === "POST") {
      const c = Object.assign(blankCase(body?.case_id || Math.random().toString(16).slice(2, 12)), body || {});
      c.timeline.capture_started_at = E.now(); E.log(c, me.user, me.role, "CREATE");
      return save(c);
    }
    if (!m) throw new HttpError(404, "not found");
    const [, id, action = ""] = m;
    const c = get(id);
    if (!action && method === "GET") return c;
    if (!action && method === "PUT") {
      if (c.status === "CONSULTANT_SIGNED") throw new HttpError(409, "Signed case is locked. Reopen via SR.");
      const n = { ...body, case_id: id, flags: c.flags, audit_trail: c.audit_trail, status: c.status, timeline: c.timeline, consultant_signoff: null };
      E.log(n, me.user, me.role, "EDIT");
      if (n.status !== "DRAFT") {
        E.audit(n);
        if (n.status === "SR_REVIEWED" && (E.openBlockers(n).length || E.openWarnings(n).length)) n.status = "JR_SUBMITTED";
      }
      return save(n);
    }
    switch (action) {
      case "decision": c.timeline.discharge_decision_at = E.now(); E.log(c, me.user, me.role, "DISCHARGE_DECISION"); return save(c);
      case "submit": E.submitJr(c, me.user); return save(c);
      case "audit": E.audit(c); return save(c);
      case "sr-complete":
        if (!["SR", "CONSULTANT"].includes(me.role)) throw new HttpError(403, "SR review must be completed by an SR");
        E.srComplete(c, me.user); return save(c);
      case "charges": return { case_id: c.case_id, payer: c.admission.payer, rows: chargeList(c), claim_gaps: c.flags.filter(f => f.category === "CLAIM") };
      case "left": c.timeline.patient_left_at = E.now(); E.log(c, me.user, me.role, "BED_VACATED"); return save(c);
      case "drugs/text": {
        const n0 = c.drug_chart.length;
        body.lines.split("\n").filter(l => l.trim()).forEach((line, i) => {
          const p = E.parseDrugLine(line);
          c.drug_chart.push({ id: `${body.phase === "INPATIENT" ? "ip" : "dc"}-t${n0 + i + 1}`, phase: body.phase, form: p.form, name: p.name || line.trim().slice(0, 60),
            generic: p.generic, dose_value: p.dose_value, dose_unit: p.dose_unit, route: null, frequency: p.frequency, doses_per_day: p.doses_per_day,
            duration_days: p.duration_days, start_date: null, stop_date: null, page_ref: null, indication_note: null,
            provenance: { source: "TYPED", raw_text: line.trim(), image_ref: null, confidence: null, needs_confirmation: p.dose_value == null, confirmed_by: null, confirmed_at: null } });
        });
        return save(c);
      }
      case "confirm": {
        const done = [], refused = [];
        for (const pth of body.paths) {
          let mm, obj = null;
          if ((mm = pth.match(/^labs\[(\d+)\]\.results\[(\d+)\]$/))) { obj = c.labs[+mm[1]]?.results[+mm[2]]; if (obj && obj.value == null) obj = null; }
          else if ((mm = pth.match(/^drug_chart\[(\d+)\]$/))) { obj = c.drug_chart[+mm[1]]; if (obj && obj.dose_value == null && (obj.frequency || "").toUpperCase() !== "SOS") obj = null; }
          else if ((mm = pth.match(/^imaging\[(\d+)\]$/))) obj = c.imaging[+mm[1]];
          else if (pth === "course") obj = c.course;
          if (!obj) { refused.push(pth); continue; }
          Object.assign(obj.provenance, { confirmed_by: me.user, confirmed_at: E.now(), needs_confirmation: false });
          done.push(pth);
        }
        E.log(c, me.user, me.role, "CONFIRM", `${done.length} confirmed`); save(c);
        return { confirmed: done, refused, case: c };
      }
      case "signoff": {
        const packHash = [...c.audit_trail].reverse().find(e => e.action === "PRINT_PACK")?.detail;
        if ((body.method || "PAPER_SIGNATURE") === "PAPER_SIGNATURE" && !packHash) throw new HttpError(409, "Print the sign-off pack first.");
        E.recordSignoff(c, { method: body.method || "PAPER_SIGNATURE", consultant_name: body.consultant_name, recorded_by: me.user, role: me.role,
          printed_doc_hash: packHash || "mobile", signed_at: body.signed_at, comments: body.comments });
        return save(c);
      }
      case "labs/pdf": {
        const file = body.get("file");
        const text = await pdfToText(await pdfjs(), new Uint8Array(await file.arrayBuffer()));
        const r = parseLabText(text, file.name);
        c.labs.push(...r.panels); save(c);
        return { added: r.panels.reduce((n, p) => n + p.results.length, 0), unparsed_lines: r.unparsed, collected_at: r.collected, case: c };
      }
      case "labs/photo": case "drugs/photo": case "voice/transcript": case "voice/audio": {
        if (!AI.aiReady()) throw new HttpError(503, "AI reading is not set up on this phone (open AI drafting from the board). Type the values instead.");
        try { return await aiAction(action, c, body, me, save); }
        catch (e) { throw new HttpError(e.status || 502, e.message); }
      }
    }
    if (action.startsWith("flags/") && action.endsWith("/resolve")) {
      E.resolveFlag(c, action.split("/")[1], body.action, body.note, me.user, me.role); return save(c);
    }
    if (action === "docx") throw new HttpError(400, "use download()");
    throw new HttpError(404, "not found");
  } catch (e) {
    if (e instanceof E.WorkflowError) throw new HttpError(409, e.message);
    throw e;
  }
}

export async function localDocx(id, kind, me) {
  const { buildSummary, sha256Hex } = await import("./docxgen.js");
  const all = read(), c = all[id];
  const D = await docxLib();
  const profile = { letterheadSpacerCm: 2.5, emergencyContact: null };
  const doc = buildSummary(D, c, profile, { draft: kind === "draft" || (kind === "pack" && !["SR_REVIEWED", "CONSULTANT_SIGNED"].includes(c.status)),
    signoffSheet: kind === "pack" });
  const blob = await D.Packer.toBlob(doc);
  if (kind === "pack" && c.status === "SR_REVIEWED") {
    const hash = await sha256Hex(await blob.arrayBuffer());
    c.timeline.printed_at ||= E.now();
    E.log(c, "system", "SYSTEM", "PRINT_PACK", hash);
    all[id] = c; write(all);
  }
  return { blob, filename: `${id}-${{ upload: "summary", draft: "DRAFT", pack: "print-pack" }[kind] || kind}.docx` };
}

// ---- AI drafting (Gemini through the ward's proxy). Everything is grounded in ai.js and left for the JR to confirm.
const COURSE_SECTIONS = ["chief_complaints", "history", "menstrual_history", "past_history", "personal_history", "family_history",
  "examination", "per_speculum_vaginal", "per_rectal", "provisional_diagnosis", "final_diagnosis", "course_in_hospital",
  "advice_on_discharge", "follow_up", "condition_at_discharge"];
async function aiAction(action, c, body, me, save) {
  const ref = `ai-${action.replace("/", "-")}-${new Date().toISOString()}`;
  if (action === "voice/audio") {
    const r = await AI.aiTranscribe(body.get("file"));
    E.log(c, me.user, me.role, "AI_TRANSCRIBE", r.model); save(c);
    return { transcript: r.transcript, detail: "Transcript ready – read it, correct it, then tap Fill sections" };
  }
  if (action === "voice/transcript") {
    const text = AI.redact(body.text, c);
    const r = await AI.aiSections(text, body.mode === "notes" ? "notes" : "dictation", COURSE_SECTIONS);
    const { kept, dropped } = AI.groundSections(r.sections, r.input_used || text);
    const filled = [], skipped = [];
    for (const [k, v] of Object.entries(kept)) {
      if (c.course[k]) { skipped.push(k); continue; }   // never overwrite what a doctor already typed
      c.course[k] = v; filled.push(k);
    }
    if (filled.length) Object.assign(c.course.provenance, { source: "VOICE", raw_text: text, image_ref: ref, needs_confirmation: true, confirmed_by: null, confirmed_at: null });
    E.log(c, me.user, me.role, "AI_SECTIONS", `${r.model}: filled ${filled.join(",") || "none"}; dropped ${dropped.length}`); save(c);
    return { filled, skipped, dropped, case: c };
  }
  const file = body.get("file");
  const img = await AI.prepareImage(file, Number(AI.aiConfig()?.mask ?? 12));
  if (action === "labs/photo") {
    const r = await AI.aiExtract("labs", img);
    const panels = AI.labRowsToPanels(r, ref);
    c.labs.push(...panels); E.log(c, me.user, me.role, "AI_LABS", r.model); save(c);
    const n = panels.reduce((s, p) => s + p.results.length, 0), blank = panels.reduce((s, p) => s + p.results.filter(x => x.value == null).length, 0);
    return { added: n, blank, case: c };
  }
  const phase = body.get("phase") || "INPATIENT";
  const r = await AI.aiExtract("drugs", img);
  const rows = AI.drugRowsToOrders(r, ref, phase, c.drug_chart.length, E);
  c.drug_chart.push(...rows); E.log(c, me.user, me.role, "AI_DRUGS", r.model); save(c);
  return { added: rows.length, blank: rows.filter(d => d.dose_value == null).length, case: c };
}

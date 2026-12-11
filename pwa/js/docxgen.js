// In-browser Word generator: same layout as dsa/docx_gen.py (OBG template first).
// `D` is the docx library namespace (window.docx in the browser, require("docx") in node tests).
// Single section, no trailing empty paragraphs, signature block kept together -> no blank pages.
import { isDeath, losDays, turnaround } from "./engine.js";

const LAB_LABELS = { HB: "Hb (g/dL)", TLC: "WBC (10³/µL)", PLT: "Platelet (10³/µL)", RBC: "RBC", PCV: "PCV (%)", UREA: "Urea", CREAT: "Creatinine",
  NA: "Sodium", K: "Potassium", CL: "Chloride", TBIL: "T. Bilirubin", DBIL: "D. Bilirubin", SGOT: "AST", SGPT: "ALT", ALP: "ALP", ALB: "Albumin",
  TP: "T. Protein", GLOB: "Globulin", GGT: "GGT", RBS: "RBS", INR: "INR" };

const num = v => v == null ? "" : String(parseFloat(Number(v).toPrecision(6)));
function fmt(iso, withTime = false) {
  if (!iso) return "";
  const hasTz = /Z|[+-]\d\d:\d\d$/.test(iso);
  let y, mo, d, hh, mm;
  if (hasTz) { // audit stamps are UTC; print in IST
    const t = new Date(Date.parse(iso) + 330 * 60000);
    [y, mo, d, hh, mm] = [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), t.getUTCHours(), t.getUTCMinutes()];
  } else {
    [y, mo, d] = iso.slice(0, 10).split("-").map(Number);
    [hh, mm] = [Number(iso.slice(11, 13) || 0), Number(iso.slice(14, 16) || 0)];
  }
  const p = n => String(n).padStart(2, "0");
  return `${p(d)}/${p(mo)}/${y}` + (withTime && iso.length > 10 ? ` ${p(hh)}:${p(mm)}` : "");
}
export function drugLine(d) {
  let s = [d.form, (d.name || "").toUpperCase(), `${num(d.dose_value)} ${d.dose_unit || ""}`.trim(), d.route, d.frequency].filter(Boolean).join(" ");
  if (d.duration_days) s += ` × ${num(d.duration_days)} days`;
  if (d.start_date && d.stop_date) s += ` (${fmt(d.start_date)} to ${fmt(d.stop_date)})`;
  else if (d.start_date) s += ` from ${fmt(d.start_date)}`;
  return s;
}
const normDept = x => (x || "").toLowerCase().replace("department of", "").replace(/[^a-z]/g, "");

export class NotReadyError extends Error {}

function writer(D, profile) {
  const size = Math.round((profile.fontSizePt || 9) * 2);
  const body = [];
  const run = (text, o = {}) => new D.TextRun({ text, bold: o.bold, italics: o.italic, size: o.size ? o.size * 2 : undefined, color: o.color });
  const para = (text = "", o = {}) => {
    const p = new D.Paragraph({ children: text ? [run(text, o)] : [], alignment: o.center ? D.AlignmentType.CENTER : undefined,
      spacing: { before: (o.before || 0) * 20, after: 20 }, keepNext: o.keepNext });
    body.push(p); return p;
  };
  const labelled = (label, value, before = 3, keepNext = false) => {
    if (value == null || !String(value).trim()) return;
    const lines = String(value).trim().split("\n");
    const kids = [run(`${label}: `, { bold: true }), run(lines[0])];
    for (const ln of lines.slice(1)) kids.push(new D.TextRun({ text: ln, break: 1 }));
    body.push(new D.Paragraph({ children: kids, spacing: { before: before * 20, after: 20 }, keepNext }));
  };
  const border = show => ({ style: show ? D.BorderStyle.SINGLE : D.BorderStyle.NONE, size: 4, color: "000000" });
  const table = (rows, o = {}) => {
    const show = o.borders !== false;
    const widths = o.widthsCm ? o.widthsCm.map(cm => Math.round(cm * 567)) : null;
    body.push(new D.Table({
      width: { size: 100, type: D.WidthType.PERCENTAGE },
      columnWidths: widths || undefined,
      borders: { top: border(show), bottom: border(show), left: border(show), right: border(show), insideHorizontal: border(show), insideVertical: border(show) },
      rows: rows.map((r, i) => new D.TableRow({ cantSplit: true, children: r.map((v, j) => new D.TableCell({
        width: widths ? { size: widths[j], type: D.WidthType.DXA } : undefined,
        children: [new D.Paragraph({ children: [run(String(v ?? ""), { bold: o.boldHeader !== false && i === 0 })] })] })) })),
    }));
  };
  const pageBreak = () => body.push(new D.Paragraph({ children: [new D.PageBreak()] }));
  return { body, para, labelled, table, pageBreak, size };
}

function header(w, c, profile) {
  const p = c.patient, a = c.admission, death = isDeath(c);
  if (profile.letterheadSpacerCm) w.body.push(new (D_().Paragraph)({ spacing: { before: Math.round(profile.letterheadSpacerCm * 567) } }));
  if (profile.name) w.para(profile.name.toUpperCase(), { bold: true, center: true, size: (profile.fontSizePt || 9) + 3 });
  if (a.department) {
    const dep = a.department.toUpperCase();
    w.para(dep.startsWith("DEPARTMENT") ? dep : `DEPARTMENT OF ${dep}`, { bold: true, center: true, size: (profile.fontSizePt || 9) + 2, before: 2 });
  }
  const sex = { M: "MALE", F: "FEMALE" }[p.sex] || p.sex || "";
  w.table([
    [`NAME: ${p.name || ""}`, `IP NO: ${p.ip_number || ""}`, `WARD: ${p.ward || ""}${p.bed ? " / BED " + p.bed : ""}`],
    [`AGE: ${num(p.age_years)} YEARS`, (a.unit || "").toUpperCase(), `DOA: ${fmt(a.date_of_admission)}`],
    [`SEX: ${sex}` + (p.spouse_name ? ` / HUSBAND NAME: ${p.spouse_name}` : ""), `UHID NO: ${p.uhid || ""}`,
      `${death ? "DATE/TIME OF DEATH" : "DOD"}: ${fmt(a.date_of_discharge, death)}`],
  ], { boldHeader: false });
  if (a.payer === "PMJAY") w.para(`PM-JAY ID: ${a.pmjay_beneficiary_id || ""}   PACKAGE: ${a.pmjay_package_code || ""}`, { before: 2 });
  if (a.payer === "TPA") w.para(`TPA: ${a.tpa_name || ""}   PRE-AUTH NO: ${a.preauth_number || ""}`, { before: 2 });
}
let _D = null;
const D_ = () => _D;

export function buildSummary(D, c, profile = {}, { draft = false, signoffSheet = false } = {}) {
  _D = D;
  if (!draft && !["SR_REVIEWED", "CONSULTANT_SIGNED"].includes(c.status))
    throw new NotReadyError(`Case is ${c.status}; final copy needs SR review complete (no open BLOCK/WARN flags).`);
  const w = writer(D, profile), a = c.admission, k = c.course, s = c.signatures;
  const death = isDeath(c) || a.document_type === "DEATH";
  const fs = profile.fontSizePt || 9;
  header(w, c, profile);
  w.para(death ? "DEATH  SUMMARY" : "DISCHARGE  SUMMARY", { bold: true, center: true, size: fs + 3, before: 4 });
  w.labelled("ADMITTING UNIT CHIEF", a.unit_chief);
  w.labelled("ADMITTING CONSULTANT", a.consultant);
  w.labelled("ADMITTING DIAGNOSIS", k.provisional_diagnosis !== k.final_diagnosis ? k.provisional_diagnosis : null);
  w.labelled(k.provisional_diagnosis ? "FINAL DIAGNOSIS" : "DIAGNOSIS", k.final_diagnosis);
  w.labelled("CO-MORBIDITIES", (k.comorbidities || []).join(", "));
  w.labelled("CHIEF COMPLAINTS", k.chief_complaints);
  w.labelled("HISTORY OF PRESENTING ILLNESS", k.history);
  w.labelled("MENSTRUAL HISTORY", k.menstrual_history);
  const oh = k.obstetric_history;
  if (oh && (oh.raw || oh.notes)) w.labelled("OBSTETRIC HISTORY", [oh.married_life_years ? `Married life – ${num(oh.married_life_years)} yrs.` : "", oh.raw, oh.notes].filter(Boolean).join(" "));
  w.labelled("PAST HISTORY", k.past_history);
  w.labelled("PERSONAL HISTORY", k.personal_history);
  w.labelled("FAMILY HISTORY", k.family_history);
  w.labelled("ON EXAMINATION", k.examination);
  w.labelled("PER SPECULUM / PER VAGINA", k.per_speculum_vaginal);
  w.labelled("PER RECTUM", k.per_rectal);

  if (c.labs.length || c.imaging.length) {
    w.para("INVESTIGATIONS", { bold: true, before: 4 });
    w.labelled("BLOOD GROUP", c.patient.blood_group, 0);
    const lo = a.date_of_admission ? Date.parse(a.date_of_admission.slice(0, 10)) : null;
    for (const panel of c.labs) {
      const res = panel.results.filter(r => r.value != null);
      if (!res.length) continue;
      const tests = [...new Set(res.map(r => r.test))];
      const byDate = new Map();
      for (const r of res) {
        let key = fmt(r.collected_at) || "Undated";
        if (lo && r.collected_at && (lo - Date.parse(r.collected_at.slice(0, 10))) / 864e5 > 2) key += " (previous)";
        if (!byDate.has(key)) byDate.set(key, {});
        byDate.get(key)[r.test] = num(r.value);
      }
      w.para(panel.panel, { bold: true, before: 3 });
      w.table([["Date", ...tests.map(t => LAB_LABELS[t] || t)], ...[...byDate].map(([d, v]) => [d, ...tests.map(t => v[t] || "")])]);
    }
    for (const im of c.imaging) if (im.impression) w.labelled(`${im.modality} ${im.region || ""}`.trim() + (im.performed_at ? ` (${fmt(im.performed_at)})` : ""), im.impression);
  }
  const ip = c.drug_chart.filter(d => d.phase === "INPATIENT");
  if (ip.length) { w.para("TREATMENT GIVEN", { bold: true, before: 4 }); ip.forEach(d => w.para(drugLine(d))); }
  if ((k.procedures || []).length) w.labelled("PROCEDURES", k.procedures.join("\n"));
  const dl = k.delivery;
  if (dl) {
    w.para("DELIVERY DETAILS", { bold: true, before: 4 });
    w.labelled("Event", dl.event.replaceAll("_", " ").toLowerCase().replace(/\b\w/g, x => x.toUpperCase()) + (dl.at ? ` on ${fmt(dl.at, true)}` : ""), 0);
    w.labelled("Indication", dl.indication, 0);
    w.labelled("Gestational age", dl.gestational_age_weeks ? `${num(dl.gestational_age_weeks)} weeks` : null, 0);
    w.labelled("Baby", [{ M: "Male", F: "Female", AMBIGUOUS: "Ambiguous" }[dl.baby_sex], dl.baby_weight_kg ? `${num(dl.baby_weight_kg)} kg` : "", dl.apgar_1_5 ? `APGAR ${dl.apgar_1_5}` : ""].filter(Boolean).join(", "), 0);
    w.labelled("Third stage", dl.third_stage_note, 0);
    w.labelled("Anti-D", dl.anti_d_note, 0);
  }
  w.labelled("COURSE IN THE HOSPITAL", k.course_in_hospital);
  if ((k.inpatient_severity_criteria || []).length) w.labelled("INDICATION FOR INPATIENT CARE", k.inpatient_severity_criteria.map(x => `• ${x}`).join("\n"));
  k.icu_transfers.forEach((t, i) => w.labelled(`ICU TRANSFER ${i + 1}`, fmt(t.transferred_at, true) + (t.reason ? ` – ${t.reason}` : "") + (t.returned_at ? `; shifted back ${fmt(t.returned_at, true)}` : "")));

  if (death) {
    const d = k.death;
    if (d) {
      w.labelled("DATE AND TIME OF DEATH", fmt(d.time_of_death, true));
      w.para("CAUSE OF DEATH", { bold: true, before: 4 });
      w.labelled("I (a) Immediate cause", d.cause.immediate, 0);
      w.labelled("   (b) Antecedent cause", d.cause.antecedent, 0);
      w.labelled("   (c) Underlying cause", d.cause.underlying, 0);
      w.labelled("II  Other significant conditions", d.cause.contributory, 0);
      w.labelled("RESUSCITATION", d.resuscitation_note);
      w.labelled("FAMILY COUNSELLING", d.family_counseling_note);
      w.labelled("MLC", d.mlc === true ? "Yes" : d.mlc === false ? "No" : null);
      w.labelled("BODY HANDED OVER TO", d.body_handed_over_to);
    }
  } else {
    const dc = c.drug_chart.filter(d => d.phase === "DISCHARGE");
    if (dc.length || k.advice_on_discharge) {
      w.para("ADVICE ON DISCHARGE", { bold: true, before: 4 });
      dc.forEach(d => w.para(drugLine(d)));
      if (k.advice_on_discharge) w.para(k.advice_on_discharge);
    }
    w.labelled("FOLLOW UP", k.follow_up);
    w.labelled("CONDITION AT DISCHARGE", k.condition_at_discharge);
  }
  if (profile.emergencyContact) w.labelled("IN CASE OF EMERGENCY KINDLY CONTACT", profile.emergencyContact);
  const sigStart = w.body.length;
  w.labelled("DUTY POST GRADUATES", s.duty_postgraduates, 6, true);
  const cons = s.consultant_name || a.consultant;
  w.para("SIGNATURE OF CONSULTANTS:" + (cons ? ` ${cons}` : ""), { bold: true, before: 10, keepNext: true });
  for (const x of s.other_signatories || []) w.para(x.toUpperCase().startsWith("SIGNATURE") ? x : `SIGNATURE OF ${x}`, { bold: true, before: 10, keepNext: true });
  if (s.unit_chief || a.unit_chief) w.para(`SIGNATURE OF UNIT CHIEF: ${s.unit_chief || a.unit_chief}`, { bold: true, before: 10, keepNext: true });
  w.labelled("SUMMARY PREPARED BY", s.prepared_by, 8, true);
  if (s.department && normDept(s.department) !== normDept(a.department)) w.labelled("DEPARTMENT", s.department.toUpperCase(), 4, true);
  if (!death && s.received_by) w.labelled("SUMMARY EXPLAINED / ISSUED TO", s.received_by, 3, true);
  w.para(`Ref ${c.case_id}`, { size: 6, color: "808080", before: 4 });
  void sigStart;

  if (signoffSheet) sheet(w, c, fs);
  const headers = draft ? { default: new D.Header({ children: [new D.Paragraph({ alignment: D.AlignmentType.CENTER,
    children: [new D.TextRun({ text: "DRAFT – NOT FOR UPLOAD – UNDER REVIEW", bold: true, color: "C00000" })] })] }) } : undefined;
  return new D.Document({
    styles: { default: { document: { run: { font: profile.font || "Cambria", size: w.size } } } },
    sections: [{ properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 720, bottom: 720, left: 720, right: 720 } } }, headers, children: w.body }],
  });
}

function sheet(w, c, fs) {
  w.pageBreak();
  w.para("REVIEW & SIGN-OFF SHEET", { bold: true, center: true, size: fs + 3 });
  w.para("For the consultant's signature. Not part of the uploaded summary.", { italic: true, center: true });
  const p = c.patient;
  w.para(`${p.name || ""} · UHID ${p.uhid || ""} · IP ${p.ip_number || ""} · ${c.admission.department || ""}`, { bold: true, before: 4 });
  const flags = c.flags.filter(f => f.severity !== "INFO");
  if (flags.length) {
    w.table([["#", "Check", "Finding", "Resolution", "By"], ...flags.map((f, i) => {
      const r = f.resolution;
      return [String(i + 1), `${f.rule_id} ${f.severity}`, `${f.title}: ${f.message}`,
        r ? `${r.action.replaceAll("_", " ").toLowerCase().replace(/^\w/, x => x.toUpperCase())}: ${r.note}` : "OPEN",
        r ? `${r.by} (${r.role}) ${fmt(r.at, true)}` : ""];
    })], { widthsCm: [0.7, 2.2, 8.4, 4.6, 2.5] });
  } else w.para("No safety or claim flags were raised.", { before: 4 });
  const t = c.timeline, tat = turnaround(c);
  w.labelled("Discharge decision", fmt(t.discharge_decision_at, true));
  w.labelled("Summary ready (SR reviewed)", fmt(t.sr_reviewed_at, true) + (tat.to_summary_ready != null ? `  (${tat.to_summary_ready} min after decision)` : ""));
  const los = losDays(c);
  w.labelled("Length of stay", los ? `${los} day(s)` : null);
  w.para("I have reviewed this summary and the resolutions above.", { before: 10 });
  w.table([["Consultant name", "Signature", "Date / time"], ["", "", ""]], { widthsCm: [6, 6, 6] });
  w.para("Changes requested (if any):", { bold: true, before: 8 });
  w.table([[" "], [" "], [" "]], { boldHeader: false });
  w.body.push(new (D_().Paragraph)({ spacing: { before: 0, after: 0, line: 20, lineRule: "exact" } })); // Word needs a paragraph after a final table
}

export async function sha256Hex(bytes) {
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

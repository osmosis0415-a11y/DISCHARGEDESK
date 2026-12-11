// In-browser port of dsa/rules.py + dsa/engine.py + dsa/parsing.py (same rules, same messages).
// The Python package is the reference; tests/js/parity.test.mjs checks both produce identical flags
// on every fixture. Tables (formulary, aliases, drug-lab holds) are generated from Python into data.js.
import { DATA } from "./data.js";

const { FORMULARY, ALIASES, DRUG_LAB, DEFAULT_RANGES } = DATA;
const ORAL_OPD_MANAGEABLE = new Set(DATA.ORAL_OPD_MANAGEABLE);
const ANTIBIOTICS = new Set(DATA.ANTIBIOTICS);
const PARENTERAL_FORMS = new Set(DATA.PARENTERAL_FORMS);
export const RULE_CATALOG = DATA.RULE_CATALOG;

// ------------------------------------------------------------------ formatting helpers (Python parity)
export const g = v => {
  if (v === null || v === undefined) return "None";
  const n = Number(v);
  if (Number.isInteger(n) && Math.abs(n) < 1e6) return String(n);
  return String(parseFloat(n.toPrecision(6)));
};
const r0 = v => String(Math.round(v));
const dateOnly = iso => (iso || "").slice(0, 10);
const ord = iso => { const [y, m, d] = dateOnly(iso).split("-").map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
const ts = iso => Date.parse(iso);
const pyStrDt = iso => (iso || "").replace("T", " ").replace(/\.\d+/, "").replace(/(\d\d:\d\d)$/, "$1:00");

// ------------------------------------------------------------------ difflib.get_close_matches port
function matchingBlocksLen(a, b) {
  // Ratcliff/Obershelp as in difflib.SequenceMatcher (no junk; inputs are short).
  const longest = (alo, ahi, blo, bhi) => {
    let besti = alo, bestj = blo, bestsize = 0, j2len = {};
    for (let i = alo; i < ahi; i++) {
      const newj2len = {};
      for (let j = blo; j < bhi; j++) {
        if (a[i] !== b[j]) continue;
        const k = (j2len[j - 1] || 0) + 1;
        newj2len[j] = k;
        if (k > bestsize) { besti = i - k + 1; bestj = j - k + 1; bestsize = k; }
      }
      j2len = newj2len;
    }
    return [besti, bestj, bestsize];
  };
  let total = 0;
  const queue = [[0, a.length, 0, b.length]];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop();
    const [i, j, k] = longest(alo, ahi, blo, bhi);
    if (k) {
      total += k;
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  return total;
}
const ratio = (a, b) => (a.length + b.length) ? 2 * matchingBlocksLen(a, b) / (a.length + b.length) : 1;
function closeMatch(word, choices, cutoff) {
  let best = null;
  for (const c of choices) {
    const s = ratio(c, word); // difflib sets seq2 = word, seq1 = candidate
    if (s >= cutoff && (!best || s > best[0] || (s === best[0] && c > best[1]))) best = [s, c];
  }
  return best ? best[1] : null;
}

export function normaliseGeneric(name) {
  if (!name) return null;
  let n = name.trim().toLowerCase().replaceAll(".", "");
  for (const p of ["tab ", "cap ", "inj ", "syp ", "susp ", "tablet ", "injection "]) if (n.startsWith(p)) n = n.slice(p.length);
  n = n.trim();
  if (n in FORMULARY || n in ALIASES) return ALIASES[n] || n;
  const first = n.split(/\s+/)[0] || n;
  const hit = ALIASES[n] || ALIASES[first] || (first in FORMULARY ? first : null);
  if (hit) return hit;
  const close = closeMatch(first, [...Object.keys(FORMULARY), ...Object.keys(ALIASES)], 0.85);
  if (close) return ALIASES[close] || close;
  return n;
}

// ------------------------------------------------------------------ parsing (dsa/parsing.py)
const FREQ_WORDS = { OD: 1, HS: 1, QHS: 1, STAT: 1, ONCE: 1, QD: 1, BD: 2, BID: 2, Q12H: 2, TDS: 3, TID: 3, Q8H: 3, QID: 4, Q6H: 4, Q4H: 6 };
const UNIT_MAP = { mg: "mg", gm: "g", g: "g", gram: "g", grams: "g", mcg: "mcg", "µg": "mcg", iu: "IU", u: "units", units: "units", ml: "ml", meq: "mEq" };
const DRUG_LINE = /^\s*(tab|cap|inj|syp|susp|neb|ivf)\.?\s+([a-z][a-z0-9\- ]*?)\s+(?:(?:p\/?o|iv|im|sc|s\/c|oral)\.?\s+)?(\d+(?:\.\d+)?)\s*(mg|gm|g|grams?|mcg|µg|iu|units|u|ml|meq)\b(.*)$/i;
const PATTERN_FREQ = /\b(\d(?:\.\d)?)\s*-\s*(\d(?:\.\d)?)\s*-\s*(\d(?:\.\d)?)(?:\s*-\s*(\d(?:\.\d)?))?\b/;
const DURATION = /[x×*]\s*(\d+)\s*(day|days|d|week|weeks|wk)\b/i;

export const toMg = (v, u) => (v == null || u == null) ? null : ({ mg: v, g: v * 1000, mcg: v / 1000 }[u] ?? null);

export function parseFrequency(text) {
  if (!text) return [null, null];
  const m = text.match(PATTERN_FREQ);
  if (m) return [m[0].replaceAll(" ", ""), m.slice(1).filter(x => x !== undefined).reduce((s, x) => s + parseFloat(x), 0)];
  for (const [w, n] of Object.entries(FREQ_WORDS)) if (new RegExp(`\\b${w}\\b`, "i").test(text)) return [w, n];
  if (/\bSOS\b|\bPRN\b/i.test(text)) return ["SOS", null];
  return [null, null];
}
export function parseDurationDays(text) {
  const m = (text || "").match(DURATION);
  if (!m) return null;
  return m[2].toLowerCase().startsWith("w") ? +m[1] * 7 : +m[1];
}
export function parseDrugLine(line) {
  const out = { raw: line, form: null, name: null, generic: null, dose_value: null, dose_unit: null, frequency: null, doses_per_day: null, duration_days: null };
  const m = line.match(DRUG_LINE);
  if (!m) return out;
  out.form = m[1].toUpperCase(); out.name = m[2].trim(); out.generic = normaliseGeneric(out.name);
  out.dose_value = parseFloat(m[3]); out.dose_unit = UNIT_MAP[m[4].toLowerCase()] ?? null;
  [out.frequency, out.doses_per_day] = parseFrequency(m[5]);
  out.duration_days = parseDurationDays(m[5]);
  return out;
}

// ------------------------------------------------------------------ flag helpers
function fnv(s) { let h = 0x811c9dc5; for (const ch of s) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16).padStart(8, "0"); }
function flag(rule_id, severity, category, title, message, evidence = [], suggested_action = null, key = "") {
  const basis = rule_id + "|" + key + "|" + evidence.map(e => e.path).join("|");
  return { id: `${rule_id}-${fnv(basis)}`, rule_id, severity, category, title, message, evidence, suggested_action, source: "RULE", resolution: null };
}
const ev = (path, value = null) => ({ path, value: value == null ? null : String(value) });

export function losDays(c) {
  const a = c.admission;
  if (!a.date_of_admission || !a.date_of_discharge || ts(a.date_of_discharge) < ts(a.date_of_admission)) return null;
  return Math.max(1, ord(a.date_of_discharge) - ord(a.date_of_admission));
}
function allLabs(c) { const out = []; c.labs.forEach((p, pi) => p.results.forEach((r, ri) => out.push([`labs[${pi}].results[${ri}]`, r]))); return out; }
function latest(c, test) {
  const hits = allLabs(c).filter(([, r]) => r.test.toUpperCase() === test && r.value != null);
  if (!hits.length) return [null, null];
  hits.sort((x, y) => (x[1].collected_at ? ts(x[1].collected_at) : -Infinity) - (y[1].collected_at ? ts(y[1].collected_at) : -Infinity));
  return hits[hits.length - 1];
}
const generic = d => d.generic || normaliseGeneric(d.name);
function textBlob(c) {
  const k = c.course;
  const parts = [k.course_in_hospital, k.final_diagnosis, k.provisional_diagnosis, k.advice_on_discharge,
    (k.procedures || []).join(" "), (k.inpatient_severity_criteria || []).join(" "), ...c.drug_chart.map(d => d.indication_note)];
  return parts.filter(Boolean).join(" ").toLowerCase();
}
export function ckdEpi2021(cr, age, sex) {
  const female = sex === "F";
  const [k, a] = female ? [0.7, -0.241] : [0.9, -0.302];
  const e = 142 * Math.min(cr / k, 1) ** a * Math.max(cr / k, 1) ** -1.2 * 0.9938 ** age;
  return e * (female ? 1.012 : 1);
}
const thousands = v => v > 1000 ? v / 1000 : v;
export function isAbnormal(r) {
  if (r.value == null) return false;
  let lohi = null;
  const m = (r.reference_range || "").match(/^\s*(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)/);
  if (m) lohi = [+m[1], +m[2]];
  lohi = lohi || DEFAULT_RANGES[r.test.toUpperCase()];
  if (!lohi) return false;
  const v = ["TLC", "PLT"].includes(r.test.toUpperCase()) ? thousands(r.value) : r.value;
  return v < lohi[0] || v > lohi[1];
}
export const isDeath = c => c.admission.outcome === "EXPIRED" || c.course.death != null;
const dept = s => (s || "").toLowerCase().replace("department of", "").replace("dept", "").replace(/[^a-z]/g, "");
const empty = v => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);

// ------------------------------------------------------------------ rules
const RULES = [];
const rule = (id, fn) => RULES.push([id, fn]);

rule("R01", c => {
  const f = [], doc = c.admission.document_type;
  if (isDeath(c) && doc !== "DEATH")
    f.push(flag("R01", "BLOCK", "LEGAL", "Expired patient filed as discharge",
      `Outcome is EXPIRED but the document is titled ${doc} SUMMARY. A death must be filed as a DEATH SUMMARY with cause of death; a discharge title is a medico-legal and claim defect.`,
      [ev("admission.document_type", doc), ev("admission.outcome", String(c.admission.outcome))], "Switch document type to DEATH and complete the death section."));
  if (doc === "DEATH" && c.signatures.received_by)
    f.push(flag("R01", "BLOCK", "LEGAL", "'Received by' on a death summary",
      "A death summary carries 'Body handed over to' with relation and ID, not a discharge 'RECEIVED BY: patient attenders' line.",
      [ev("signatures.received_by", c.signatures.received_by)], "Remove 'Received by'; record body handover in the death section."));
  if (doc === "DEATH" && c.admission.outcome && c.admission.outcome !== "EXPIRED")
    f.push(flag("R01", "BLOCK", "LEGAL", "Death summary for a non-expired patient", `Document is a DEATH SUMMARY but outcome is ${c.admission.outcome}.`, [ev("admission.outcome", c.admission.outcome)]));
  return f;
});

rule("R02", c => {
  if (!isDeath(c)) return [];
  const d = c.course.death;
  let missing = [];
  if (!d) missing = ["time_of_death", "cause.immediate", "cause.underlying", "family_counseling_note", "resuscitation_note"];
  else {
    if (!d.time_of_death) missing.push("time_of_death");
    if (!d.cause.immediate) missing.push("cause.immediate");
    if (!d.cause.underlying) missing.push("cause.underlying");
    if (!d.family_counseling_note) missing.push("family_counseling_note");
    if (!d.resuscitation_note) missing.push("resuscitation_note");
  }
  const f = [];
  if (missing.length)
    f.push(flag("R02", "BLOCK", "LEGAL", "Death record incomplete",
      "Missing: " + missing.join(", ") + ". MCCD-style cause chain, time of death, CPR/DNR note and family counselling note are required before sign-off.",
      missing.map(m => ev(`course.death.${m}`)), "Treating doctor to document these from the case sheet. Do not reconstruct from memory.", missing.join(",")));
  const m = (c.course.course_in_hospital || "").toLowerCase().match(/\b(icu|micu|sicu|ccu|hdu|shifted to intensive)\b/);
  if (m && !c.course.icu_transfers.length)
    f.push(flag("R02", "BLOCK", "LEGAL", "ICU transfer without timestamps", "Course mentions ICU care but no ICU transfer with date/time is recorded.",
      [ev("course.course_in_hospital", m[0])], "Add ICU transfer time and reason from the transfer note."));
  c.course.icu_transfers.forEach((t, i) => {
    if (!t.transferred_at) f.push(flag("R02", "BLOCK", "LEGAL", "ICU transfer time missing", "ICU transfer is recorded without a timestamp.", [ev(`course.icu_transfers[${i}].transferred_at`)]));
  });
  return f;
});

rule("R03", c => {
  const p = c.patient, a = c.admission, k = c.course;
  const req = {
    "patient.name": p.name, "patient.age_years": p.age_years, "patient.sex": p.sex, "patient.uhid": p.uhid || p.ip_number,
    "admission.date_of_admission": a.date_of_admission, "admission.date_of_discharge": a.date_of_discharge,
    "admission.department": a.department, "admission.consultant": a.consultant, "admission.payer": a.payer,
    "course.final_diagnosis": k.final_diagnosis, "course.course_in_hospital": k.course_in_hospital,
  };
  if (a.document_type === "DISCHARGE") Object.assign(req, { "course.condition_at_discharge": k.condition_at_discharge, "course.advice_on_discharge": k.advice_on_discharge, "course.follow_up": k.follow_up });
  if (a.payer === "PMJAY") Object.assign(req, { "admission.pmjay_beneficiary_id": a.pmjay_beneficiary_id, "admission.pmjay_package_code": a.pmjay_package_code });
  if (a.payer === "TPA") Object.assign(req, { "admission.tpa_name": a.tpa_name, "admission.preauth_number": a.preauth_number });
  const missing = Object.entries(req).filter(([, v]) => empty(v)).map(([k2]) => k2);
  if (!missing.length) return [];
  const claim = ["admission.pmjay_beneficiary_id", "admission.pmjay_package_code", "admission.preauth_number", "admission.tpa_name"];
  return [flag("R03", "BLOCK", missing.some(m => claim.includes(m)) ? "CLAIM" : "DATA", `${missing.length} mandatory field(s) empty`,
    "Empty: " + missing.join(", "), missing.map(m => ev(m)), "Fill from the case sheet / registration desk.", missing.join(","))];
});

rule("R04", c => {
  const a = c.admission, f = [];
  if (a.date_of_admission && a.date_of_discharge && ts(a.date_of_discharge) < ts(a.date_of_admission)) {
    f.push(flag("R04", "BLOCK", "DATA", "Discharge before admission", "DOD is earlier than DOA.",
      [ev("admission.date_of_admission", pyStrDt(a.date_of_admission)), ev("admission.date_of_discharge", pyStrDt(a.date_of_discharge))]));
    return f;
  }
  const d = c.course.death;
  if (d && d.time_of_death && a.date_of_discharge && Math.abs(ts(d.time_of_death) - ts(a.date_of_discharge)) / 1000 > 3600)
    f.push(flag("R04", "BLOCK", "LEGAL", "Time of death ≠ DOD", "Time of death and the date/time of discharge/death differ by more than 1 hour.",
      [ev("course.death.time_of_death", pyStrDt(d.time_of_death)), ev("admission.date_of_discharge", pyStrDt(a.date_of_discharge))]));
  if (a.date_of_admission && a.date_of_discharge) {
    const lo = ord(a.date_of_admission), hi = ord(a.date_of_discharge), loS = dateOnly(a.date_of_admission), hiS = dateOnly(a.date_of_discharge);
    const within = r => r.collected_at && lo - 2 <= ord(r.collected_at) && ord(r.collected_at) <= hi;
    const labs = allLabs(c);
    const inStayAny = labs.some(([, r]) => within(r));
    if (inStayAny) for (const [path, r] of labs)
      if (r.collected_at && !within(r))
        f.push(flag("R04", "WARN", "CLAIM", "Lab dated outside the stay", `${r.test} dated ${dateOnly(r.collected_at)} is outside ${loS}–${hiS} (allowing 2 pre-admission days).`,
          [ev(`${path}.collected_at`, pyStrDt(r.collected_at))]));
    const dated = labs.filter(([, r]) => r.collected_at).map(([, r]) => r);
    if (dated.length && !labs.some(([, r]) => within(r))) {
      const earliest = dated.map(r => r.collected_at).sort((x, y) => ts(x) - ts(y))[0];
      f.push(flag("R04", "BLOCK", "CLAIM", "No investigations from this admission",
        `All ${dated.length} lab values predate this stay (earliest ${dateOnly(earliest)}). Auditors read this as no work-up during the billed admission.`,
        [ev("labs", `${dated.length} results, none dated ${loS}–${hiS}`)], "Attach this admission's reports, or label old values as 'previous reports'."));
    }
    c.course.icu_transfers.forEach((t, i) => {
      if (t.transferred_at && !(ts(a.date_of_admission) <= ts(t.transferred_at) && ts(t.transferred_at) <= ts(a.date_of_discharge)))
        f.push(flag("R04", "BLOCK", "LEGAL", "ICU transfer outside stay", "ICU transfer time falls outside admission–discharge.", [ev(`course.icu_transfers[${i}].transferred_at`, pyStrDt(t.transferred_at))]));
    });
  }
  return f;
});

rule("R05", c => {
  const los = losDays(c);
  if (los == null) return [];
  const a = c.admission, f = [];
  c.drug_chart.forEach((d, i) => {
    if (d.phase !== "INPATIENT") return;
    if (d.duration_days && d.duration_days > los)
      f.push(flag("R05", "BLOCK", "CLAIM", "Inpatient treatment longer than stay",
        `${d.name} charted for ${g(d.duration_days)} days on a ${los}-day stay. Claim auditors reject billed treatment days that exceed the admission.`,
        [ev(`drug_chart[${i}].duration_days`, g(d.duration_days)), ev("admission.date_of_admission", dateOnly(a.date_of_admission)), ev("admission.date_of_discharge", dateOnly(a.date_of_discharge))],
        "Correct to the days actually given, or move the remainder to discharge medication."));
    for (const fld of ["start_date", "stop_date"]) {
      const v = d[fld];
      if (v && !(ord(a.date_of_admission) <= ord(v) && ord(v) <= ord(a.date_of_discharge)))
        f.push(flag("R05", "BLOCK", "CLAIM", "Inpatient drug dated outside stay", `${d.name} ${fld.replace("_", " ")} ${v} is outside the admission.`, [ev(`drug_chart[${i}].${fld}`, v)]));
    }
  });
  return f;
});

rule("R06", c => {
  const f = [], unknown = [];
  c.drug_chart.forEach((d, i) => {
    const gname = generic(d), mg = toMg(d.dose_value, d.dose_unit);
    if (!gname || mg == null) return;
    const ref = FORMULARY[gname];
    if (!ref) { unknown.push([i, d]); return; }
    const problems = [];
    if (mg > ref.max_single_mg) problems.push(`single dose ${g(mg)} mg > max ${g(ref.max_single_mg)} mg (${r0(mg / ref.max_single_mg)}x)`);
    if (d.doses_per_day && mg * d.doses_per_day > ref.max_daily_mg) problems.push(`daily ${g(mg * d.doses_per_day)} mg > max ${g(ref.max_daily_mg)} mg`);
    if (!problems.length) return;
    const e = [ev(`drug_chart[${i}].dose_value`, `${g(d.dose_value)} ${d.dose_unit}`)];
    const clone = c.drug_chart.findIndex((o, j) => j !== i && o.dose_value === d.dose_value && o.dose_unit === d.dose_unit && generic(o) !== gname);
    let msg = `${d.form || ""} ${d.name}: ` + problems.join("; ") + ".";
    if (clone >= 0) {
      const o = c.drug_chart[clone];
      msg += ` Same strength as ${o.form || ""} ${o.name} ${g(o.dose_value)} ${o.dose_unit} (row ${clone + 1}): likely copy-paste.`;
      e.push(ev(`drug_chart[${clone}].dose_value`, `${g(o.dose_value)} ${o.dose_unit}`));
    }
    f.push(flag("R06", "BLOCK", "SAFETY", "Dose above ceiling", msg.trim(), e, "Verify against the nursing drug chart and correct the strength."));
  });
  if (unknown.length)
    f.push(flag("R06", "INFO", "SAFETY", "Drugs not in pilot formulary", "Not ceiling-checked: " + [...new Set(unknown.map(([, d]) => d.name || "?"))].sort().join(", "),
      unknown.map(([i, d]) => ev(`drug_chart[${i}].name`, d.name))));
  return f;
});

rule("R07", c => {
  const groups = new Map();
  c.drug_chart.forEach((d, i) => { const gn = generic(d); if (gn) { const k = gn + "\u0000" + d.phase; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); } });
  const f = [];
  const sig = d => JSON.stringify([d.dose_value, d.dose_unit, (d.frequency || "").toUpperCase()]);
  for (const [key, idx] of groups) {
    const [gn, phase] = key.split("\u0000");
    if (phase !== "INPATIENT" || !groups.has(gn + "\u0000DISCHARGE")) continue;
    for (const i of idx) for (const j of groups.get(gn + "\u0000DISCHARGE")) {
      const a = c.drug_chart[i], b = c.drug_chart[j];
      if (!(a.start_date && b.start_date)) continue;
      const aEnd = a.stop_date || a.start_date, bEnd = b.stop_date || b.start_date;
      if (a.start_date <= bEnd && b.start_date <= aEnd && sig(a) !== sig(b))
        f.push(flag("R07", "BLOCK", "SAFETY", `Conflicting ${gn} dosing across sections`,
          `${a.page_ref || "Treatment"}: ${gn} ${g(a.dose_value)}${a.dose_unit} ${a.frequency}; ${b.page_ref || "Advice"}: ${gn} ${g(b.dose_value)}${b.dose_unit} ${b.frequency} for overlapping dates (${b.start_date}–${bEnd}). The patient will follow one of these.`,
          [ev(`drug_chart[${i}].frequency`, a.frequency), ev(`drug_chart[${j}].frequency`, b.frequency)],
          "Confirm the intended regimen with the consultant and make both sections match."));
    }
  }
  for (const [key, idx] of groups) {
    if (idx.length < 2) continue;
    const [gn, phase] = key.split("\u0000");
    const rows = idx.map(i => c.drug_chart[i]);
    if (new Set(rows.map(sig)).size < 2) continue;
    if (rows.every(r => r.start_date) && rows.some(r => r.indication_note)) continue;
    const desc = idx.map((i, n) => { const r = rows[n]; return r.dose_value != null ? `${r.page_ref || `row ${i + 1}`}: ${g(r.dose_value)}${r.dose_unit || ""} ${r.frequency || "?"}` : `row ${i + 1}: dose ?`; }).join("; ");
    f.push(flag("R07", "BLOCK", "SAFETY", `Conflicting ${gn} dosing`, `${phase[0] + phase.slice(1).toLowerCase()} ${gn} appears with different dose/frequency: ${desc}.`,
      idx.map(i => ev(`drug_chart[${i}]`, String(c.drug_chart[i].frequency))), "Confirm the single correct regimen; if it was changed, date each regimen and add the reason."));
  }
  return f;
});

function drugLabHolds(c) {
  const f = [];
  c.drug_chart.forEach((d, i) => {
    const gn = generic(d);
    for (const [drug, test, op, thr, sev, why] of DRUG_LAB) {
      if (gn !== drug) continue;
      const [path, r] = latest(c, test);
      if (!r) continue;
      const v = ["TLC", "PLT"].includes(test) ? thousands(r.value) : r.value;
      if (!(op === "<" ? v < thr : v > thr)) continue;
      let severity = sev;
      if (d.indication_note && severity === "BLOCK") severity = "WARN";
      f.push(flag("R08", severity, "SAFETY", `${d.name} with ${test} ${g(r.value)}`,
        `${why}. Latest ${test} ${g(r.value)}` + (r.collected_at ? ` (dated ${dateOnly(r.collected_at)})` : "")
        + `; ${d.name} is on the ${d.phase === "DISCHARGE" ? "discharge advice" : "treatment chart"}.` + (d.indication_note ? "" : " No rationale documented."),
        [ev(`${path}.value`, `${test} ${g(r.value)}`), ev(`drug_chart[${i}].name`, d.name)],
        "Hold / adjust per protocol, or document why it is continued (oncologist decision).", `${gn}-${test}-${d.phase}`));
    }
  });
  return f;
}

rule("R08", c => {
  const f = drugLabHolds(c);
  const [path, cr] = latest(c, "CREAT");
  if (!cr) return f;
  const p = c.patient;
  const egfr = (p.age_years && ["M", "F"].includes(p.sex)) ? ckdEpi2021(cr.value, p.age_years, p.sex) : null;
  c.drug_chart.forEach((d, i) => {
    const gn = generic(d);
    const renal = (FORMULARY[gn || ""] || {}).renal;
    if (!renal) return;
    const [contra, caution] = renal;
    const e = [ev(`${path}.value`, `Creatinine ${g(cr.value)}`), ev(`drug_chart[${i}].name`, d.name)];
    if (egfr == null) {
      if (cr.value >= 1.5) f.push(flag("R08", "WARN", "SAFETY", `${d.name} with raised creatinine`, `Creatinine ${g(cr.value)} mg/dL; eGFR not computable (age/sex missing).`, e));
      return;
    }
    let sev = null, word;
    if (contra != null && egfr < contra) { sev = "BLOCK"; word = "contraindicated"; }
    else if (caution != null && egfr < caution) { sev = "WARN"; word = "needs dose adjustment"; }
    if (!sev) return;
    if (d.indication_note && sev === "BLOCK") sev = "WARN";
    const [, urea] = latest(c, "UREA");
    const msg = `${d.form || ""} ${d.name} ${word} at eGFR ${r0(egfr)} (creatinine ${g(cr.value)}` + (urea ? `, urea ${g(urea.value)}` : "") + ", CKD-EPI 2021)."
      + (d.indication_note ? "" : " No renal rationale documented.");
    f.push(flag("R08", sev, "SAFETY", `${d.name} vs renal function`, msg.trim(), e, "Stop/adjust, or document the clinical rationale in the drug row.", gn || ""));
  });
  return f;
});

const NORMAL_CLAIM = /(investigations?|labs?|reports?|blood tests?|work-?up)[^.]{0,60}?(were |was |are |is )?(within normal limits|wnl|normal|unremarkable|nad)\b/i;
rule("R09", c => {
  const m = (c.course.course_in_hospital || "").match(NORMAL_CLAIM);
  if (!m) return [];
  const abn = allLabs(c).filter(([, r]) => isAbnormal(r));
  if (!abn.length) return [];
  const listing = abn.slice(0, 6).map(([, r]) => `${r.test} ${g(r.value)}`).join(", ");
  return [flag("R09", "BLOCK", "LEGAL", "Course says investigations normal",
    `Course states "${m[0]}" but ${abn.length} result(s) are abnormal: ${listing}.`,
    [ev("course.course_in_hospital", m[0]), ...abn.slice(0, 6).map(([p, r]) => ev(`${p}.value`, `${r.test} ${g(r.value)}`))],
    "Replace the blanket statement with the actual significant results.")];
});

const CRITICAL = [
  ["HB", v => v < 7.0, "Hb < 7 g/dL", /prbc|transfus|blood unit|palliative|dnr|declined|refused|iron sucrose|fcm/],
  ["TLC", v => thousands(v) > 20 || thousands(v) < 2.0, "TLC > 20k or < 2k", /leukemoid|leuk(a)?emia|cml|aml|steroid[- ]induced|palliative|haematolog|hematolog|g-?csf|febrile neutropenia/],
  ["PLT", v => thousands(v) < 20, "Platelets < 20k", /platelet transfus|sdp|rdp|prp|palliative|dengue/],
  ["K", v => v > 6.0 || v < 2.8, "K+ critical", /kcl|potassium|insulin.?dextrose|calcium gluconate|dialysis|resonium|k bind/],
  ["NA", v => v < 120 || v > 160, "Na+ critical", /hypertonic|3% ?nacl|fluid restrict|tolvaptan|free water|hyponatr|hypernatr/],
  ["CREAT", v => v >= 3.0, "Creatinine ≥ 3", /aki|ckd|dialysis|nephrolog|renal|esrd|hemodialysis/],
  ["RBS", v => v < 54 || v > 400, "Glucose critical", /insulin|dextrose|dka|hypoglyc|hyperglyc/],
  ["INR", v => v > 4, "INR > 4", /vitamin k|ffp|warfarin (held|stopped)|coagulopathy/],
];
rule("R10", c => {
  const blob = textBlob(c);
  const onAbx = c.drug_chart.some(d => d.phase === "INPATIENT" && ANTIBIOTICS.has(generic(d)));
  const f = [];
  for (const [test, pred, label, addressed] of CRITICAL) {
    for (const [path, r] of allLabs(c)) {
      if (r.test.toUpperCase() !== test || r.value == null || !pred(r.value)) continue;
      let handled = addressed.test(blob);
      if (test === "TLC" && thousands(r.value) > 20 && onAbx) handled = true;
      if (handled) continue;
      const extra = test === "TLC" && thousands(r.value) > 20 ? " No antibiotic on the drug chart." : "";
      f.push(flag("R10", "BLOCK", "SAFETY", `Unaddressed: ${label}`,
        `${test} ${g(r.value)} with no documented action or rationale (treatment, transfusion, palliative/DNR decision, or explanation).${extra}`,
        [ev(`${path}.value`, `${test} ${g(r.value)}`)], "Document what was done, or why nothing was done."));
      break;
    }
  }
  return f;
});

rule("R11", c => {
  const a = c.admission, k = c.course;
  if (!["PMJAY", "TPA"].includes(a.payer) || isDeath(c)) return [];
  const los = losDays(c);
  const ip = c.drug_chart.filter(d => d.phase === "INPATIENT");
  const parenteral = ip.filter(d => PARENTERAL_FORMS.has((d.form || "").toUpperCase()) || ["IV", "IM", "SC"].includes((d.route || "").toUpperCase()));
  const oralOnly = ip.length > 0 && !parenteral.length;
  const support = (k.procedures || []).length || k.icu_transfers.length || (k.inpatient_severity_criteria || []).length;
  if (support || (!oralOnly && ip.length)) return [];
  const oralNames = [...new Set(ip.map(d => generic(d) || d.name || "?"))].sort();
  const opd = oralNames.filter(n => ORAL_OPD_MANAGEABLE.has(n));
  let msg = `${los || "?"}-day ${a.payer} admission with ` + (ip.length ? "only oral medication (" + oralNames.join(", ") + ")" : "no inpatient drug chart")
    + ", no procedure, no ICU stay and no documented inpatient severity criteria. Expect an 'OPD-manageable' rejection.";
  if (opd.length) msg += ` ${opd.join(", ")} is routinely given as outpatient.`;
  return [flag("R11", "BLOCK", "CLAIM", "No documented inpatient necessity", msg,
    [ev("course.inpatient_severity_criteria", "[]"), ...ip.slice(0, 5).map(d => ev(`drug_chart[${c.drug_chart.indexOf(d)}].form`, d.form))],
    "If admission was clinically needed, the treating doctor documents the actual criteria (e.g. vitals, toxicity grade, monitoring need). If not, do not bill as inpatient.")];
});

rule("R12", c => {
  const h = c.admission.department, s = c.signatures.department;
  if (h && s && dept(h) !== dept(s))
    return [flag("R12", "BLOCK", "FORMAT", "Header and signature departments differ", `Header says ${h}; signature block says ${s}. Template copied from another unit?`,
      [ev("admission.department", h), ev("signatures.department", s)], "Use the admitting department's template and signatory.")];
  return [];
});

const PLACEHOLDER = /(x{3,}|_{3,}|\{\{|\}\}|<<|>>|\[\s*\]|lorem|to be filled|tbd\b|\.\.\.\.)/i;
const COMMON_WORDS = ["chemotherapy", "adjuvant", "surgery", "transfusion", "diagnosis", "history", "hospital", "discharge", "treatment",
  "investigation", "carcinoma", "metastatic", "patient", "admitted", "cycle", "radiotherapy", "satisfactory", "symptoms"];
function looksTruncated(text) {
  const t = text.trimEnd();
  if (!t || ".!?)]:".includes(t[t.length - 1])) return false;
  if (/(\s|^)[A-Za-z]{1,2}\/$/.test(t)) return true;
  const last = t.match(/[A-Za-z]+$/);
  if (!last || last[0].length < 4) return false;
  const w = last[0].toLowerCase();
  return COMMON_WORDS.some(cw => cw.startsWith(w) && cw !== w);
}
rule("R13", c => {
  const f = [], k = c.course;
  const fields = { "course.chief_complaints": k.chief_complaints, "course.history": k.history, "course.examination": k.examination,
    "course.final_diagnosis": k.final_diagnosis, "course.course_in_hospital": k.course_in_hospital, "course.advice_on_discharge": k.advice_on_discharge, "course.follow_up": k.follow_up };
  for (const [p, v] of Object.entries(fields)) {
    const m = v && v.match(PLACEHOLDER);
    if (m) f.push(flag("R13", "BLOCK", "FORMAT", "Template placeholder left in text", `${p} contains placeholder text '${m[0]}'.`, [ev(p, m[0])]));
  }
  for (const [p, v] of Object.entries(fields))
    if (v && looksTruncated(v)) {
      const tail = v.trim().slice(-30);
      f.push(flag("R13", "BLOCK", "FORMAT", "Text cut off mid-sentence", `${p} ends with "…${tail}". Looks truncated during copy-paste.`, [ev(p, tail)], "Complete the sentence from the case sheet."));
    }
  const texts = Object.entries(fields).filter(([, v]) => v && v.trim().length > 80).map(([p, v]) => [p, v.trim().toLowerCase()]);
  for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++)
    if (texts[i][1].slice(0, 80) === texts[j][1].slice(0, 80))
      f.push(flag("R13", "WARN", "FORMAT", "Section copy-pasted", `${texts[j][0]} starts with the same text as ${texts[i][0]}.`, [ev(texts[i][0]), ev(texts[j][0])],
        "Course in hospital should describe what happened during this stay."));
  const seen = new Map();
  c.drug_chart.forEach((d, i) => {
    const gn = generic(d);
    const s = JSON.stringify([d.phase, gn, d.dose_value, d.dose_unit, (d.frequency || "").toUpperCase(), d.start_date]);
    if (seen.has(s) && gn) f.push(flag("R13", "WARN", "FORMAT", "Duplicate drug row", `Row ${i + 1} duplicates row ${seen.get(s) + 1} (${d.name}).`, [ev(`drug_chart[${i}]`), ev(`drug_chart[${seen.get(s)}]`)]));
    if (!seen.has(s)) seen.set(s, i);
  });
  return f;
});

rule("R14", c => {
  const pending = [];
  for (const [path, r] of allLabs(c))
    if (r.value == null || (r.provenance.needs_confirmation && !r.provenance.confirmed_by)) pending.push(ev(`${path}.value`, r.provenance.raw_text || r.test));
  c.drug_chart.forEach((d, i) => {
    const pv = d.provenance;
    if ((pv.needs_confirmation && !pv.confirmed_by) || (d.dose_value == null && (d.frequency || "").toUpperCase() !== "SOS")) pending.push(ev(`drug_chart[${i}]`, pv.raw_text || d.name));
  });
  c.imaging.forEach((im, i) => { if (im.provenance.needs_confirmation && !im.provenance.confirmed_by) pending.push(ev(`imaging[${i}].impression`, im.provenance.raw_text)); });
  const cp = c.course.provenance;
  if (cp.needs_confirmation && !cp.confirmed_by) pending.push(ev("course", "voice transcript not confirmed"));
  if (!pending.length) return [];
  return [flag("R14", "BLOCK", "DATA", `${pending.length} value(s) need human confirmation`,
    "These were unreadable or low-confidence at capture and were left blank, not guessed. Confirm each against the source before sign-off.",
    pending, "Open each item, compare with the photo, type or confirm the value.", String(pending.length))];
});

// ---- OBG pack
const isObg = c => /obg|obstet|gyn/.test(dept(c.admission.department));
const isRhNeg = c => /neg|-ve|\bve-|rh\s*-/.test((c.patient.blood_group || "").toLowerCase()) || (c.course.final_diagnosis || "").toLowerCase().includes("rh negative");
const OBS = /(?:G(\d+))?\s*P(\d+)\s*(?:L(\d+))?\s*(?:A(\d+))?/i;

rule("OB1", c => {
  const dl = c.course.delivery;
  if (!dl || !isRhNeg(c)) return [];
  const blob = textBlob(c) + " " + (dl.anti_d_note || "").toLowerCase();
  if (/anti[- ]?d|rhogam|rho\(d\)|ict (negative|positive)|husband rh positive|husband.*negative/.test(blob)) return [];
  return [flag("OB1", "BLOCK", "SAFETY", "Anti-D not documented",
    `Rh-negative mother (${c.patient.blood_group || "per diagnosis"}) after ${dl.event.replaceAll("_", " ").toLowerCase()} with no anti-D given / ICT / husband's blood group documented.`,
    [ev("patient.blood_group", c.patient.blood_group), ev("course.delivery.anti_d_note")], "Document anti-D dose and time, or why it was not indicated.")];
});

rule("OB2", c => {
  const oh = c.course.obstetric_history;
  if (!oh || !oh.raw) return [];
  const m = oh.raw.replaceAll(" ", "").match(OBS);
  if (!m || !m[2]) return [flag("OB2", "WARN", "DATA", "Obstetric score not readable", `Obstetric history '${oh.raw}' is not in G/P/L/A form.`, [ev("course.obstetric_history.raw", oh.raw)])];
  const G = m[1] ? +m[1] : null, P = +m[2], L = m[3] ? +m[3] : null, A = m[4] ? +m[4] : null;
  const problems = [];
  if (G != null && P + (A || 0) > G + (c.course.delivery ? 1 : 0)) problems.push("para + abortions exceeds gravida");
  for (const [name, parsed, stored] of [["gravida", G, oh.gravida], ["para", P, oh.para], ["living", L, oh.living], ["abortions", A, oh.abortions]])
    if (parsed != null && stored != null && parsed !== stored) problems.push(`${name} ${stored} vs '${oh.raw}'`);
  return problems.length ? [flag("OB2", "WARN", "DATA", "Obstetric score inconsistent", problems.join("; ") + ".", [ev("course.obstetric_history.raw", oh.raw)])] : [];
});

rule("OB3", c => {
  const dl = c.course.delivery;
  if (!dl) return [];
  const need = { at: dl.at, third_stage_note: dl.third_stage_note };
  if (["VAGINAL_DELIVERY", "LSCS", "INSTRUMENTAL"].includes(dl.event)) Object.assign(need, { baby_sex: dl.baby_sex, baby_weight_kg: dl.baby_weight_kg, apgar_1_5: dl.apgar_1_5, gestational_age_weeks: dl.gestational_age_weeks });
  if (["LSCS", "INSTRUMENTAL"].includes(dl.event)) need.indication = dl.indication;
  const missing = Object.entries(need).filter(([, v]) => v == null || v === "").map(([k]) => k);
  if (!missing.length) return [];
  const ev0 = dl.event.replaceAll("_", " ").toLowerCase().replace(/\b\w/g, x => x.toUpperCase());
  return [flag("OB3", "BLOCK", "CLAIM", "Delivery record incomplete", `${ev0}: missing ${missing.join(", ")}. PM-JAY obstetric packages are audited on these.`,
    missing.map(k => ev(`course.delivery.${k}`)), "Copy from the labour / OT notes.", missing.join(","))];
});

rule("OB4", c => {
  if (!isObg(c) || c.patient.sex === "M") return [];
  const k = c.course;
  const missing = Object.entries({ "course.menstrual_history": k.menstrual_history, "course.obstetric_history": k.obstetric_history && k.obstetric_history.raw,
    "course.per_speculum_vaginal": k.per_speculum_vaginal, "patient.blood_group": c.patient.blood_group }).filter(([, v]) => !v).map(([p]) => p);
  if (!missing.length) return [];
  return [flag("OB4", "WARN", "DATA", "OBG sections missing", "Not documented: " + missing.map(m => m.split(".").pop().replaceAll("_", " ")).join(", ") + ".",
    missing.map(m => ev(m)), null, missing.join(","))];
});

// ------------------------------------------------------------------ C01 claim query gaps (insured stays)
const INSURED = ["PMJAY", "TPA", "CGHS_ECHS"];
const VAGUE_DIAGNOSIS = /\?|\b(r\/o|rule out|ruled out|under evaluation|for evaluation|to be evaluated|query|suspected|probable|provisional|differential|ddx|yet to be|awaiting)\b/i;
const HAS_DATE = /\b\d{1,2}[/.\-]\d{1,2}(?:[/.\-]\d{2,4})?\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i;
export const DELIVERY_WORDS = {
  LSCS: /\b(lscs|caesarean|cesarean|c-section)\b/i,
  VAGINAL_DELIVERY: /\b(delivery|nvd|vaginal)\b/i,
  INSTRUMENTAL: /\b(forceps|vacuum|ventouse|instrumental)\b/i,
  ABORTION: /\b(abortion|d\s*&\s*c|evacuation)\b/i,
  MTP: /\b(mtp)\b/i,
  ECTOPIC: /\b(ectopic|salpingectomy|laparotomy|laparoscop\w*)\b/i,
};
const datedByDelivery = (c, p) => { const dl = c.course.delivery; return !!(dl && dl.at && DELIVERY_WORDS[dl.event].test(p)); };

rule("C01", c => {
  const a = c.admission, k = c.course, f = [];
  if (!INSURED.includes(a.payer)) return [];
  if (k.final_diagnosis) {
    const m = k.final_diagnosis.match(VAGUE_DIAGNOSIS);
    if (m) f.push(flag("C01", "WARN", "CLAIM", "Final diagnosis reads as unconfirmed",
      `Final diagnosis contains '${m[0]}'. ${a.payer} auditors query or cut claims where the final diagnosis is not confirmed.`,
      [ev("course.final_diagnosis", k.final_diagnosis)], "Write the confirmed diagnosis, or state what the work-up established."));
  }
  const undated = (k.procedures || []).map((p, i) => [i, p]).filter(([, p]) => p && !HAS_DATE.test(p) && !datedByDelivery(c, p));
  if (undated.length) f.push(flag("C01", "WARN", "CLAIM", "Procedure without a date",
    "No date on: " + undated.map(([, p]) => `'${p}'`).join(", ") + ". Package claims are checked against the procedure date and the OT / procedure note.",
    undated.map(([i, p]) => ev(`course.procedures[${i}]`, p)), "Add the date from the OT register or procedure note.", undated.map(([, p]) => p).join(",")));
  const hasResults = c.labs.some(p => p.results.length) || c.imaging.length > 0;
  if (!hasResults) f.push(flag("C01", "WARN", "CLAIM", "No investigations recorded",
    `No lab or imaging results are recorded for this ${a.payer} stay. Insurers query a claim with no work-up attached.`,
    [ev("labs", "[]"), ev("imaging", "[]")], "Add this admission's reports (lab PDF, typed values or imaging impressions)."));
  if (!isDeath(c)) k.icu_transfers.forEach((t, i) => {
    if (t.transferred_at && !t.returned_at) f.push(flag("C01", "WARN", "CLAIM", "ICU stay without step-down time",
      `ICU transfer on ${dateOnly(t.transferred_at)} has no return time, so ICU days can't be counted or defended.`,
      [ev(`course.icu_transfers[${i}].returned_at`)], "Add the step-down time from the ICU transfer note."));
  });
  const noReport = c.imaging.map((s, i) => [i, s]).filter(([, s]) => !(s.impression || "").trim());
  if (noReport.length) f.push(flag("C01", "WARN", "CLAIM", "Imaging without a report",
    "No impression recorded for: " + noReport.map(([, s]) => s.modality + (s.region ? " " + s.region : "")).join(", ") + ". Insurers ask for the report of every billed study.",
    noReport.map(([i]) => ev(`imaging[${i}].impression`)), "Type the radiology impression, or attach the report."));
  return f;
});

// ------------------------------------------------------------------ engine / workflow (dsa/engine.py)
export const now = () => new Date().toISOString();
export class WorkflowError extends Error {}
const SEV = { BLOCK: 0, WARN: 1, INFO: 2 };

export function log(c, actor, role, action, detail = null) {
  c.audit_trail.push({ at: now(), actor, role, action, detail, content_hash: null });
}

export function audit(c) {
  const prior = Object.fromEntries(c.flags.filter(f => f.resolution).map(f => [f.id, f.resolution]));
  let flags = [];
  for (const [, fn] of RULES) flags.push(...fn(c));
  flags.push(flag("R15", "INFO", "DATA", "AI cross-check not run", "Deterministic rules ran. AI cross-check is disabled."));
  for (const f of flags) if (prior[f.id]) f.resolution = prior[f.id];
  flags = flags.map((f, i) => [f, i]).sort((x, y) => (SEV[x[0].severity] - SEV[y[0].severity]) || (x[0].rule_id < y[0].rule_id ? -1 : x[0].rule_id > y[0].rule_id ? 1 : x[1] - y[1])).map(x => x[0]);
  c.flags = flags;
  log(c, "system", "SYSTEM", "AUDIT", `${flags.filter(f => f.severity === "BLOCK").length} block / ${flags.filter(f => f.severity === "WARN").length} warn`);
  return flags;
}

export const openBlockers = c => c.flags.filter(f => f.severity === "BLOCK" && !f.resolution);
export const openWarnings = c => c.flags.filter(f => f.severity === "WARN" && !f.resolution);

export function resolveFlag(c, id, action, note, by, role) {
  const f = c.flags.find(x => x.id === id);
  if (!f) throw new WorkflowError(`No flag ${id}`);
  if (f.severity === "BLOCK" && action === "ACKNOWLEDGED") throw new WorkflowError("A BLOCK flag needs a correction or a documented rationale, not just an acknowledgement.");
  if (action === "OVERRIDDEN" && !["SR", "CONSULTANT"].includes(role)) throw new WorkflowError("Only SR or consultant can override.");
  if (!note || note.trim().length < 3) throw new WorkflowError("Type a short note.");
  f.resolution = { action, note, by, role, at: now() };
  log(c, by, role, "RESOLVE_FLAG", `${f.id} ${action}: ${note}`);
  return f;
}
export function submitJr(c, by) { audit(c); c.status = "JR_SUBMITTED"; c.timeline.jr_submitted_at = now(); log(c, by, "JR", "SUBMIT"); }
export function srComplete(c, by) {
  audit(c);
  if (openBlockers(c).length || openWarnings(c).length) throw new WorkflowError(`${openBlockers(c).length} blocking and ${openWarnings(c).length} warning flags still open.`);
  c.status = "SR_REVIEWED"; c.timeline.sr_reviewed_at = now(); log(c, by, "SR", "SR_REVIEW_COMPLETE");
}
export function recordSignoff(c, { method, consultant_name, recorded_by, role, printed_doc_hash, signed_at = null, comments = null }) {
  if (c.status !== "SR_REVIEWED") throw new WorkflowError("Consultant sign-off can only be recorded after SR review is complete.");
  if (method === "PAPER_SIGNATURE" && !["JR", "SR"].includes(role)) throw new WorkflowError("Paper sign-off is recorded by the JR or SR.");
  if (method === "MOBILE_APPROVE" && role !== "CONSULTANT") throw new WorkflowError("Mobile approval must come from the consultant's own login.");
  if (!consultant_name) throw new WorkflowError("Consultant name is required.");
  c.consultant_signoff = { method, consultant_name, signed_at: signed_at || now(), recorded_by, recorded_by_role: role, printed_doc_hash, signed_copy_image_ref: null, consultant_comments: comments };
  c.status = "CONSULTANT_SIGNED"; c.timeline.consultant_signed_at = c.consultant_signoff.signed_at;
  log(c, recorded_by, role, "CONSULTANT_SIGNOFF", `${method} by ${consultant_name}`);
}
export function turnaround(c) {
  const t = c.timeline, s = t.discharge_decision_at;
  const m = x => (s && x) ? Math.round((ts(x) - ts(s)) / 60000) : null;
  return { to_jr_submit: m(t.jr_submitted_at), to_summary_ready: m(t.sr_reviewed_at), to_consultant_signed: m(t.consultant_signed_at), to_bed_vacated: m(t.patient_left_at) };
}

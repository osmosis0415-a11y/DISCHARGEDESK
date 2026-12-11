// In-browser port of dsa/charges.py: the charge-capture list billing matches against the final bill.
// Reads the case only; never invents an item or amount. Lines from the course text quote their sentence.
// tests/js/parity.test.mjs checks this gives exactly the Python list on every fixture.
import { DATA } from "./data.js";
import { DELIVERY_WORDS, g, losDays } from "./engine.js";

const PARENTERAL_FORMS = new Set(DATA.PARENTERAL_FORMS);
const MENTIONS = DATA.CHARGE_MENTIONS.map(([label, src, coveredBy]) => [label, new RegExp(src, "i"), coveredBy]);
const HISTORY = new RegExp(DATA.CHARGE_HISTORY, "i");
const NEGATED = new RegExp(DATA.CHARGE_NEGATED, "i");
export const FIELDS = ["category", "item", "detail", "date", "quantity", "source", "check"];
export const HEADERS = ["Category", "Item", "Detail", "Date", "Qty", "Found in", "Check for billing"];

const day = iso => (iso || "").slice(0, 10);
const ord = iso => { const [y, m, d] = day(iso).split("-").map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
const row = (category, item, detail = "", date = "", quantity = "", source = "", check = "") =>
  ({ category, item, detail: detail || "", date: date || "", quantity: quantity || "", source, check: check || "" });
const snippet = s => { const t = s.split(/\s+/).filter(Boolean).join(" "); return t.length <= 120 ? t : t.slice(0, 119).trimEnd() + "…"; };
const sentences = text => (text || "").split(/[.;\n]+/).map(s => s.trim()).filter(Boolean);

export function chargeList(c) {
  const a = c.admission, k = c.course, rows = [];
  const doa = a.date_of_admission, dod = a.date_of_discharge;
  const inStay = (doa && dod && Date.parse(dod) >= Date.parse(doa)) ? d => ord(doa) <= ord(d) && ord(d) <= ord(dod) : () => true;

  // ---- bed and ICU days
  const los = losDays(c);
  rows.push(row("Bed days", "Ward stay", doa && dod ? `${day(doa)} to ${day(dod)}` : "", doa ? day(doa) : "",
    los != null ? `${los} days` : "", "admission.date_of_admission", los != null ? "" : "Admission or discharge date missing"));
  k.icu_transfers.forEach((t, i) => {
    const days = t.transferred_at && t.returned_at ? Math.max(1, ord(t.returned_at) - ord(t.transferred_at)) : null;
    rows.push(row("Bed days", "ICU stay", t.reason || "", t.transferred_at ? day(t.transferred_at) : "",
      days != null ? `${days} days` : "", `course.icu_transfers[${i}]`, days != null ? "" : "Transfer or step-down time missing; ICU days can't be counted"));
  });

  // ---- procedures
  const dl = k.delivery;
  let deliveryListed = false;
  (k.procedures || []).forEach((p, i) => {
    if (!p) return;
    const same = !!(dl && DELIVERY_WORDS[dl.event].test(p));
    deliveryListed = deliveryListed || same;
    rows.push(row("Procedure", p, "", same && dl.at ? day(dl.at) : "", "1", `course.procedures[${i}]`));
  });
  if (dl && !deliveryListed)
    rows.push(row("Procedure", DATA.DELIVERY_LABEL[dl.event], "From the delivery record", dl.at ? day(dl.at) : "", "1", "course.delivery", "Not in the procedures list; add it"));

  // ---- investigations: one line per panel per collection date
  c.labs.forEach((panel, pi) => {
    const groups = new Map();
    for (const r of panel.results) { const d = r.collected_at ? day(r.collected_at) : ""; if (!groups.has(d)) groups.set(d, []); groups.get(d).push(r.test); }
    for (const [d, tests] of groups) {
      const outside = !!d && !inStay(d);
      rows.push(row("Investigation", panel.panel === "OTHER" ? "Other tests" : panel.panel, tests.join(", "), d, "1", `labs[${pi}]`,
        outside ? "Dated outside this stay; confirm before billing" : ""));
    }
  });
  c.imaging.forEach((s, i) => rows.push(row("Imaging", s.modality + (s.region ? " " + s.region : ""), "", s.performed_at ? day(s.performed_at) : "", "1",
    `imaging[${i}]`, (s.impression || "").trim() ? "" : "No report recorded")));

  // ---- inpatient drugs and infusions
  c.drug_chart.forEach((d, i) => {
    if (d.phase !== "INPATIENT") return;
    let days = d.duration_days;
    if (days == null && d.start_date && d.stop_date && d.stop_date >= d.start_date) days = ord(d.stop_date) - ord(d.start_date) + 1;
    const qty = d.doses_per_day && days ? `${g(d.doses_per_day * days)} doses` : "";
    const parts = [d.dose_value != null ? `${g(d.dose_value)} ${d.dose_unit || ""}`.trim() : "", d.frequency || "", d.route || "", days ? `${g(days)} days` : ""];
    const parenteral = PARENTERAL_FORMS.has((d.form || "").toUpperCase()) || ["IV", "IM", "SC"].includes((d.route || "").toUpperCase());
    const checks = [];
    if (d.dose_value == null) checks.push("Strength not written");
    if ([d.start_date, d.stop_date].some(x => x && !inStay(x))) checks.push("Dated outside this stay; confirm before billing");
    if (parenteral) checks.push("Injection / infusion: check administration consumables are billed");
    rows.push(row("Drug / consumable", `${d.form || ""} ${d.name || "?"}`.trim(), parts.filter(Boolean).join(" · "), d.start_date || "", qty, `drug_chart[${i}]`, checks.join("; ")));
  });

  // ---- mentioned in the course but not in a structured section
  const modalities = new Set(c.imaging.map(s => s.modality));
  for (const [label, rx, coveredBy] of MENTIONS) {
    if (coveredBy === "procedure" && ((k.procedures || []).some(p => rx.test(p || "")) || (label === "LSCS" && dl && dl.event === "LSCS"))) continue;
    if (coveredBy === "icu" && k.icu_transfers.length) continue;
    if (![null, "procedure", "icu"].includes(coveredBy) && modalities.has(coveredBy)) continue;
    for (const s of sentences(k.course_in_hospital)) {
      const m = rx.exec(s);
      if (!m || HISTORY.test(s) || NEGATED.test(s.slice(0, m.index))) continue;
      rows.push(row("Mentioned in notes", label, snippet(s), "", "", "course.course_in_hospital", "Mentioned in the course; confirm it is on the bill"));
      break;
    }
  }
  return rows;
}

const cell = v => /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
export const rowsToCsv = rows => "\ufeff" + [HEADERS, ...rows.map(r => FIELDS.map(f => r[f]))].map(r => r.map(cell).join(",")).join("\r\n") + "\r\n";
export const chargesCsv = c => rowsToCsv(chargeList(c));

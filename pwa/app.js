// Discharge Desk – pilot PWA. Vanilla JS, no build step.
// Screens: Board (pending discharges) → 1 Capture → 2 Review tables → 3 SR red flags → 4 Sign-off → 5 Claim & billing.
import { localApi, localDocx, seedDemo } from "./js/local.js";
import { rowsToCsv } from "./js/charges.js";
import { aiConfig, saveAiConfig, aiReady, aiHealth } from "./js/ai.js";
import { attachMacros, placeholdersLeft } from "./js/macros.js";
import { isAbnormal } from "./js/engine.js";

const $ = (s, el = document) => el.querySelector(s);
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const app = $("#app");

// ---- pilot identity (replace with OTP login) ----
const me = JSON.parse(localStorage.getItem("dd-me") || '{"user":"jr1","role":"JR"}');
function renderWho() { $("#who").textContent = `${me.user}, ${me.role}`; }
$("#who").onclick = () => {
  const roles = ["JR", "SR", "CONSULTANT"];
  me.role = roles[(roles.indexOf(me.role) + 1) % roles.length];
  me.user = { JR: "jr1", SR: "sr1", CONSULTANT: "cons1" }[me.role];
  localStorage.setItem("dd-me", JSON.stringify(me)); renderWho(); route();
};
renderWho();

// ---- night shift (default) / day ward colours ----
function renderTheme() {
  const t = document.documentElement.dataset.theme;
  $("#theme").textContent = t === "night" ? "Day colours" : "Night colours";
}
$("#theme").onclick = () => {
  const t = document.documentElement.dataset.theme === "night" ? "day" : "night";
  document.documentElement.dataset.theme = t; localStorage.setItem("dd-theme", t); renderTheme();
};
renderTheme();

function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); setTimeout(() => t.classList.remove("show"), 2600); }

// Mode: talk to the hospital server if one is serving this page, else run fully in the browser (GitHub Pages demo).
let LOCAL = null;
async function detectMode() {
  if (LOCAL !== null) return LOCAL;
  if (location.hostname.endsWith("github.io") || location.protocol === "file:" || new URLSearchParams(location.search).has("demo")) { LOCAL = true; seedDemo(); return LOCAL; }
  try { const r = await fetch("./api/rules"); LOCAL = !(r.ok && (r.headers.get("content-type") || "").includes("json")); }
  catch { LOCAL = true; }
  if (LOCAL) seedDemo();
  return LOCAL;
}

async function api(path, opts = {}) {
  if (await detectMode()) {
    try { return await localApi(opts.method || "GET", path, opts.body, me); }
    catch (e) { throw new Error(e.message); }
  }
  const headers = { "X-User": me.user, "X-Role": me.role, ...(opts.body && !(opts.body instanceof FormData) ? { "Content-Type": "application/json" } : {}) };
  const res = await fetch("./api" + path, { ...opts, headers, body: opts.body && !(opts.body instanceof FormData) ? JSON.stringify(opts.body) : opts.body });
  if (!res.ok) { let d = res.statusText; try { d = (await res.json()).detail; } catch {} throw new Error(d); }
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") ? res.json() : res;
}

async function download(id, kind) {
  try {
    let blob, filename;
    if (await detectMode()) ({ blob, filename } = await localDocx(id, kind, me));
    else {
      const res = await fetch(`./api/cases/${encodeURIComponent(id)}/docx?kind=${kind}`, { headers: { "X-User": me.user, "X-Role": me.role } });
      if (!res.ok) { let d = res.statusText; try { d = (await res.json()).detail; } catch {} throw new Error(d); }
      blob = await res.blob(); filename = `${id}-${kind}.docx`;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    return true;
  } catch (e) { toast(e.message); return false; }
}

const mins = iso => iso ? Math.round((Date.now() - new Date(iso)) / 60000) : null;
const fmtMin = m => m == null ? "–" : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
const STATUS = { DRAFT: "Capturing", JR_SUBMITTED: "Waiting for SR", SR_REVIEWED: "Ready to print & sign", CONSULTANT_SIGNED: "Signed – upload & discharge" };
const TARGET_MIN = 120; // pilot target: decision → summary ready. ASSUMPTION, set with the ward.

function tabs(id) {
  const t = $("#tabs");
  if (!id) { t.innerHTML = `<a href="#/" class="home on">Pending discharges</a>`; return; }
  const cur = location.hash.split("/")[1];
  t.innerHTML = [["capture", "Capture"], ["review", "Check"], ["sr", "SR review"], ["signoff", "Sign-off"], ["billing", "Billing"]]
    .map(([k, l], i) => `<a href="#/${k}/${id}" class="${cur === k ? "on" : ""}" ${cur === k ? 'aria-current="step"' : ""}><span class="n">${i + 1}</span>${l}</a>`).join("");
}

// ======================================================= BOARD
let boardFilter = "all", boardQuery = "";
const FILTERS = [["all", "All"], ["DRAFT", "Capturing"], ["JR_SUBMITTED", "With SR"], ["SR_REVIEWED", "Print and sign"], ["CONSULTANT_SIGNED", "Signed"]];
const matches = (r, q) => !q || [r.name, r.uhid, r.ip_number, r.bed].some(v => String(v || "").toLowerCase().includes(q.toLowerCase()));
async function board() {
  tabs(null);
  const all = await api("/board");
  app.classList.add("mid");
  const rows = all.filter(r => (boardFilter === "all" || r.status === boardFilter) && matches(r, boardQuery));
  const demo = await detectMode();
  const late = all.filter(r => mins(r.decision_at) > TARGET_MIN && r.status !== "CONSULTANT_SIGNED").length;
  const STAGE = { DRAFT: 0, JR_SUBMITTED: 1, SR_REVIEWED: 2, CONSULTANT_SIGNED: 4 };
  const STEP_NAMES = ["Capture", "SR review", "Print and sign", "Signed", "Bed free"];
  app.innerHTML = `${demo ? `<div class="card demo"><span>Demo: made-up patients, stored only on this device. Don't enter real patient data.</span><button id="reset">Reset demo</button></div>` : ""}
    <div class="board-head">
      <h1>Pending discharges</h1>
      <p>${all.length ? `${all.length} patient${all.length === 1 ? "" : "s"} waiting to go home${late ? `, <span class="late-count">${late} over ${TARGET_MIN / 60} hours</span>` : ""}.` : "No one is waiting for a discharge summary."}</p>
    </div>
    ${all.length > 3 ? `<input class="search" id="q" type="search" placeholder="Search name, UHID, IP no or bed" value="${esc(boardQuery)}" aria-label="Search patients">
    <div class="filters" role="group" aria-label="Filter by step">${FILTERS.map(([k, l]) => `<button data-f="${k}" class="${boardFilter === k ? "sel" : ""}" aria-pressed="${boardFilter === k}">${l}${k === "all" ? "" : ` <span class="num">${all.filter(r => r.status === k).length}</span>`}</button>`).join("")}</div>` : ""}
    <div class="bedgrid">${rows.map(r => {
      const m = mins(r.decision_at);
      const isLate = m > TARGET_MIN && r.status !== "CONSULTANT_SIGNED";
      const next = { DRAFT: "capture", JR_SUBMITTED: "sr", SR_REVIEWED: "signoff", CONSULTANT_SIGNED: "signoff" }[r.status];
      const stage = STAGE[r.status] ?? 0;
      return `<a class="bedcard ${isLate ? "is-late" : ""}" href="#/${next}/${esc(r.case_id)}">
        <div class="plate" aria-label="Bed ${esc(r.bed || "not set")}"><small>Bed</small><b>${esc(r.bed || "–")}</b></div>
        <div><div class="who-line">${esc(r.name || "Unnamed patient")}</div>
          <div class="dept">${esc([r.department, r.payer, r.doc_type === "DEATH" ? "Death summary" : ""].filter(Boolean).join(", "))}</div></div>
        <div class="timer ${isLate ? "late" : ""}">${fmtMin(m)}<small>since decision</small></div>
        <div class="track" aria-hidden="true">${STEP_NAMES.map((_, i) => `<span class="${i < stage ? "done" : i === stage ? "now" : ""}"></span>`).join("")}</div>
        <div class="track-label">Now: <b>${STATUS[r.status]}</b></div>
        ${r.open_blocks || r.open_warns ? `<div class="flags">${r.open_blocks ? `<span class="chip block">${r.open_blocks} blocking</span>` : ""}${r.open_warns ? `<span class="chip warn">${r.open_warns} to acknowledge</span>` : ""}</div>` : ""}
      </a>`;
    }).join("") || (all.length ? `<div class="empty">No patients match. <button class="quiet" id="clearf">Show all</button></div>` : "")}</div>
    <button class="full" id="new">Start a new discharge</button>
    <a class="btnlink" href="#/ai">AI drafting is ${aiReady() ? "on" : "off"}<b>${aiReady() ? "Settings" : "Set up"}</b></a>`;
  document.querySelectorAll("[data-f]").forEach(b => b.onclick = () => { boardFilter = b.dataset.f; board(); });
  if ($("#clearf")) $("#clearf").onclick = () => { boardFilter = "all"; boardQuery = ""; board(); };
  if ($("#q")) $("#q").oninput = e => { boardQuery = e.target.value; const pos = e.target.selectionStart; board().then(() => { const q = $("#q"); q.focus(); q.setSelectionRange(pos, pos); }); };
  if ($("#reset")) $("#reset").onclick = () => { seedDemo(true); board(); toast("Demo reset"); };
  $("#new").onclick = async () => {
    const c = await api("/cases", { method: "POST", body: {} });
    await api(`/cases/${c.case_id}/decision`, { method: "POST" });
    location.hash = `#/capture/${c.case_id}`;
  };
}

// ======================================================= 1 CAPTURE
let recorder = null, chunks = [], savedTick = null;
async function capture(id) {
  tabs(id);
  const c = await api(`/cases/${id}`);
  const co = c.course;
  const queue = await api("/board");
  app.classList.add("wide");
  app.innerHTML = `<div class="ws">
    <aside class="queue" aria-label="Patient queue">${queueHtml(queue, id)}</aside>
    <section class="editor">
    <div class="ed-head"><h1>${esc(c.patient.name || "New patient")}</h1><span class="saved" id="saved" aria-live="polite"></span></div>
    <div class="sub">Say or type what happened. Nothing goes into the summary that you didn't say or write.
      ${aiReady() ? "" : `<br><a href="#/ai">Turn on AI drafting</a> to fill sections from your voice, or type them below.`}</div>
    ${aiReady() && aiConfig()?.tier !== "paid" ? `<div class="card demo"><span>Free AI key: Google may read and keep what you send. Use made-up or fully de-identified patients only.</span></div>` : ""}
    <div class="dictate">
      <button class="rec" id="rec">Dictate history, exam and course</button>
      <label for="tr">Transcript or rough notes</label><textarea id="tr" placeholder="Your words appear here. You can also type or paste notes."></textarea>
      <div class="ai-row">
        <button class="ghost" id="structure">Fill sections</button>
        <button class="ghost" id="tidy">Tidy my notes</button>
      </div>
      <div class="fineprint">AI only drafts. It fills empty sections only, leaves out anything your words don't back up, and you confirm every section before SR review.</div>
    </div>
    <details class="card ref-inline"><summary>Labs and medicines<span class="hint">${refCount(c)}</span></summary>${refHtml(c)}</details>
    <h2>Photos and reports</h2>
    <div class="capture">
      <label class="tile"><span class="i" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg></span>Lab screen or printout<small>AI reads the values</small><input type="file" accept="image/*" capture="environment" id="labimg"></label>
      <label class="tile"><span class="i" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg></span>Nursing drug chart<small>AI reads the rows</small><input type="file" accept="image/*" capture="environment" id="drugimg"></label>
      <label class="tile"><span class="i" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 16h6"/></svg></span>Lab report PDF<small>Exact values, no AI</small><input type="file" accept="application/pdf" id="labpdf"></label>
      <label class="tile"><span class="i" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 7l3 3"/></svg></span>Type drug lines<small>One per line</small><input type="button" id="drugtype"></label>
    </div>
    <div id="drugbox" hidden><label for="druglines">One drug per line, for example: Inj Augmentin 1.2 gm IV BD x 3 days</label>
      <select id="phase"><option value="INPATIENT">Treatment given</option><option value="DISCHARGE">Advice on discharge</option></select>
      <textarea id="druglines"></textarea><button class="full" id="drugsave">Add drugs</button></div>
    <details class="card" ${c.patient.name ? "" : "open"}><summary>Patient and admission<span class="hint">${esc([c.patient.uhid && "UHID " + c.patient.uhid, c.admission.department].filter(Boolean).join(", "))}</span></summary>
    <div class="stack">
      ${field("patient.name", "Name", c.patient.name)}${field("patient.age_years", "Age (years)", c.patient.age_years, "number")}
      ${select("patient.sex", "Sex", c.patient.sex, ["", "M", "F", "OTHER"])}
      ${field("patient.uhid", "UHID", c.patient.uhid)}${field("patient.ip_number", "IP no", c.patient.ip_number)}
      ${field("patient.spouse_name", "Husband's name (OBG)", c.patient.spouse_name)}${field("patient.blood_group", "Blood group", c.patient.blood_group)}
      ${field("patient.ward", "Ward", c.patient.ward)}${field("patient.bed", "Bed", c.patient.bed)}
      ${select("admission.document_type", "Document", c.admission.document_type, ["DISCHARGE", "DEATH", "LAMA", "REFERRAL"])}
      ${select("admission.outcome", "Outcome", c.admission.outcome, ["", "DISCHARGED", "EXPIRED", "LAMA", "REFERRED"])}
      ${field("admission.department", "Department", c.admission.department || "Department of OBG")}${field("admission.unit", "Unit", c.admission.unit)}
      ${field("admission.unit_chief", "Unit chief", c.admission.unit_chief)}
      ${field("admission.consultant", "Consultant", c.admission.consultant)}
      ${select("admission.payer", "Payer", c.admission.payer, ["", "PMJAY", "TPA", "CGHS_ECHS", "CASH", "OTHER"])}
      ${field("admission.pmjay_beneficiary_id", "PM-JAY ID", c.admission.pmjay_beneficiary_id)}
      ${field("admission.pmjay_package_code", "PM-JAY package", c.admission.pmjay_package_code)}
      ${field("admission.date_of_admission", "Admitted", (c.admission.date_of_admission || "").slice(0, 16), "datetime-local")}
      ${field("admission.date_of_discharge", "Discharge / death", (c.admission.date_of_discharge || "").slice(0, 16), "datetime-local")}
    </div></details>
    <details class="card" open><summary>Summary sections</summary>
    <div class="fineprint">Type <kbd>/</kbd> in any box for a ready template, for example <kbd>/lscs</kbd> or <kbd>/vitals</kbd>. <kbd>Tab</kbd> jumps to the next [blank] to fill. A case can't go to checks with blanks left.</div>
    <div class="stack">
      ${area("course.chief_complaints", "Presenting complaints", co.chief_complaints)}
      ${area("course.history", "History", co.history)}
      ${area("course.menstrual_history", "Menstrual history", co.menstrual_history)}
      ${field("course.obstetric_history", "Obstetric score (e.g. G2P1L1A0)", co.obstetric_history?.raw)}
      ${area("course.past_history", "Past history", co.past_history)}
      ${area("course.examination", "General & systemic examination", co.examination)}
      ${area("course.per_speculum_vaginal", "Per speculum / per vagina", co.per_speculum_vaginal)}
      ${field("course.per_rectal", "Per rectum", co.per_rectal)}
      ${area("course.final_diagnosis", "Final diagnosis", co.final_diagnosis)}
      ${area("course.course_in_hospital", "Course in hospital", co.course_in_hospital)}
      ${area("course.inpatient_severity_criteria", "Why inpatient care was needed (one per line)", (co.inpatient_severity_criteria || []).join("\n"))}
      ${area("course.advice_on_discharge", "Advice on discharge", co.advice_on_discharge)}
      ${field("course.follow_up", "Follow up", co.follow_up)}${field("course.condition_at_discharge", "Condition at discharge", co.condition_at_discharge)}
      ${field("signatures.department", "Department in signature block", c.signatures.department)}
    </div></details>
    <div class="actions"><button class="full" id="next">Save and check tables</button>
    <button class="ghost full" id="save">Save draft</button></div>
    </section>
    <aside class="ref-side" aria-label="Labs and medicines"><h2>Labs and medicines</h2>${refHtml(c)}</aside>
    </div>
    <button class="mic" id="mic" aria-label="Dictate">Dictate</button>`;

  // autosave: "Draft saved 4s ago"
  let savedAt = null, timer = null;
  const showSaved = () => { const el = $("#saved"); if (!el) return;
    if (!savedAt) return; const sec = Math.round((Date.now() - savedAt) / 1000);
    el.textContent = sec < 5 ? "Draft saved just now" : sec < 60 ? `Draft saved ${sec}s ago` : `Draft saved ${Math.round(sec / 60)}m ago`; };
  clearInterval(savedTick); savedTick = setInterval(showSaved, 5000);
  const autosave = () => { clearTimeout(timer); $("#saved").textContent = "Saving…";
    timer = setTimeout(() => saveForm(id).then(() => { savedAt = Date.now(); showSaved(); }).catch(e => toast(e.message)), 1200); };
  document.querySelectorAll("[data-k]").forEach(el => el.addEventListener("input", autosave));
  attachMacros(app);
  $("#mic").onclick = () => { $("#rec").click(); };
  document.querySelectorAll("[data-ins]").forEach(b => b.onclick = () => {
    const kind = b.dataset.ins, r = insertText(c, kind);
    if (!r.text) return toast(r.skipped ? `Nothing checked yet. ${r.skipped} value(s) still need checking on the next screen.` : "Nothing to insert");
    const el = $(`[data-k="${kind === "labs" ? "course.course_in_hospital" : "course.advice_on_discharge"}"]`);
    el.value = (el.value.trim() ? el.value.trim() + "\n" : "") + r.text; el.dispatchEvent(new Event("input")); el.focus();
    toast(`Inserted into ${kind === "labs" ? "Course in hospital" : "Advice on discharge"}${r.skipped ? `. ${r.skipped} unchecked value(s) left out` : ""}`);
  });

  $("#rec").onclick = toggleRec(id);
  const fill = mode => async () => {
    const text = $("#tr").value.trim(); if (!text) return toast("Transcript / notes box is empty");
    await saveForm(id);
    toast("Drafting…");
    try {
      const r = await api(`/cases/${id}/voice/transcript`, { method: "POST", body: { text, mode } });
      const parts = [];
      if (r.filled) parts.push(`${r.filled.length} section(s) drafted – read and correct them`);
      if (r.skipped?.length) parts.push(`${r.skipped.length} kept as you typed`);
      if (r.dropped?.length) parts.push(`${r.dropped.length} left out (not backed by your words)`);
      toast(parts.join(". ") || "Sections filled from what you said");
      capture(id);
    } catch (e) { toast(e.message); }
  };
  $("#structure").onclick = fill("dictation");
  $("#tidy").onclick = fill("notes");
  upload("#labimg", `/cases/${id}/labs/photo`, "Lab values read – confirm them on the next screen");
  upload("#drugimg", `/cases/${id}/drugs/photo`, "Drug chart read – confirm rows on the next screen", () => $("#phase").value);
  upload("#labpdf", `/cases/${id}/labs/pdf`, "Lab PDF imported exactly");
  $("#drugtype").onclick = () => { $("#drugbox").hidden = !$("#drugbox").hidden; };
  $("#drugsave").onclick = async () => {
    await api(`/cases/${id}/drugs/text`, { method: "POST", body: { lines: $("#druglines").value, phase: $("#phase").value } });
    toast("Drugs added"); $("#druglines").value = "";
  };
  $("#save").onclick = () => saveForm(id).then(() => toast("Saved"));
  $("#next").onclick = async () => {
    const left = [...document.querySelectorAll("[data-k]")].filter(el => placeholdersLeft(el.value));
    if (left.length) { const n = left.reduce((s, el) => s + placeholdersLeft(el.value), 0);
      left[0].focus(); left[0].scrollIntoView({ block: "center" });
      return toast(`${n} [blank${n === 1 ? "" : "s"}] still to fill. Type the real value or delete the phrase.`); }
    await saveForm(id); location.hash = `#/review/${id}`; };
}

// ---- desktop side panes ----
const NEXT = { DRAFT: "capture", JR_SUBMITTED: "sr", SR_REVIEWED: "signoff", CONSULTANT_SIGNED: "signoff" };
function queueHtml(rows, cur) {
  return `<h2>Pending discharges</h2>
    ${rows.map(r => { const m = mins(r.decision_at), late = m > TARGET_MIN && r.status !== "CONSULTANT_SIGNED";
      return `<a class="q-item ${r.case_id === cur ? "on" : ""}" href="#/${NEXT[r.status]}/${esc(r.case_id)}" ${r.case_id === cur ? 'aria-current="page"' : ""}>
        <i class="${late ? "late" : r.status === "CONSULTANT_SIGNED" ? "ok" : ""}"></i><span>${r.bed ? `<span class="num">${esc(r.bed)}</span> ` : ""}${esc(r.name || "Unnamed")}</span>
        <span class="num">${fmtMin(m)}</span><small>${STATUS[r.status]}${r.open_blocks ? `, ${r.open_blocks} blocking` : ""}</small></a>`; }).join("")}
    <a class="btnlink" href="#/">Open the full board</a>`;
}
const unchecked = p => p.needs_confirmation && !p.confirmed_by;
function refCount(c) {
  const n = c.labs.reduce((s, p) => s + p.results.length, 0), d = c.drug_chart.length;
  return n || d ? `${n} lab value${n === 1 ? "" : "s"}, ${d} medicine${d === 1 ? "" : "s"}` : "None yet";
}
function refHtml(c) {
  const labs = c.labs.flatMap(p => p.results.map(r => ({ p, r })));
  const meds = c.drug_chart;
  return `${labs.length ? `<ul class="ref-list">${labs.map(({ p, r }) => {
      const cls = r.value == null || unchecked(r.provenance) ? "unc" : isAbnormal(r) ? "abn" : "";
      return `<li class="${cls}"><span>${esc(r.test)}<small>${esc(p.panel)}${(r.collected_at || p.collected_at) ? `, ${esc((r.collected_at || p.collected_at).slice(0, 10))}` : ""}</small></span>
        <span class="num">${r.value == null ? "unreadable" : esc(r.value)} ${esc(r.unit || "")}<small>${cls === "abn" ? "abnormal" : cls === "unc" ? "check first" : ""}</small></span></li>`; }).join("")}</ul>
      <button class="ghost full small" data-ins="labs">Insert abnormal labs into course</button>` : `<p class="fineprint">No labs yet. Add a lab PDF or photo.</p>`}
    <h2 style="margin-top:18px">Medicines</h2>
    ${meds.length ? `<ul class="ref-list">${meds.map(d => `<li class="${unchecked(d.provenance) ? "unc" : ""}"><span>${esc([d.form, d.name].filter(Boolean).join(" "))}<small>${d.phase === "INPATIENT" ? "Given in ward" : "On discharge"}</small></span>
        <span class="num">${esc([d.dose_value != null ? d.dose_value + (d.dose_unit || "") : "", d.frequency, d.duration_days ? d.duration_days + "d" : ""].filter(Boolean).join(" "))}</span></li>`).join("")}</ul>
      <button class="ghost full small" data-ins="meds">Insert discharge medicines into advice</button>` : `<p class="fineprint">No medicines yet. Photograph the drug chart or type the lines.</p>`}`;
}
function insertText(c, kind) {
  let skipped = 0;
  if (kind === "labs") {
    const out = c.labs.flatMap(p => p.results).filter(r => {
      if (r.value == null) return false;
      if (unchecked(r.provenance)) { if (isAbnormal(r)) skipped++; return false; }
      return isAbnormal(r); }).map(r => `${r.test} ${r.value}${r.unit ? " " + r.unit : ""}`);
    return { text: out.length ? `Significant investigations: ${out.join(", ")}.` : "", skipped };
  }
  const out = c.drug_chart.filter(d => d.phase === "DISCHARGE").filter(d => unchecked(d.provenance) ? (skipped++, false) : true)
    .map(d => [d.form, d.name, d.dose_value != null ? `${d.dose_value} ${d.dose_unit || ""}`.trim() : "", d.frequency, d.duration_days ? `x ${d.duration_days} days` : ""].filter(Boolean).join(" "));
  return { text: out.length ? out.map((l, i) => `${i + 1}. ${l}`).join("\n") : "", skipped };
}

const field = (k, l, v, type = "text") => `<div><label>${l}</label><input data-k="${k}" type="${type}" value="${esc(v ?? "")}"></div>`;
const area = (k, l, v) => `<div><label>${l}</label><textarea data-k="${k}">${esc(v ?? "")}</textarea></div>`;
const select = (k, l, v, opts) => `<div><label>${l}</label><select data-k="${k}">${opts.map(o => `<option ${o === (v ?? "") ? "selected" : ""} value="${o}">${o || "–"}</option>`).join("")}</select></div>`;

async function saveForm(id) {
  const c = await api(`/cases/${id}`);
  document.querySelectorAll("[data-k]").forEach(el => {
    const [a, b] = el.dataset.k.split(".");
    let v = el.value.trim();
    if (b === "obstetric_history") v = v ? { ...(c.course.obstetric_history || {}), raw: v } : null;
    else if (b === "inpatient_severity_criteria") v = v ? v.split("\n").map(s => s.trim()).filter(Boolean) : [];
    else if (v === "") v = null;
    else if (el.type === "number") v = Number(v);
    c[a][b] = v;
  });
  return api(`/cases/${id}`, { method: "PUT", body: c });
}

function upload(sel, path, ok, phase) {
  $(sel).onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    const fd = new FormData(); fd.append("file", f); if (phase) fd.append("phase", phase());
    toast("Reading…");
    try {
      const r = await api(path, { method: "POST", body: fd });
      const blanks = r.unparsed_lines?.length || r.blank || 0;
      toast(blanks ? `${ok}. ${blanks} unclear – type ${blanks === 1 ? "it" : "them"} from the source.` : ok);
    }
    catch (err) { toast(err.message); }
    e.target.value = "";
  };
}

function toggleRec(id) {
  return async () => {
    const btn = $("#rec");
    if (recorder) { recorder.stop(); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recorder = new MediaRecorder(stream); chunks = [];
      recorder.ondataavailable = e => chunks.push(e.data);
      recorder.onstop = async () => {
        stream.getTracks().forEach(t => t.stop()); recorder = null;
        btn.classList.remove("on"); btn.textContent = "Dictate more"; $("#mic")?.classList.remove("on"); if ($("#mic")) $("#mic").textContent = "Dictate";
        const fd = new FormData(); fd.append("file", new Blob(chunks, { type: "audio/webm" }), "note.webm");
        toast("Transcribing…");
        try {
          const r = await api(`/cases/${id}/voice/audio`, { method: "POST", body: fd });
          if (r.transcript) { const tr = $("#tr"); tr.value = (tr.value ? tr.value + "\n" : "") + r.transcript; tr.scrollIntoView({ block: "center" }); }
          toast(r.detail || "Transcript ready");
        } catch (e) { toast(e.message); }
      };
      recorder.start(); btn.classList.add("on"); btn.textContent = "Stop recording"; $("#mic")?.classList.add("on"); if ($("#mic")) $("#mic").textContent = "Stop";
    } catch { toast("Microphone not available – type the transcript instead"); }
  };
}

// ======================================================= 2 REVIEW TABLES
async function review(id) {
  tabs(id);
  const c = await api(`/cases/${id}`);
  const pend = [];
  const labRows = c.labs.flatMap((p, pi) => p.results.map((r, ri) => {
    const path = `labs[${pi}].results[${ri}]`;
    const missing = r.value == null, pending = r.provenance.needs_confirmation && !r.provenance.confirmed_by;
    if (pending && !missing) pend.push(path);
    return `<tr class="${missing ? "missing" : pending ? "pending" : ""}">
      <td>${esc(p.panel)}<br><b>${esc(r.test)}</b></td>
      <td><input data-lab="${pi},${ri}" inputmode="decimal" value="${esc(r.value ?? "")}" placeholder="unreadable – type"></td>
      <td>${esc(r.unit || "")}<div class="raw">${esc(r.provenance.raw_text || "")}</div></td>
      <td>${esc((r.collected_at || "").slice(0, 10))}</td></tr>`;
  })).join("");
  const drugRows = c.drug_chart.map((d, i) => {
    const path = `drug_chart[${i}]`;
    const missing = d.dose_value == null && (d.frequency || "").toUpperCase() !== "SOS";
    const pending = d.provenance.needs_confirmation && !d.provenance.confirmed_by;
    if (pending && !missing) pend.push(path);
    return `<tr class="${missing ? "missing" : pending ? "pending" : ""}">
      <td>${d.phase === "INPATIENT" ? "Rx" : "Advice"}<br><b>${esc(d.form || "")} ${esc(d.name || "?")}</b><div class="raw">${esc(d.provenance.raw_text || "")}</div></td>
      <td><input data-drug="${i},dose_value" inputmode="decimal" value="${esc(d.dose_value ?? "")}" placeholder="dose"></td>
      <td><select data-drug="${i},dose_unit">${["", "mg", "g", "mcg", "IU", "ml", "units", "mEq"].map(u => `<option ${u === (d.dose_unit || "") ? "selected" : ""}>${u}</option>`).join("")}</select></td>
      <td><input data-drug="${i},frequency" value="${esc(d.frequency || "")}" placeholder="1-0-1"><input data-drug="${i},duration_days" inputmode="decimal" value="${esc(d.duration_days ?? "")}" placeholder="days"></td></tr>`;
  }).join("");
  const coursePending = c.course.provenance.needs_confirmation && !c.course.provenance.confirmed_by;
  if (coursePending) pend.push("course");
  app.innerHTML = `<h1>Check labs and drugs</h1>
    <div class="sub">Compare each highlighted row with the photo or report. Nothing is guessed: unreadable values stay blank for you to type.</div>
    <div class="legend"><span><i style="background:var(--hl)"></i>Read by AI, needs your check</span><span><i style="background:var(--block-soft)"></i>Unreadable, type it</span></div>
    <h2>Labs</h2><div class="card"><table><tr><th>Test</th><th>Value</th><th>Unit / as read</th><th>Date</th></tr>${labRows || `<tr><td colspan=4 class="empty">No labs yet</td></tr>`}</table></div>
    <h2>Drug chart</h2><div class="card"><table><tr><th>Drug</th><th>Dose</th><th>Unit</th><th>Freq / days</th></tr>${drugRows || `<tr><td colspan=4 class="empty">No drugs yet</td></tr>`}</table></div>
    ${coursePending ? `<div class="card">Sections were filled from your dictation. Read them on the Capture screen, then confirm.</div>` : ""}
    <div class="actions">
    <button class="ghost full" id="conf" ${pend.length ? "" : "disabled"}>${pend.length ? `I checked ${pend.length} item${pend.length === 1 ? "" : "s"} against the source` : "Nothing left to confirm"}</button>
    <button class="full" id="submit">Run safety and claim checks, send to SR</button>
    <button class="quiet full" id="savet">Save edits</button></div>`;

  $("#savet").onclick = () => saveTables(id).then(() => { toast("Saved"); review(id); });
  $("#conf").onclick = async () => {
    await saveTables(id);
    const r = await api(`/cases/${id}/confirm`, { method: "POST", body: { paths: pend } });
    toast(`${r.confirmed.length} confirmed${r.refused.length ? `, ${r.refused.length} still blank` : ""}`); review(id);
  };
  $("#submit").onclick = async () => {
    await saveTables(id);
    const r = await api(`/cases/${id}/submit`, { method: "POST" });
    const b = r.flags.filter(f => f.severity === "BLOCK").length;
    toast(b ? `${b} blocking issue(s) sent to SR` : "Sent to SR – no blocking issues");
    location.hash = `#/sr/${id}`;
  };
}

async function saveTables(id) {
  const c = await api(`/cases/${id}`);
  document.querySelectorAll("[data-lab]").forEach(el => {
    const [pi, ri] = el.dataset.lab.split(",").map(Number);
    const r = c.labs[pi].results[ri]; const v = el.value.trim() === "" ? null : Number(el.value);
    if (v !== r.value) { r.value = v; r.provenance.source = "TYPED"; r.provenance.needs_confirmation = false; r.provenance.confirmed_by = me.user; }
  });
  document.querySelectorAll("[data-drug]").forEach(el => {
    const [i, k] = el.dataset.drug.split(","); const d = c.drug_chart[+i];
    let v = el.value.trim(); v = v === "" ? null : (k === "dose_value" || k === "duration_days") ? Number(v) : v;
    if (v !== d[k]) { d[k] = v; d.provenance.confirmed_by = me.user; d.provenance.needs_confirmation = false; }
  });
  return api(`/cases/${id}`, { method: "PUT", body: c });
}

// ======================================================= 3 SR RED FLAGS
async function sr(id) {
  tabs(id);
  const c = await api(`/cases/${id}`);
  const flags = c.flags.filter(f => f.severity !== "INFO");
  const info = c.flags.filter(f => f.severity === "INFO");
  const open = flags.filter(f => !f.resolution);
  app.innerHTML = `<div class="summary-bar"><h1>${esc(c.patient.name || "Patient")}, bed ${esc(c.patient.bed || "–")}</h1>
    <div class="sub">${esc(c.course.final_diagnosis || "")}</div>
    <span class="chip block">${open.filter(f => f.severity === "BLOCK").length} blocking</span>
    <span class="chip warn">${open.filter(f => f.severity === "WARN").length} to acknowledge</span>
    <span class="chip ok">${flags.length - open.length} resolved</span></div>
    ${flags.map(f => flagCard(f)).join("") || `<div class="card">No safety or claim issues found.</div>`}
    ${info.length ? `<details class="card"><summary>${info.length} note(s)</summary>${info.map(f => `<p class="sub">${esc(f.title)}: ${esc(f.message)}</p>`).join("")}</details>` : ""}
    <div class="actions">
    <button class="full" id="done" ${open.length || me.role === "JR" ? "disabled" : ""}>
      ${me.role === "JR" ? "Waiting for the SR to review" : open.length ? `Resolve ${open.length} more to finish` : "Finish SR review, ready to print"}</button>
    <button class="ghost full" data-dl="draft">Preview draft (Word)</button>
    <a class="btn ghost full" href="#/capture/${esc(id)}">Edit the draft</a>
    <a class="btn ghost full" href="#/billing/${esc(id)}">Claim gaps and charge list</a></div>`;
  document.querySelectorAll("[data-resolve]").forEach(form => form.onsubmit = async e => {
    e.preventDefault();
    const fid = form.dataset.resolve, action = form.querySelector(".sel")?.dataset.a, note = form.querySelector("textarea").value.trim();
    if (!action) return toast("Choose what was done");
    if (note.length < 3) return toast("Type a short note – it goes on the consultant's sheet");
    try { await api(`/cases/${id}/flags/${fid}/resolve`, { method: "POST", body: { action, note } }); sr(id); }
    catch (err) { toast(err.message); }
  });
  document.querySelectorAll("[data-dl]").forEach(b => b.onclick = () => download(id, b.dataset.dl));
  document.querySelectorAll(".seg button").forEach(b => b.onclick = () => {
    b.parentElement.querySelectorAll("button").forEach(x => x.classList.remove("sel")); b.classList.add("sel");
  });
  $("#done").onclick = async () => {
    try { await api(`/cases/${id}/sr-complete`, { method: "POST" }); toast("Ready to print for consultant"); location.hash = `#/signoff/${id}`; }
    catch (e) { toast(e.message); sr(id); }
  };
}

function flagCard(f) {
  const r = f.resolution;
  const actions = f.severity === "BLOCK"
    ? [["CORRECTED", "Corrected"], ["RATIONALE_DOCUMENTED", "Rationale documented"], ["OVERRIDDEN", "Override"]]
    : [["ACKNOWLEDGED", "Acknowledge"], ["CORRECTED", "Corrected"], ["RATIONALE_DOCUMENTED", "Rationale"]];
  return `<div class="card flag ${f.severity} ${r ? "resolved" : ""}">
    <div class="row"><h3>${esc(f.title)}</h3><span class="chip ${f.severity === "BLOCK" ? "block" : "warn"}">${f.severity === "BLOCK" ? "Blocking" : "Check"}${f.source === "LLM" ? ", AI" : ""}</span></div>
    <div class="msg">${esc(f.message)}</div>
    ${f.suggested_action ? `<div class="act">${esc(f.suggested_action)}</div>` : ""}
    ${r ? `<div class="sub" style="margin-top:6px">✓ ${esc(r.action.replace("_", " ").toLowerCase())} by ${esc(r.by)}: ${esc(r.note)}</div>`
        : `<form data-resolve="${esc(f.id)}"><div class="seg">${actions.map(([a, l]) => `<button type="button" data-a="${a}">${l}</button>`).join("")}</div>
           <textarea style="min-height:56px;margin-top:6px" placeholder="What you checked or changed (your words)"></textarea>
           <button class="full" style="margin-top:8px">Save resolution</button></form>`}
  </div>`;
}

// ======================================================= 4 SIGN-OFF
async function signoff(id) {
  tabs(id);
  const c = await api(`/cases/${id}`);
  const t = c.timeline, s = c.consultant_signoff;
  const since = iso => iso && t.discharge_decision_at ? fmtMin(Math.round((new Date(iso) - new Date(t.discharge_decision_at)) / 60000)) : "–";
  const ready = c.status === "SR_REVIEWED", signed = c.status === "CONSULTANT_SIGNED";
  app.innerHTML = `<h1>Sign-off and discharge</h1>
    <div class="sub">The consultant signs the printed copy. The JR or SR records it here. Times count from the discharge decision.</div>
    <div class="card"><ul class="times">
      <li class="done"><span>Decision</span><span>${t.discharge_decision_at ? new Date(t.discharge_decision_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "–"}</span></li>
      <li class="${t.sr_reviewed_at ? "done" : ""}"><span>Summary ready</span><span>${since(t.sr_reviewed_at)}</span></li>
      <li class="${t.printed_at ? "done" : ""}"><span>Printed</span><span>${since(t.printed_at)}</span></li>
      <li class="${t.consultant_signed_at ? "done" : ""}"><span>Consultant signed</span><span>${since(t.consultant_signed_at)}</span></li>
      <li class="${t.patient_left_at ? "done" : ""}"><span>Bed free</span><span>${since(t.patient_left_at)}</span></li>
    </ul></div>
    ${!ready && !signed ? `<div class="card">SR review isn't complete yet. <a href="#/sr/${esc(id)}">Open flags</a></div>` : ""}
    <button class="full ${ready || signed ? "" : "ghost"}" id="print">Print for consultant (summary and sign-off sheet)</button>
    ${ready ? `<h2>Record consultant signature</h2><div class="card">
        <label>Consultant</label><input id="cname" value="${esc(c.admission.consultant || "")}">
        <label>Signed at</label><input id="cat" type="datetime-local">
        <label>Changes the consultant wrote on paper (if any)</label><textarea id="ccom" placeholder="If changes were requested, edit the draft first and re-run SR review."></textarea>
        <button class="full" id="rec" style="margin-top:8px">Consultant signed the printed copy</button>
        ${me.role === "CONSULTANT" ? `<button class="ghost full" id="mob" style="margin-top:8px">Approve on phone instead (optional)</button>` : ""}
      </div>` : ""}
    ${signed ? `<div class="card"><span class="chip ok">Signed</span> ${esc(s.consultant_name)}, ${esc(s.method === "PAPER_SIGNATURE" ? "on paper, recorded by " + s.recorded_by : "on phone")}</div>
      <button class="full" data-dl="upload" style="margin-top:8px">Download summary for BackBone upload</button>` : ""}
    ${signed && !t.patient_left_at ? `<button class="ghost full" style="margin-top:8px" id="left">Patient has left, bed is free</button>` : ""}
    <a class="btn ghost full" style="margin-top:8px" href="#/billing/${esc(id)}">Charge list for billing</a>`;
  const sign = method => async () => {
    try {
      await api(`/cases/${id}/signoff`, { method: "POST", body: { method, consultant_name: $("#cname").value.trim(),
        signed_at: $("#cat").value ? new Date($("#cat").value).toISOString() : null, comments: $("#ccom").value.trim() || null } });
      toast("Sign-off recorded"); signoff(id);
    } catch (e) { toast(e.message); }
  };
  if ($("#rec")) $("#rec").onclick = sign("PAPER_SIGNATURE");
  if ($("#mob")) $("#mob").onclick = sign("MOBILE_APPROVE");
  $("#print").onclick = async () => { if (await download(id, "pack")) setTimeout(() => signoff(id), 800); };
  document.querySelectorAll("[data-dl]").forEach(b => b.onclick = () => download(id, b.dataset.dl));
  if ($("#left")) $("#left").onclick = async () => { await api(`/cases/${id}/left`, { method: "POST" }); toast("Bed marked free"); location.hash = "#/"; };
}

// ======================================================= 5 CLAIM & BILLING
const INSURED = ["PMJAY", "TPA", "CGHS_ECHS"];
async function billing(id) {
  tabs(id);
  const c = await api(`/cases/${id}`);
  const r = await api(`/cases/${id}/charges`);
  const open = r.claim_gaps.filter(f => !f.resolution), done = r.claim_gaps.length - open.length;
  const audited = c.flags.length > 0;
  const insured = INSURED.includes(c.admission.payer);
  const cats = [...new Set(r.rows.map(x => x.category))];
  const span = [c.admission.date_of_admission, c.admission.date_of_discharge].map(d => (d || "").slice(0, 10)).filter(Boolean).join(" to ");
  app.innerHTML = `<div class="print-only print-head"><b>Charge capture list</b> · ${esc(c.patient.name || "")} · UHID ${esc(c.patient.uhid || c.patient.ip_number || "–")}
      · ${esc(c.admission.payer || "Payer not set")} · ${esc(span)}<br><span class="sub">From the discharge summary record. Match each line against the final bill.</span></div>
    <div class="noprint"><h1>Claim and billing</h1>
    <div class="sub">${esc(c.patient.name || "")} · ${esc(c.admission.payer || "Payer not set")}${span ? " · " + esc(span) : ""}</div>
    <h2>Claim gaps</h2>
    ${!audited ? `<div class="card">The safety and claim check hasn't run on this draft yet. <button class="ghost full" id="runaudit" style="margin-top:8px">Run the check now</button></div>`
      : open.length ? `<div class="sub"><span class="chip ${open.some(f => f.severity === "BLOCK") ? "block" : "warn"}">${open.length} open</span>${done ? ` <span class="chip ok">${done} resolved</span>` : ""}
          ${insured ? "These are what a claim auditor would query." : "Payer isn't PM-JAY, TPA or CGHS, so payer-specific checks are off."} Resolve them on the SR flags screen.</div>
          ${open.map(f => `<div class="card flag ${f.severity}"><div class="row"><h3>${esc(f.title)}</h3><span class="chip ${f.severity === "BLOCK" ? "block" : "warn"}">${esc(f.rule_id)}</span></div>
            <div class="msg">${esc(f.message)}</div>${f.suggested_action ? `<div class="act">→ ${esc(f.suggested_action)}</div>` : ""}</div>`).join("")}
          <a class="btn ghost full" href="#/sr/${esc(id)}">Open SR flags</a>`
      : `<div class="card"><span class="chip ok">No open claim gaps</span>${done ? ` ${done} resolved with a note.` : ""}${insured ? "" : " Payer-specific checks are off for this payer."}</div>`}
    <h2>Charge list</h2>
    <div class="sub">Everything the record shows was done during the stay. Billing matches it against the final bill so nothing is left off. Lines from the course text quote the sentence they came from.</div></div>
    ${cats.map(cat => `<div class="card charges"><h3>${esc(cat)}</h3><table><tr><th>Item</th><th>Date</th><th>Qty</th><th>Check</th></tr>
      ${r.rows.filter(x => x.category === cat).map(x => `<tr class="${x.check ? "pending" : ""}"><td><b>${esc(x.item)}</b>${x.detail ? `<div class="raw">${esc(x.detail)}</div>` : ""}</td>
        <td>${esc(x.date)}</td><td>${esc(x.quantity)}</td><td>${esc(x.check)}</td></tr>`).join("")}</table></div>`).join("")}
    <div class="noprint actions"><button class="full" id="csv">Download charge list (CSV for Excel)</button>
    <button class="ghost full" id="printlist">Print charge list</button></div>`;
  if ($("#runaudit")) $("#runaudit").onclick = async () => { await api(`/cases/${id}/audit`, { method: "POST" }); billing(id); };
  $("#csv").onclick = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([rowsToCsv(r.rows)], { type: "text/csv;charset=utf-8" }));
    a.download = `${id}-charges.csv`; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  };
  $("#printlist").onclick = () => window.print();
}

// ======================================================= AI SETTINGS
async function aiSettings() {
  tabs(null);
  const c = aiConfig() || {};
  app.innerHTML = `<h1>AI drafting</h1>
    <div class="sub">Turns dictation into text, rough notes into tidy sections, and reads lab and drug-chart photos.
      The AI key stays on the hospital's own server; this phone only needs its address and the ward code.</div>
    <div class="card stack">
      <div><label>AI server address</label><input id="aiurl" inputmode="url" placeholder="https://discharge-ai-xxxx.a.run.app" value="${esc(c.url || "")}"></div>
      <div><label>Ward code</label><input id="aicode" type="password" autocomplete="off" value="${esc(c.code || "")}"></div>
      <div><label>Black out the top of photos (%) – hides the patient name strip</label><input id="aimask" type="number" min="0" max="40" value="${esc(c.mask ?? 12)}"></div>
    </div>
    <button class="full" id="aisave">Save & test</button>
    <button class="ghost full" style="margin-top:8px" id="aioff">Turn AI off on this phone</button>
    <div class="card" style="margin-top:12px">What it never does: sign, submit, or fill a value it can't point to in your words or the photo.
      Unclear values come back blank for you to type. Every drafted item must be confirmed before SR review, and all safety checks still run.</div>`;
  $("#aisave").onclick = async () => {
    const url = $("#aiurl").value.trim(), code = $("#aicode").value.trim(), mask = Math.max(0, Math.min(40, Number($("#aimask").value) || 0));
    if (!/^https:\/\//.test(url) || !code) return toast("Enter an https:// address and the ward code");
    try { const h = await aiHealth(url); saveAiConfig({ url, code, mask, tier: h.tier || "free" }); toast(`Connected to ${h.model}${h.tier === "paid" ? "" : ". Free key: fictional patients only"}`); location.hash = "#/"; }
    catch { toast("Can't reach that server – check the address"); }
  };
  $("#aioff").onclick = () => { saveAiConfig(null); toast("AI drafting off"); location.hash = "#/"; };
}

// ======================================================= router
async function route() {
  const [, screen, id] = (location.hash || "#/").split("/");
  app.classList.remove("wide", "mid"); document.querySelectorAll(".slash").forEach(m => m.remove());
  try {
    if (!screen) return await board();
    await ({ capture, review, sr, signoff, billing, ai: aiSettings }[screen] || board)(id);
    window.scrollTo(0, 0);
  } catch (e) { app.innerHTML = `<div class="card">${esc(e.message)}</div>`; }
}
window.addEventListener("hashchange", route);
route();
setInterval(() => { if (!location.hash || location.hash === "#/") board(); }, 60000);

// Discharge Desk – pilot PWA. Vanilla JS, no build step.
// Screens: Board (pending discharges) → 1 Capture → 2 Review tables → 3 SR red flags → 4 Sign-off → 5 Claim & billing.
import { localApi, localDocx, seedDemo } from "./js/local.js";
import { rowsToCsv } from "./js/charges.js";

const $ = (s, el = document) => el.querySelector(s);
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const app = $("#app");

// ---- pilot identity (replace with OTP login) ----
const me = JSON.parse(localStorage.getItem("dd-me") || '{"user":"jr1","role":"JR"}');
function renderWho() { $("#who").textContent = `${me.user} · ${me.role}`; }
$("#who").onclick = () => {
  const roles = ["JR", "SR", "CONSULTANT"];
  me.role = roles[(roles.indexOf(me.role) + 1) % roles.length];
  me.user = { JR: "jr1", SR: "sr1", CONSULTANT: "cons1" }[me.role];
  localStorage.setItem("dd-me", JSON.stringify(me)); renderWho(); route();
};
renderWho();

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
  if (!id) { t.innerHTML = `<a href="#/" class="on">Pending discharges</a>`; return; }
  const cur = location.hash.split("/")[1];
  t.innerHTML = [["capture", "1 Capture"], ["review", "2 Tables"], ["sr", "3 SR flags"], ["signoff", "4 Sign-off"], ["billing", "5 Billing"]]
    .map(([k, l]) => `<a href="#/${k}/${id}" class="${cur === k ? "on" : ""}">${l}</a>`).join("");
}

// ======================================================= BOARD
async function board() {
  tabs(null);
  const rows = await api("/board");
  const demo = await detectMode();
  app.innerHTML = `${demo ? `<div class="card demo">Demo mode: runs only on this phone with made-up patients. Don't enter real patient data. <button class="ghost" id="reset">Reset demo</button></div>` : ""}
    <h1>Pending discharges</h1>
    <div class="sub">Timer runs from the discharge decision. Target: summary ready within ${TARGET_MIN} min.</div>
    ${rows.length ? "" : `<div class="empty">No pending discharges</div>`}
    ${rows.map(r => {
      const m = mins(r.decision_at);
      const next = { DRAFT: "capture", JR_SUBMITTED: "sr", SR_REVIEWED: "signoff", CONSULTANT_SIGNED: "signoff" }[r.status];
      return `<a class="card" href="#/${next}/${esc(r.case_id)}">
        <div class="row"><span class="bed">Bed ${esc(r.bed || "–")} · ${esc(r.name || "Unnamed")}</span>
          <span class="timer ${m > TARGET_MIN && r.status !== "CONSULTANT_SIGNED" ? "late" : ""}">${fmtMin(m)}</span></div>
        <div class="sub" style="margin:2px 0 6px">${esc(r.department || "")} · ${esc(r.payer || "")} ${r.doc_type === "DEATH" ? "· DEATH" : ""}</div>
        <span class="chip ${r.status === "CONSULTANT_SIGNED" ? "ok" : ""}">${STATUS[r.status]}</span>
        ${r.open_blocks ? `<span class="chip block">${r.open_blocks} blocking</span>` : ""}
        ${r.open_warns ? `<span class="chip warn">${r.open_warns} to acknowledge</span>` : ""}
      </a>`;
    }).join("")}
    <button class="ghost full" id="new">+ New discharge</button>`;
  if ($("#reset")) $("#reset").onclick = () => { seedDemo(true); board(); toast("Demo reset"); };
  $("#new").onclick = async () => {
    const c = await api("/cases", { method: "POST", body: {} });
    await api(`/cases/${c.case_id}/decision`, { method: "POST" });
    location.hash = `#/capture/${c.case_id}`;
  };
}

// ======================================================= 1 CAPTURE
let recorder = null, chunks = [];
async function capture(id) {
  tabs(id);
  const c = await api(`/cases/${id}`);
  const co = c.course;
  app.innerHTML = `<h1>Capture</h1>
    <div class="sub">${esc(c.patient.name || "New patient")} · speak in Hindi, Hinglish, Kannada-English or English. Nothing is filled in that you didn't say.</div>
    <button class="rec" id="rec">● Hold to dictate history, exam & course</button>
    <label>Transcript (edit or paste)</label><textarea id="tr" placeholder="Speech-to-text appears here. You can also type."></textarea>
    <button class="ghost full" id="structure">Fill sections from transcript</button>
    <h2>Photos & reports</h2>
    <div class="capture">
      <label class="tile">📷 Lab screen / printout<input type="file" accept="image/*" capture="environment" id="labimg"></label>
      <label class="tile">📷 Nursing drug chart<input type="file" accept="image/*" capture="environment" id="drugimg"></label>
      <label class="tile">📄 Lab PDF (exact)<input type="file" accept="application/pdf" id="labpdf"></label>
      <label class="tile">✍️ Type drug lines<input type="button" id="drugtype"></label>
    </div>
    <div id="drugbox" hidden><label>One drug per line, e.g. Inj Augmentin 1.2 gm IV BD x 3 days</label>
      <select id="phase"><option value="INPATIENT">Treatment given</option><option value="DISCHARGE">Advice on discharge</option></select>
      <textarea id="druglines"></textarea><button class="full" id="drugsave">Add drugs</button></div>
    <h2>Patient</h2>
    <div class="card stack">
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
    </div>
    <h2>Sections</h2>
    <div class="card stack">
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
    </div>
    <button class="full" id="save">Save</button>
    <button class="ghost full" style="margin-top:8px" id="next">Next: check tables →</button>`;

  $("#rec").onclick = toggleRec(id);
  $("#structure").onclick = async () => {
    const text = $("#tr").value.trim(); if (!text) return toast("Transcript is empty");
    try { await api(`/cases/${id}/voice/transcript`, { method: "POST", body: { text } }); toast("Sections filled from what you said"); capture(id); }
    catch (e) { toast(e.message); }
  };
  upload("#labimg", `/cases/${id}/labs/photo`, "Lab values read – confirm them on the next screen");
  upload("#drugimg", `/cases/${id}/drugs/photo`, "Drug chart read – confirm rows on the next screen");
  upload("#labpdf", `/cases/${id}/labs/pdf`, "Lab PDF imported exactly");
  $("#drugtype").onclick = () => { $("#drugbox").hidden = !$("#drugbox").hidden; };
  $("#drugsave").onclick = async () => {
    await api(`/cases/${id}/drugs/text`, { method: "POST", body: { lines: $("#druglines").value, phase: $("#phase").value } });
    toast("Drugs added"); $("#druglines").value = "";
  };
  $("#save").onclick = () => saveForm(id).then(() => toast("Saved"));
  $("#next").onclick = async () => { await saveForm(id); location.hash = `#/review/${id}`; };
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

function upload(sel, path, ok) {
  $(sel).onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    const fd = new FormData(); fd.append("file", f);
    toast("Reading…");
    try { const r = await api(path, { method: "POST", body: fd }); toast(r.unparsed_lines?.length ? `${ok}. ${r.unparsed_lines.length} line(s) need typing.` : ok); }
    catch (err) { toast(err.message); }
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
        btn.classList.remove("on"); btn.textContent = "● Dictate again";
        const fd = new FormData(); fd.append("file", new Blob(chunks, { type: "audio/webm" }), "note.webm");
        const r = await api(`/cases/${id}/voice/audio`, { method: "POST", body: fd });
        toast(r.detail);
      };
      recorder.start(); btn.classList.add("on"); btn.textContent = "■ Stop";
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
  app.innerHTML = `<h1>Check extracted tables</h1>
    <div class="sub"><span class="chip warn">yellow</span> read from a photo – compare with the photo, then confirm.
      <span class="chip block">red</span> unreadable – type the value from the source. Nothing is guessed.</div>
    <h2>Labs</h2><div class="card"><table><tr><th>Test</th><th>Value</th><th>Unit / as read</th><th>Date</th></tr>${labRows || `<tr><td colspan=4 class="empty">No labs yet</td></tr>`}</table></div>
    <h2>Drug chart</h2><div class="card"><table><tr><th>Drug</th><th>Dose</th><th>Unit</th><th>Freq / days</th></tr>${drugRows || `<tr><td colspan=4 class="empty">No drugs yet</td></tr>`}</table></div>
    ${coursePending ? `<div class="card">Sections were filled from your dictation. Read them on the Capture screen, then confirm.</div>` : ""}
    <button class="full" id="savet">Save edits</button>
    <button class="ghost full" style="margin-top:8px" id="conf" ${pend.length ? "" : "disabled"}>I checked against the source – confirm ${pend.length} item(s)</button>
    <button class="full" style="margin-top:8px" id="submit">Run safety & claim check and send to SR →</button>`;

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
  app.innerHTML = `<div class="summary-bar"><h1>${esc(c.patient.name || "")} · Bed ${esc(c.patient.bed || "–")}</h1>
    <div class="sub">${esc(c.course.final_diagnosis || "")}</div>
    <span class="chip block">${open.filter(f => f.severity === "BLOCK").length} blocking</span>
    <span class="chip warn">${open.filter(f => f.severity === "WARN").length} to acknowledge</span>
    <span class="chip ok">${flags.length - open.length} resolved</span></div>
    ${flags.map(f => flagCard(f)).join("") || `<div class="card">No safety or claim issues found.</div>`}
    ${info.length ? `<details class="card"><summary>${info.length} note(s)</summary>${info.map(f => `<p class="sub">${esc(f.title)}: ${esc(f.message)}</p>`).join("")}</details>` : ""}
    <a class="btn ghost full" href="#/capture/${esc(id)}">Edit the draft</a>
    <a class="btn ghost full" style="margin-top:8px" href="#/billing/${esc(id)}">Claim gaps & charge list</a>
    <button class="ghost full" style="margin-top:8px" data-dl="draft">Preview draft .docx</button>
    <button class="full" style="margin-top:8px" id="done" ${open.length || me.role === "JR" ? "disabled" : ""}>
      ${me.role === "JR" ? "SR completes review" : open.length ? `Resolve ${open.length} more to finish` : "Complete SR review – ready to print"}</button>`;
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
    <div class="row"><h3>${esc(f.title)}</h3><span class="chip ${f.severity === "BLOCK" ? "block" : "warn"}">${esc(f.rule_id)}${f.source === "LLM" ? " · AI" : ""}</span></div>
    <div class="msg">${esc(f.message)}</div>
    ${f.suggested_action ? `<div class="act">→ ${esc(f.suggested_action)}</div>` : ""}
    ${r ? `<div class="sub" style="margin-top:6px">✓ ${esc(r.action.replace("_", " ").toLowerCase())} by ${esc(r.by)}: ${esc(r.note)}</div>`
        : `<form data-resolve="${esc(f.id)}"><div class="seg">${actions.map(([a, l]) => `<button type="button" data-a="${a}">${l}</button>`).join("")}</div>
           <textarea style="min-height:56px;margin-top:6px" placeholder="What you checked or changed (your words)"></textarea>
           <button class="full" style="margin-top:6px">Save</button></form>`}
  </div>`;
}

// ======================================================= 4 SIGN-OFF
async function signoff(id) {
  tabs(id);
  const c = await api(`/cases/${id}`);
  const t = c.timeline, s = c.consultant_signoff;
  const since = iso => iso && t.discharge_decision_at ? fmtMin(Math.round((new Date(iso) - new Date(t.discharge_decision_at)) / 60000)) : "–";
  const ready = c.status === "SR_REVIEWED", signed = c.status === "CONSULTANT_SIGNED";
  app.innerHTML = `<h1>Sign-off & discharge</h1>
    <div class="sub">The consultant signs the printed copy. JR or SR records it here.</div>
    <div class="card kv">
      <b>Decision</b><span>${t.discharge_decision_at ? new Date(t.discharge_decision_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "–"}</span>
      <b>Summary ready</b><span>${since(t.sr_reviewed_at)}</span>
      <b>Printed</b><span>${since(t.printed_at)}</span>
      <b>Consultant signed</b><span>${since(t.consultant_signed_at)}</span>
      <b>Bed vacated</b><span>${since(t.patient_left_at)}</span>
    </div>
    ${!ready && !signed ? `<div class="card">SR review isn't complete yet. <a href="#/sr/${esc(id)}">Open flags</a></div>` : ""}
    <button class="full ${ready || signed ? "" : "ghost"}" id="print">🖨 Print pack for consultant (summary + sign-off sheet)</button>
    ${ready ? `<h2>Record consultant signature</h2><div class="card">
        <label>Consultant</label><input id="cname" value="${esc(c.admission.consultant || "")}">
        <label>Signed at</label><input id="cat" type="datetime-local">
        <label>Changes the consultant wrote on paper (if any)</label><textarea id="ccom" placeholder="If changes were requested, edit the draft first and re-run SR review."></textarea>
        <button class="full" id="rec" style="margin-top:8px">Consultant signed the printed copy</button>
        ${me.role === "CONSULTANT" ? `<button class="ghost full" id="mob" style="margin-top:8px">Approve on phone instead (optional)</button>` : ""}
      </div>` : ""}
    ${signed ? `<div class="card"><span class="chip ok">Signed</span> ${esc(s.consultant_name)} · ${esc(s.method === "PAPER_SIGNATURE" ? "on paper, recorded by " + s.recorded_by : "on phone")}</div>
      <button class="full" data-dl="upload" style="margin-top:8px">⬇ Summary .docx for BackBone upload</button>` : ""}
    ${signed && !t.patient_left_at ? `<button class="ghost full" style="margin-top:8px" id="left">Patient has left – bed free</button>` : ""}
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
    <div class="noprint"><h1>Claim & billing</h1>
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
    <div class="noprint"><button class="full" id="csv">⬇ Download charge list (.csv)</button>
    <button class="ghost full" style="margin-top:8px" id="printlist">🖨 Print charge list</button></div>`;
  if ($("#runaudit")) $("#runaudit").onclick = async () => { await api(`/cases/${id}/audit`, { method: "POST" }); billing(id); };
  $("#csv").onclick = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([rowsToCsv(r.rows)], { type: "text/csv;charset=utf-8" }));
    a.download = `${id}-charges.csv`; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  };
  $("#printlist").onclick = () => window.print();
}

// ======================================================= router
async function route() {
  const [, screen, id] = (location.hash || "#/").split("/");
  try {
    if (!screen) return await board();
    await ({ capture, review, sr, signoff, billing }[screen] || board)(id);
    window.scrollTo(0, 0);
  } catch (e) { app.innerHTML = `<div class="card">${esc(e.message)}</div>`; }
}
window.addEventListener("hashchange", route);
route();
setInterval(() => { if (!location.hash || location.hash === "#/") board(); }, 60000);

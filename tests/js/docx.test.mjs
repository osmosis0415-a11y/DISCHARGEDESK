// node tests/js/docx.test.mjs — browser Word generator: content + zero blank pages (LibreOffice render).
import { createRequire } from "node:module";
import { writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURES } from "../../pwa/js/data.js";
import { audit, submitJr, resolveFlag, srComplete } from "../../pwa/js/engine.js";
import { buildSummary } from "../../pwa/js/docxgen.js";

const D = createRequire(import.meta.url)("docx");
const profile = { letterheadSpacerCm: 2.5, emergencyContact: "08xxx-xxxxxx" };
let fail = 0;
const reviewed = key => {
  const c = structuredClone(FIXTURES[key]);
  c.timeline.discharge_decision_at = new Date(Date.now() - 3600e3).toISOString();
  submitJr(c, "jr");
  for (const f of c.flags) if (f.severity !== "INFO" && !f.resolution) resolveFlag(c, f.id, "RATIONALE_DOCUMENTED", "Checked with consultant", "sr", "SR");
  srComplete(c, "sr");
  return c;
};
const dir = mkdtempSync(join(tmpdir(), "ddx-"));
async function check(name, doc, mustContain) {
  const buf = await D.Packer.toBuffer(doc);
  const f = join(dir, name + ".docx"); writeFileSync(f, buf);
  execFileSync("soffice", ["--headless", "--convert-to", "pdf", "--outdir", dir, f], { stdio: "ignore" });
  const pdf = f.replace(".docx", ".pdf");
  const pages = +execFileSync("pdfinfo", [pdf]).toString().match(/Pages:\s+(\d+)/)[1];
  let blank = 0, text = "";
  for (let i = 1; i <= pages; i++) { const t = execFileSync("pdftotext", ["-f", String(i), "-l", String(i), pdf, "-"]).toString(); text += t; if (!t.trim()) blank++; }
  const missing = mustContain.filter(m => !text.includes(m));
  const ok = blank === 0 && !missing.length;
  if (!ok) fail++;
  console.log(`${ok ? "✓" : "✗"} ${name}: ${pages} page(s), ${blank} blank${missing.length ? ", missing " + missing.join(" | ") : ""}`);
}
if (!existsSync("/usr/bin/soffice")) { console.log("skip: LibreOffice not installed"); process.exit(0); }
await check("obg_clean", buildSummary(D, reviewed("B_CLEAN"), profile), ["DEPARTMENT OF OBG", "HUSBAND NAME", "MENSTRUAL HISTORY", "OBSTETRIC HISTORY", "PER SPECULUM", "BLOOD GROUP", "O NEGATIVE", "SIGNATURE OF UNIT CHIEF", "DISCHARGE"]);
await check("obg_pack", buildSummary(D, reviewed("B"), profile, { signoffSheet: true }), ["REVIEW & SIGN-OFF SHEET", "Olaparib with HB 7.9", "Rationale documented"]);
await check("surgery_pack", buildSummary(D, reviewed("A"), profile, { signoffSheet: true }), ["DEPARTMENT OF SURGERY", "Atenolol"]);
const death = structuredClone(FIXTURES.C);
Object.assign(death.admission, { document_type: "DEATH" }); death.signatures.received_by = null;
death.course.death = { time_of_death: "2025-09-04T03:40:00", cause: { immediate: "Refractory septic shock", antecedent: "CAP", underlying: "CAP", contributory: null },
  resuscitation_note: "CPR 30 min", family_counseling_note: "Son counselled", body_handed_over_to: "Son", mlc: false };
audit(death);
await check("death_draft", buildSummary(D, death, profile, { draft: true }), ["DEATH", "Immediate cause", "BODY HANDED OVER TO"]);
try { buildSummary(D, structuredClone(FIXTURES.A), profile); fail++; console.log("✗ final copy allowed before SR review"); }
catch { console.log("✓ final copy refused before SR review"); }
process.exit(fail ? 1 : 0);

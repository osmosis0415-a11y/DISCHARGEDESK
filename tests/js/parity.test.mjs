// node tests/js/parity.test.mjs  — JS engine must produce exactly the Python flags on every fixture.
import { readFileSync } from "node:fs";
import { FIXTURES } from "../../pwa/js/data.js";
import { audit, parseDrugLine } from "../../pwa/js/engine.js";
import { chargeList } from "../../pwa/js/charges.js";

const expected = JSON.parse(readFileSync(new URL("./expected_flags.json", import.meta.url)));
const expectedCharges = JSON.parse(readFileSync(new URL("./expected_charges.json", import.meta.url)));
let fail = 0;
for (const [k, fx] of Object.entries(FIXTURES)) {
  const c = structuredClone(fx);
  const got = audit(c).map(f => ({ rule_id: f.rule_id, severity: f.severity, title: f.title, message: f.message }));
  const exp = expected[k];
  const a = JSON.stringify(got), b = JSON.stringify(exp);
  if (a !== b) {
    fail++;
    console.log(`✗ ${k}`);
    const n = Math.max(got.length, exp.length);
    for (let i = 0; i < n; i++) if (JSON.stringify(got[i]) !== JSON.stringify(exp[i])) console.log("  js :", JSON.stringify(got[i]), "\n  py :", JSON.stringify(exp[i]));
  } else console.log(`✓ ${k} (${got.length} flags)`);
  const ch = chargeList(structuredClone(fx)), exCh = expectedCharges[k];
  if (JSON.stringify(ch) !== JSON.stringify(exCh)) {
    fail++;
    console.log(`✗ ${k} charges`);
    for (let i = 0; i < Math.max(ch.length, exCh.length); i++) if (JSON.stringify(ch[i]) !== JSON.stringify(exCh[i])) console.log("  js :", JSON.stringify(ch[i]), "\n  py :", JSON.stringify(exCh[i]));
  } else console.log(`✓ ${k} charges (${ch.length} lines)`);
}
const p = parseDrugLine("TAB ATENELOL P/O 1.2 GM 1-0-0");
if (p.generic !== "atenolol" || p.dose_value !== 1.2 || p.dose_unit !== "g") { fail++; console.log("✗ parse misspelling", p); } else console.log("✓ parse misspelling");
if (parseDrugLine("T PCM SOS X2 DAYS").dose_value !== null) { fail++; console.log("✗ parse no-strength"); } else console.log("✓ parse no-strength");
process.exit(fail ? 1 : 0);

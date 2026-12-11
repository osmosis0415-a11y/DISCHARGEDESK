// node tests/js/labpdf.test.mjs [optional-real.pdf]
import { readFileSync, existsSync } from "node:fs";
import { parseLabText, pdfToText } from "../../pwa/js/labpdf.js";
let fail = 0;
const { panels, unparsed, collected } = parseLabText(readFileSync(new URL("../fixtures/lab_cdls_sample.txt", import.meta.url), "utf8"));
const vals = Object.fromEntries(panels.flatMap(p => p.results).map(r => [r.test, r]));
const ok = Object.keys(vals).length === 14 && !unparsed.length && vals.HB.value === 9.2 && vals.HB.reference_range === "11.5 - 15.5"
  && vals.TLC.value === 4.11 && vals.PLT.value === 289 && collected === "2026-01-12T07:37:00";
console.log(ok ? "✓ text fixture: 14/14 exact" : "✗ text fixture"); if (!ok) fail++;
const real = process.argv[2];
if (real && existsSync(real)) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const text = await pdfToText(pdfjs, new Uint8Array(readFileSync(real)));
  const r = parseLabText(text);
  const v = Object.fromEntries(r.panels.flatMap(p => p.results).map(x => [x.test, x.value]));
  const ok2 = Object.keys(v).length === 14 && v.HB === 9.2 && v.PLT === 289 && v.TLC === 4.11 && v.BASO === 0.2;
  console.log(ok2 ? "✓ real PDF via pdf.js: 14/14" : "✗ real PDF via pdf.js", JSON.stringify(v), r.unparsed);
  if (!ok2) fail++;
}
process.exit(fail ? 1 : 0);

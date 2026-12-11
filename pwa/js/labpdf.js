// Exact lab-PDF reader (port of dsa/labpdf.py). Uses the PDF's text layer via pdf.js; no AI, no guessing.
const TEST_MAP = {
  haemoglobin: ["HB", "CBC"], hemoglobin: ["HB", "CBC"], "rbc count": ["RBC", "CBC"], pcv: ["PCV", "CBC"], mcv: ["MCV", "CBC"], mch: ["MCH", "CBC"],
  mchc: ["MCHC", "CBC"], rdw: ["RDW", "CBC"], "wbc count": ["TLC", "CBC"], "total leucocyte count": ["TLC", "CBC"], neutrophils: ["NEUT", "CBC"],
  lymphocytes: ["LYMPH", "CBC"], eosinophils: ["EOS", "CBC"], monocytes: ["MONO", "CBC"], basophils: ["BASO", "CBC"], platelet: ["PLT", "CBC"],
  "platelet count": ["PLT", "CBC"], urea: ["UREA", "RFT"], "blood urea": ["UREA", "RFT"], creatinine: ["CREAT", "RFT"], "serum creatinine": ["CREAT", "RFT"],
  sodium: ["NA", "ELECTROLYTES"], potassium: ["K", "ELECTROLYTES"], chloride: ["CL", "ELECTROLYTES"], "total bilirubin": ["TBIL", "LFT"],
  "direct bilirubin": ["DBIL", "LFT"], sgot: ["SGOT", "LFT"], ast: ["SGOT", "LFT"], sgpt: ["SGPT", "LFT"], alt: ["SGPT", "LFT"],
  "alkaline phosphatase": ["ALP", "LFT"], "total protein": ["TP", "LFT"], albumin: ["ALB", "LFT"], globulin: ["GLOB", "LFT"], ggt: ["GGT", "LFT"],
  "random blood sugar": ["RBS", "SUGAR"], rbs: ["RBS", "SUGAR"], "pt inr": ["INR", "COAG"], inr: ["INR", "COAG"],
};
const ROW = /^\s*\*?([A-Za-z][A-Za-z0-9 .\-/]*?)\s*-\s*\(([A-Z ]+)\)\s{2,}(-?\d+(?:\.\d+)?)\s*([↑↓HL])?(?:\s{2,}(.*))?$/;
const RANGE = /(\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?|[Uu]pto\s*\d+(?:\.\d+)?)/;
const COLLECTED = /Collected on\s*:\s*(\d{2})-(\d{2})-(\d{4})\s*\/\s*(\d{2}):(\d{2})/;

export function parseLabText(text, imageRef = null) {
  let collected = null;
  const m = text.match(COLLECTED);
  if (m) collected = `${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:00`;
  const panels = new Map(), unparsed = [], seen = new Set();
  for (const line of text.split("\n")) {
    if (!line.includes("- (")) continue;
    const r = line.match(ROW);
    const label = (r ? r[1] : line.split("- (")[0]).trim().replace(/^\*+|\*+$/g, "").trim().toLowerCase();
    const cp = TEST_MAP[label];
    if (!r || !cp) { if (cp || /\d/.test(line)) unparsed.push(line.trim()); continue; }
    const [code, panel] = cp;
    if (seen.has(code)) continue;
    seen.add(code);
    const rest = r[5] || "";
    const rm = rest.match(RANGE);
    const unit = (rm ? rest.slice(0, rm.index) : rest.split("  ")[0]).trim() || null;
    if (!panels.has(panel)) panels.set(panel, { panel, results: [] });
    panels.get(panel).results.push({ test: code, value: parseFloat(r[3]), unit, reference_range: rm ? rm[0].trim() : null, collected_at: collected,
      provenance: { source: "HMS_IMPORT", raw_text: line.trim(), image_ref: imageRef, confidence: 1, needs_confirmation: false, confirmed_by: null, confirmed_at: null } });
  }
  return { panels: [...panels.values()], unparsed, collected };
}

// Rebuild layout-like lines from pdf.js text items: same baseline -> one line; wide x gaps -> two spaces.
export async function pdfToText(pdfjs, data) {
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  const out = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    // Cluster by baseline with tolerance: flagged values (bold/red, ↑↓) sit a few units off the row's baseline.
    const items = tc.items.filter(it => it.str && it.str.trim()).map(it => ({ x: it.transform[4], y: it.transform[5], w: it.width, s: it.str }))
      .sort((a, b) => b.y - a.y);
    const rows = new Map();
    let curY = null;
    for (const it of items) {
      if (curY === null || Math.abs(curY - it.y) > 4) { curY = it.y; rows.set(curY, []); }
      rows.get(curY).push(it);
    }
    for (const y of [...rows.keys()].sort((a, b) => b - a)) {
      const row = rows.get(y).sort((a, b) => a.x - b.x);
      let line = "", end = null;
      for (const it of row) {
        if (end !== null) line += (it.x - end > 6) ? "    " : (it.x - end > 0.5 ? " " : "");
        line += it.s; end = it.x + it.w;
      }
      out.push(line);
    }
  }
  return out.join("\n");
}

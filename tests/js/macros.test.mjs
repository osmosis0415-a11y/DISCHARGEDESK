// Templates must never carry ready-made findings: every number a doctor observes is a [blank].
import assert from "node:assert/strict";
import { MACROS, placeholdersLeft } from "../../pwa/js/macros.js";
assert.equal(placeholdersLeft("BP [sys]/[dia] mmHg"), 2);
assert.equal(placeholdersLeft("BP 120/80 mmHg"), 0);
for (const m of MACROS) {
  const outside = m.text.replace(/\[[^\]]+\]/g, "");
  assert.ok(!/\d/.test(outside.replace(/SpO2|°F|1 min|5 min/g, "")), `/${m.key} has a number outside a [blank]: ${outside}`);
  assert.match(m.key, /^[a-z]+$/);
}
assert.equal(new Set(MACROS.map(m => m.key)).size, MACROS.length);
console.log("macros: passed");

// Slash macros for summary fields. Type "/" then a name, pick with Enter/Tab or a tap.
// Every value a doctor must observe is a [bracketed placeholder]: Tab jumps to the next one,
// and the case can't go to checks while any placeholder is left (no ready-made "normal" findings).
export const MACROS = [
  { key: "vitals", label: "Vitals line", text: "Pulse [rate]/min, BP [sys]/[dia] mmHg, Temp [temp] °F, RR [rate]/min, SpO2 [sat]% on room air." },
  { key: "sysexam", label: "Systemic exam", text: "CVS: [S1 S2 / murmur]. RS: [air entry / added sounds]. P/A: [findings]. CNS: [findings]." },
  { key: "lscs", label: "LSCS course", text: "Admitted at [GA] weeks with [presentation]. [Emergency/Elective] LSCS done on [date] under [anaesthesia] for [indication]. Delivered a live [sex] baby, [weight] kg, APGAR [1 min]/[5 min]. Post-op period [course]. Wound [status] on day [day]." },
  { key: "nvd", label: "Normal vaginal delivery", text: "Admitted at [GA] weeks in [latent/active] labour. Delivered vaginally on [date] [with/without] episiotomy, a live [sex] baby, [weight] kg, APGAR [1 min]/[5 min]. Placenta and membranes [complete]. Postnatal period [course]." },
  { key: "pv", label: "Per vaginal exam", text: "Cervix [dilatation] cm, [effacement]% effaced, station [station], membranes [intact/ruptured], liquor [colour]. Pelvis [adequacy]." },
  { key: "pnadvice", label: "Postnatal advice", text: "Exclusive breastfeeding on demand. Continue iron and calcium for [duration]. Perineal / wound hygiene. Contraception counselling done: [method chosen]. Baby immunisation as per schedule." },
  { key: "redflags", label: "Warning signs (OBG)", text: "Return to the hospital at once if there is heavy bleeding per vagina, fever, foul-smelling discharge, severe headache or blurred vision, fits, breathlessness, calf pain or swelling, or discharge from the wound." },
  { key: "lapchole", label: "Lap cholecystectomy course", text: "Admitted with [complaint] for [duration]. USG: [findings]. Laparoscopic cholecystectomy done on [date] under GA. Intra-op: [findings]. Drain [removed on day / none]. Post-op [course]." },
  { key: "postop", label: "Post-op advice", text: "Wound care: keep dry, dressing change on [day]. Suture removal on [date]. Avoid lifting heavy weights for [weeks] weeks. Diet: [diet]." },
  { key: "followup", label: "Follow-up line", text: "Review in [unit] OPD on [date] ([day]) or earlier if any warning sign." },
];

const PH = /\[[^\]\n]+\]/g;
export const placeholdersLeft = text => (String(text || "").match(PH) || []).length;

function selectNext(el, back = false) {
  const v = el.value, at = back ? el.selectionStart - 1 : el.selectionEnd;
  const all = [...v.matchAll(PH)];
  const m = back ? all.reverse().find(x => x.index + x[0].length <= at) : all.find(x => x.index >= at);
  if (!m) return false;
  el.setSelectionRange(m.index, m.index + m[0].length);
  return true;
}

// Attach slash menu + Tab jumping to every textarea/input inside root.
export function attachMacros(root, onChange = () => {}) {
  const menu = document.createElement("div");
  menu.className = "slash"; menu.setAttribute("role", "listbox"); menu.hidden = true;
  document.body.appendChild(menu);
  let target = null, start = -1, hits = [], pick = 0;
  const close = () => { menu.hidden = true; target = null; };
  const draw = () => {
    menu.innerHTML = hits.map((m, i) => `<button type="button" role="option" aria-selected="${i === pick}" data-i="${i}"><b>/${m.key}</b><span>${m.label}</span></button>`).join("");
    const r = target.getBoundingClientRect();
    menu.style.left = `${Math.max(8, r.left)}px`; menu.style.top = `${r.bottom + 4}px`; menu.style.width = `${Math.min(360, r.width)}px`;
    menu.hidden = false;
  };
  const insert = m => {
    const el = target, end = el.selectionStart;
    el.value = el.value.slice(0, start) + m.text + el.value.slice(end);
    el.setSelectionRange(start, start); close(); el.focus(); selectNext(el);
    el.dispatchEvent(new Event("input", { bubbles: true })); onChange(el);
  };
  menu.addEventListener("pointerdown", e => { const b = e.target.closest("button"); if (b) { e.preventDefault(); insert(hits[+b.dataset.i]); } });
  root.querySelectorAll("textarea[data-k], textarea#tr").forEach(el => {
    el.addEventListener("input", () => {
      const before = el.value.slice(0, el.selectionStart), m = before.match(/(?:^|\s)\/([a-z]*)$/i);
      if (!m) return close();
      target = el; start = el.selectionStart - m[1].length - 1;
      const q = m[1].toLowerCase();
      hits = [...MACROS.filter(x => x.key.startsWith(q)), ...MACROS.filter(x => !x.key.startsWith(q) && x.label.toLowerCase().includes(q))];
      pick = 0; hits.length ? draw() : close();
    });
    el.addEventListener("keydown", e => {
      if (!menu.hidden && target === el) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); pick = (pick + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length; draw(); return; }
        if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); insert(hits[pick]); return; }
        if (e.key === "Escape") { close(); return; }
      }
      if (e.key === "Tab" && placeholdersLeft(el.value) && selectNext(el, e.shiftKey)) e.preventDefault();
    });
    el.addEventListener("blur", () => setTimeout(close, 150));
  });
  return () => menu.remove();
}

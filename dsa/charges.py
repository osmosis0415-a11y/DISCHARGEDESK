"""Charge-capture list for billing (captured charges).

Lists what the record shows was done during the stay (bed and ICU days, procedures, investigations,
imaging, inpatient drugs and infusions) plus billable items that the course text mentions but that
aren't in a structured section (transfusion, oxygen, catheter, anaesthesia ...). Billing matches it
against the final bill so nothing done is left off it.

Same guardrails as the audit: it only *reads* the case, quotes where each line came from, and never
invents an item or an amount. A line from the course text carries the sentence it was found in.
pwa/js/charges.js is an exact port; tests/js/parity.test.mjs checks both give the same list.
"""
from __future__ import annotations

import csv
import io
import re
from datetime import date
from typing import Optional

from .formulary import PARENTERAL_FORMS
from .rules import DELIVERY_WORDS, los_days
from .schema import Case

FIELDS = ["category", "item", "detail", "date", "quantity", "source", "check"]
HEADERS = ["Category", "Item", "Detail", "Date", "Qty", "Found in", "Check for billing"]

DELIVERY_LABEL = {"LSCS": "LSCS", "VAGINAL_DELIVERY": "Vaginal delivery", "INSTRUMENTAL": "Instrumental delivery",
                  "ABORTION": "Abortion care", "MTP": "MTP", "ECTOPIC": "Ectopic pregnancy management"}

# (label, regex over one sentence of the course, what makes it already listed)
# "covered_by" is "procedure" (a procedures entry matches the same regex), "icu" (an ICU transfer is
# recorded), an imaging modality, or None (no structured field: always listed when mentioned).
MENTIONS: list[tuple[str, str, Optional[str]]] = [
    ("ICU care", r"\b(icu|micu|sicu|ccu|hdu|nicu|picu)\b", "icu"),
    ("Blood transfusion", r"\b(transfus\w*|prbc|ffp|sdp|rdp|whole blood|packed cells?|cryoprecipitate)\b", "procedure"),
    ("Anaesthesia", r"\b(spinal an(?:a)?esthesia|epidural|general an(?:a)?esthesia|regional block|nerve block)\b", "procedure"),
    ("Oxygen therapy", r"\b(o2|oxygen)\b", None),
    ("Ventilation / intubation", r"\b(intubat\w*|ventilat\w*|niv|bipap|cpap)\b", "procedure"),
    ("Central line", r"\b(central line|cvc|central venous)\b", "procedure"),
    ("Urinary catheter", r"\b(foley\w*|catheteri[sz]\w*|urinary catheter)\b", "procedure"),
    ("Ryle's / NG tube", r"\b(ryle'?s|ng tube|nasogastric)\b", "procedure"),
    ("Dialysis", r"\b(dialysis|hemodialysis|haemodialysis)\b", "procedure"),
    ("Chest drain", r"\b(icd|intercostal drain\w*|chest drain)\b", "procedure"),
    ("Nebulisation", r"\b(nebuli[sz]\w*)\b", None),
    ("Dressing", r"\b(dressings?)\b", None),
    ("Physiotherapy", r"\b(physiotherapy)\b", None),
    ("Chemotherapy", r"\b(chemotherapy|chemo)\b", "procedure"),
    ("LSCS", r"\b(lscs|caesarean|cesarean|c-section)\b", "procedure"),
    ("Hysterectomy", r"\b(\w*hysterectomy)\b", "procedure"),
    ("Laparotomy", r"\b(laparotomy)\b", "procedure"),
    ("Laparoscopy", r"\b(laparoscop\w*)\b", "procedure"),
    ("D&C / evacuation", r"\b(d\s*&\s*c|d and c|dilatation and curettage|evacuation)\b", "procedure"),
    ("Biopsy", r"\b(biopsy|biopsies)\b", "procedure"),
    ("Incision and drainage", r"\b(i\s*&\s*d|incision and drainage)\b", "procedure"),
    ("Debridement", r"\b(debridement)\b", "procedure"),
    ("Excision", r"\b(excision)\b", "procedure"),
    ("Appendicectomy", r"\b(appendi[cx]ectomy)\b", "procedure"),
    ("Cholecystectomy", r"\b(cholecystectomy)\b", "procedure"),
    ("Hernia repair", r"\b(hernioplasty|herniorrhaphy|hernia repair)\b", "procedure"),
    ("Tubectomy / sterilisation", r"\b(tubectomy|tubal ligation|sterili[sz]ation)\b", "procedure"),
    ("Cerclage", r"\b(cerclage)\b", "procedure"),
    ("Endoscopy", r"\b(endoscop\w*|colonoscop\w*|ogd|ugie)\b", "procedure"),
    ("Tapping (pleural / ascitic)", r"\b(paracentesis|thoracocentesis|pleural tap|ascitic tap)\b", "procedure"),
    ("Ultrasound", r"\b(usg|ultrasound|ultrasonography|sonography)\b", "USG"),
    ("CT scan", r"\b(ct|cect|ncct|hrct)\b", "CT"),
    ("MRI", r"\b(mri)\b", "MRI"),
    ("X-ray", r"\b(x-?ray|cxr|radiograph)\b", "XRAY"),
    ("ECG", r"\b(ecg|ekg)\b", "ECG"),
    ("2D Echo", r"\b(echo|echocardiograph\w*)\b", "ECHO"),
]
# A sentence about the past (s/p, h/o, "3 years back") isn't this stay's charge.
HISTORY = re.compile(r"\b(h/o|s/p|k/c/o|known case|years? back|months? back|years? ago|months? ago|previous|"
                     r"past history|in the past)\b", re.I)
# "No transfusion was needed": a negation within three words before the keyword.
NEGATED = re.compile(r"\b(no|not|nil|without|never)\b(?:\W+\w+){0,3}\W*$", re.I)


def _g(v: float) -> str:
    return f"{v:g}"


def _row(category, item, detail="", date="", quantity="", source="", check="") -> dict:
    return {"category": category, "item": item, "detail": detail or "", "date": date or "",
            "quantity": quantity or "", "source": source, "check": check or ""}


def _snippet(sentence: str) -> str:
    s = " ".join(sentence.split())
    return s if len(s) <= 120 else s[:119].rstrip() + "…"


def _sentences(text: str) -> list[str]:
    return [s.strip() for s in re.split(r"[.;\n]+", text or "") if s.strip()]


def charge_list(case: Case) -> list[dict]:
    a, c = case.admission, case.course
    rows: list[dict] = []
    doa, dod = a.date_of_admission, a.date_of_discharge
    in_stay = (lambda d: doa.date() <= d <= dod.date()) if (doa and dod and dod >= doa) else (lambda d: True)

    # ---- bed and ICU days
    los = los_days(case)
    rows.append(_row("Bed days", "Ward stay",
                     f"{doa.date()} to {dod.date()}" if (doa and dod) else "",
                     str(doa.date()) if doa else "", f"{los} days" if los is not None else "",
                     "admission.date_of_admission",
                     "" if los is not None else "Admission or discharge date missing"))
    for i, t in enumerate(c.icu_transfers):
        days = (max(1, (t.returned_at.date() - t.transferred_at.date()).days)
                if (t.transferred_at and t.returned_at) else None)
        rows.append(_row("Bed days", "ICU stay", t.reason or "",
                         str(t.transferred_at.date()) if t.transferred_at else "",
                         f"{days} days" if days is not None else "", f"course.icu_transfers[{i}]",
                         "" if days is not None else "Transfer or step-down time missing; ICU days can't be counted"))

    # ---- procedures (with the delivery record's date where it is the same event)
    dl = c.delivery
    delivery_listed = False
    for i, p in enumerate(c.procedures):
        if not p:
            continue
        same_event = bool(dl and re.search(DELIVERY_WORDS[dl.event], p, re.I))
        delivery_listed = delivery_listed or same_event
        rows.append(_row("Procedure", p, "",
                         str(dl.at.date()) if (same_event and dl.at) else "", "1", f"course.procedures[{i}]"))
    if dl and not delivery_listed:
        rows.append(_row("Procedure", DELIVERY_LABEL[dl.event], "From the delivery record",
                         str(dl.at.date()) if dl.at else "", "1", "course.delivery",
                         "Not in the procedures list; add it"))

    # ---- investigations: one line per panel per collection date
    for pi, panel in enumerate(case.labs):
        groups: dict[str, list[str]] = {}
        for r in panel.results:
            groups.setdefault(str(r.collected_at.date()) if r.collected_at else "", []).append(r.test)
        for day, tests in groups.items():
            outside = bool(day) and not in_stay(date.fromisoformat(day))
            rows.append(_row("Investigation", "Other tests" if panel.panel == "OTHER" else panel.panel,
                             ", ".join(tests), day, "1", f"labs[{pi}]",
                             "Dated outside this stay; confirm before billing" if outside else ""))
    for i, s in enumerate(case.imaging):
        rows.append(_row("Imaging", s.modality + (" " + s.region if s.region else ""), "",
                         str(s.performed_at.date()) if s.performed_at else "", "1", f"imaging[{i}]",
                         "" if (s.impression or "").strip() else "No report recorded"))

    # ---- inpatient drugs and infusions
    for i, d in enumerate(case.drug_chart):
        if d.phase != "INPATIENT":
            continue
        days = d.duration_days
        if days is None and d.start_date and d.stop_date and d.stop_date >= d.start_date:
            days = (d.stop_date - d.start_date).days + 1
        qty = f"{_g(d.doses_per_day * days)} doses" if (d.doses_per_day and days) else ""
        parts = [f"{_g(d.dose_value)} {d.dose_unit or ''}".strip() if d.dose_value is not None else "",
                 d.frequency or "", d.route or "", f"{_g(days)} days" if days else ""]
        parenteral = (d.form or "").upper() in PARENTERAL_FORMS or (d.route or "").upper() in ("IV", "IM", "SC")
        checks = []
        if d.dose_value is None:
            checks.append("Strength not written")
        if any(x and not in_stay(x) for x in (d.start_date, d.stop_date)):
            checks.append("Dated outside this stay; confirm before billing")
        if parenteral:
            checks.append("Injection / infusion: check administration consumables are billed")
        rows.append(_row("Drug / consumable", f"{d.form or ''} {d.name or '?'}".strip(),
                         " · ".join(x for x in parts if x), str(d.start_date) if d.start_date else "",
                         qty, f"drug_chart[{i}]", "; ".join(checks)))

    # ---- mentioned in the course but not in a structured section
    modalities = {s.modality for s in case.imaging}
    for label, pattern, covered_by in MENTIONS:
        rx = re.compile(pattern, re.I)
        if covered_by == "procedure" and (any(rx.search(p or "") for p in c.procedures)
                                          or (label == "LSCS" and dl and dl.event == "LSCS")):
            continue
        if covered_by == "icu" and c.icu_transfers:
            continue
        if covered_by not in (None, "procedure", "icu") and covered_by in modalities:
            continue
        for sentence in _sentences(c.course_in_hospital):
            m = rx.search(sentence)
            if not m or HISTORY.search(sentence) or NEGATED.search(sentence[:m.start()]):
                continue
            rows.append(_row("Mentioned in notes", label, _snippet(sentence), "", "",
                             "course.course_in_hospital", "Mentioned in the course; confirm it is on the bill"))
            break
    return rows


def charges_csv(case: Case) -> str:
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\r\n")
    w.writerow(HEADERS)
    for r in charge_list(case):
        w.writerow([r[k] for k in FIELDS])
    return "\ufeff" + buf.getvalue()  # BOM so Excel opens the · and … correctly

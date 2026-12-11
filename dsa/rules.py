"""Clinical Safety & PM-JAY/TPA audit engine.

R01-R14, OB1-OB4 and C01 (claim query gaps) are deterministic Python. R15 is the optional Claude cross-check (see llm_check.py),
whose flags are advisory, evidence-validated and capped at WARN.

Every rule only *reads* the case. No rule writes clinical text or values; suggested_action
tells the clinician what to document, it is never inserted into the summary.
"""
from __future__ import annotations

import hashlib
import math
import re
from datetime import datetime
from typing import Callable, Iterable, Optional

from .formulary import ANTIBIOTICS, DRUG_LAB, FORMULARY, ORAL_OPD_MANAGEABLE, PARENTERAL_FORMS, normalise_generic
from .parsing import to_mg
from .schema import (Case, Category, DocumentType, DrugOrder, Evidence, Flag, LabResult, Outcome,
                     Payer, Severity, Sex)

RuleFn = Callable[[Case], list[Flag]]
RULES: list[tuple[str, str, RuleFn]] = []


def rule(rule_id: str, title: str):
    def deco(fn: RuleFn) -> RuleFn:
        RULES.append((rule_id, title, fn))
        return fn
    return deco


def make_flag(rule_id: str, severity: Severity, category: Category, title: str, message: str,
              evidence: Iterable[Evidence] = (), suggested_action: Optional[str] = None,
              key: str = "") -> Flag:
    ev = list(evidence)
    # Stable id so a resolution survives re-running the audit on an unchanged finding.
    basis = rule_id + "|" + key + "|" + "|".join(e.path for e in ev)
    fid = f"{rule_id}-{hashlib.sha1(basis.encode()).hexdigest()[:8]}"
    return Flag(id=fid, rule_id=rule_id, severity=severity, category=category, title=title,
                message=message, evidence=ev, suggested_action=suggested_action)


# ------------------------------------------------------------------ helpers
def los_days(case: Case) -> Optional[int]:
    a, d = case.admission.date_of_admission, case.admission.date_of_discharge
    if not a or not d or d < a:
        return None
    # Hospital convention: calendar days, minimum 1.
    return max(1, (d.date() - a.date()).days)


def all_labs(case: Case) -> list[tuple[str, LabResult]]:
    out = []
    for pi, panel in enumerate(case.labs):
        for ri, r in enumerate(panel.results):
            out.append((f"labs[{pi}].results[{ri}]", r))
    return out


def latest(case: Case, test: str) -> tuple[Optional[str], Optional[LabResult]]:
    hits = [(p, r) for p, r in all_labs(case) if r.test.upper() == test and r.value is not None]
    if not hits:
        return None, None
    hits.sort(key=lambda pr: pr[1].collected_at or datetime.min)
    return hits[-1]


def generic(d: DrugOrder) -> Optional[str]:
    return d.generic or normalise_generic(d.name)


def text_blob(case: Case) -> str:
    c = case.course
    parts = [c.course_in_hospital, c.final_diagnosis, c.provisional_diagnosis, c.advice_on_discharge,
             " ".join(c.procedures), " ".join(c.inpatient_severity_criteria)]
    parts += [d.indication_note for d in case.drug_chart]
    return " ".join(p for p in parts if p).lower()


def ckd_epi_2021(creat_mg_dl: float, age: float, sex: Sex) -> float:
    female = sex == Sex.F
    k, a = (0.7, -0.241) if female else (0.9, -0.302)
    egfr = 142 * min(creat_mg_dl / k, 1) ** a * max(creat_mg_dl / k, 1) ** -1.200 * 0.9938 ** age
    return egfr * (1.012 if female else 1)


def thousands(v: float) -> float:
    """Normalise TLC/PLT to x10^3/uL whether written 33.31 or 33310."""
    return v / 1000 if v > 1000 else v


# Default adult reference ranges used only when the report didn't print one.
DEFAULT_RANGES = {
    "HB": (12.0, 17.0), "TLC": (4.0, 11.0), "PLT": (150.0, 450.0), "UREA": (15.0, 45.0),
    "CREAT": (0.6, 1.3), "NA": (135.0, 145.0), "K": (3.5, 5.1), "TBIL": (0.2, 1.2),
    "SGOT": (0.0, 40.0), "SGPT": (0.0, 40.0), "ALP": (40.0, 130.0), "ALB": (3.5, 5.0),
    "RBS": (70.0, 140.0), "INR": (0.8, 1.2),
}


def is_abnormal(r: LabResult) -> bool:
    if r.value is None:
        return False
    lo_hi = None
    if r.reference_range:
        m = re.match(r"\s*(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)", r.reference_range)
        if m:
            lo_hi = (float(m.group(1)), float(m.group(2)))
    lo_hi = lo_hi or DEFAULT_RANGES.get(r.test.upper())
    if not lo_hi:
        return False
    v = thousands(r.value) if r.test.upper() in ("TLC", "PLT") else r.value
    return v < lo_hi[0] or v > lo_hi[1]


def is_death(case: Case) -> bool:
    return case.admission.outcome == Outcome.EXPIRED or case.course.death is not None


# ------------------------------------------------------------------ R01
@rule("R01", "Document type vs outcome")
def r01_document_type(case: Case) -> list[Flag]:
    flags = []
    doc = case.admission.document_type
    if is_death(case) and doc != DocumentType.DEATH:
        flags.append(make_flag(
            "R01", Severity.BLOCK, Category.LEGAL, "Expired patient filed as discharge",
            f"Outcome is EXPIRED but the document is titled {doc.value} SUMMARY. A death must be filed "
            "as a DEATH SUMMARY with cause of death; a discharge title is a medico-legal and claim defect.",
            [Evidence(path="admission.document_type", value=doc.value),
             Evidence(path="admission.outcome", value=str(case.admission.outcome.value if case.admission.outcome else None))],
            "Switch document type to DEATH and complete the death section."))
    if doc == DocumentType.DEATH and case.signatures.received_by:
        flags.append(make_flag(
            "R01", Severity.BLOCK, Category.LEGAL, "'Received by' on a death summary",
            "A death summary carries 'Body handed over to' with relation and ID, not a discharge "
            "'RECEIVED BY: patient attenders' line.",
            [Evidence(path="signatures.received_by", value=case.signatures.received_by)],
            "Remove 'Received by'; record body handover in the death section."))
    if doc == DocumentType.DEATH and case.admission.outcome not in (None, Outcome.EXPIRED):
        flags.append(make_flag(
            "R01", Severity.BLOCK, Category.LEGAL, "Death summary for a non-expired patient",
            f"Document is a DEATH SUMMARY but outcome is {case.admission.outcome.value}.",
            [Evidence(path="admission.outcome", value=case.admission.outcome.value)]))
    return flags


# ------------------------------------------------------------------ R02
@rule("R02", "Death documentation completeness")
def r02_death_fields(case: Case) -> list[Flag]:
    if not is_death(case):
        return []
    d = case.course.death
    missing = []
    if d is None:
        missing = ["time_of_death", "cause.immediate", "cause.underlying", "family_counseling_note",
                   "resuscitation_note"]
    else:
        if not d.time_of_death:
            missing.append("time_of_death")
        if not d.cause.immediate:
            missing.append("cause.immediate")
        if not d.cause.underlying:
            missing.append("cause.underlying")
        if not d.family_counseling_note:
            missing.append("family_counseling_note")
        if not d.resuscitation_note:
            missing.append("resuscitation_note")
    flags = []
    if missing:
        flags.append(make_flag(
            "R02", Severity.BLOCK, Category.LEGAL, "Death record incomplete",
            "Missing: " + ", ".join(missing) + ". MCCD-style cause chain, time of death, CPR/DNR note and "
            "family counselling note are required before sign-off.",
            [Evidence(path=f"course.death.{m}") for m in missing],
            "Treating doctor to document these from the case sheet. Do not reconstruct from memory.",
            key=",".join(missing)))
    blob = (case.course.course_in_hospital or "").lower()
    mentions_icu = re.search(r"\b(icu|micu|sicu|ccu|hdu|shifted to intensive)\b", blob)
    if mentions_icu and not case.course.icu_transfers:
        flags.append(make_flag(
            "R02", Severity.BLOCK, Category.LEGAL, "ICU transfer without timestamps",
            "Course mentions ICU care but no ICU transfer with date/time is recorded.",
            [Evidence(path="course.course_in_hospital", value=mentions_icu.group(0))],
            "Add ICU transfer time and reason from the transfer note."))
    for i, t in enumerate(case.course.icu_transfers):
        if not t.transferred_at:
            flags.append(make_flag(
                "R02", Severity.BLOCK, Category.LEGAL, "ICU transfer time missing",
                "ICU transfer is recorded without a timestamp.",
                [Evidence(path=f"course.icu_transfers[{i}].transferred_at")]))
    return flags


# ------------------------------------------------------------------ R03
@rule("R03", "Mandatory fields")
def r03_mandatory(case: Case) -> list[Flag]:
    p, a, c = case.patient, case.admission, case.course
    req = {
        "patient.name": p.name, "patient.age_years": p.age_years, "patient.sex": p.sex,
        "patient.uhid": p.uhid or p.ip_number, "admission.date_of_admission": a.date_of_admission,
        "admission.date_of_discharge": a.date_of_discharge, "admission.department": a.department,
        "admission.consultant": a.consultant, "admission.payer": a.payer,
        "course.final_diagnosis": c.final_diagnosis, "course.course_in_hospital": c.course_in_hospital,
    }
    if a.document_type == DocumentType.DISCHARGE:
        req.update({"course.condition_at_discharge": c.condition_at_discharge,
                    "course.advice_on_discharge": c.advice_on_discharge,
                    "course.follow_up": c.follow_up})
    if a.payer == Payer.PMJAY:
        req.update({"admission.pmjay_beneficiary_id": a.pmjay_beneficiary_id,
                    "admission.pmjay_package_code": a.pmjay_package_code})
    if a.payer == Payer.TPA:
        req.update({"admission.tpa_name": a.tpa_name, "admission.preauth_number": a.preauth_number})
    missing = [k for k, v in req.items() if v in (None, "", [])]
    if not missing:
        return []
    claim_fields = {"admission.pmjay_beneficiary_id", "admission.pmjay_package_code",
                    "admission.preauth_number", "admission.tpa_name"}
    cat = Category.CLAIM if set(missing) & claim_fields else Category.DATA
    return [make_flag("R03", Severity.BLOCK, cat, f"{len(missing)} mandatory field(s) empty",
                      "Empty: " + ", ".join(missing), [Evidence(path=m) for m in missing],
                      "Fill from the case sheet / registration desk.", key=",".join(missing))]


# ------------------------------------------------------------------ R04
@rule("R04", "Date integrity")
def r04_dates(case: Case) -> list[Flag]:
    a = case.admission
    flags = []
    if a.date_of_admission and a.date_of_discharge and a.date_of_discharge < a.date_of_admission:
        flags.append(make_flag("R04", Severity.BLOCK, Category.DATA, "Discharge before admission",
                               "DOD is earlier than DOA.",
                               [Evidence(path="admission.date_of_admission", value=str(a.date_of_admission)),
                                Evidence(path="admission.date_of_discharge", value=str(a.date_of_discharge))]))
        return flags
    d = case.course.death
    if d and d.time_of_death and a.date_of_discharge and abs((d.time_of_death - a.date_of_discharge).total_seconds()) > 3600:
        flags.append(make_flag("R04", Severity.BLOCK, Category.LEGAL, "Time of death ≠ DOD",
                               "Time of death and the date/time of discharge/death differ by more than 1 hour.",
                               [Evidence(path="course.death.time_of_death", value=str(d.time_of_death)),
                                Evidence(path="admission.date_of_discharge", value=str(a.date_of_discharge))]))
    if a.date_of_admission and a.date_of_discharge:
        lo, hi = a.date_of_admission.date(), a.date_of_discharge.date()
        in_stay_any = any(r.collected_at and lo.toordinal() - 2 <= r.collected_at.date().toordinal() <= hi.toordinal()
                          for _, r in all_labs(case))
        for path, r in (all_labs(case) if in_stay_any else []):
            if r.collected_at and not ((lo.toordinal() - 2) <= r.collected_at.date().toordinal() <= hi.toordinal()):
                flags.append(make_flag("R04", Severity.WARN, Category.CLAIM, "Lab dated outside the stay",
                                       f"{r.test} dated {r.collected_at.date()} is outside {lo}–{hi} (allowing 2 pre-admission days).",
                                       [Evidence(path=f"{path}.collected_at", value=str(r.collected_at))]))
        in_stay = [r for _, r in all_labs(case) if r.collected_at
                   and lo.toordinal() - 2 <= r.collected_at.date().toordinal() <= hi.toordinal()]
        dated = [r for _, r in all_labs(case) if r.collected_at]
        if dated and not in_stay:
            flags.append(make_flag("R04", Severity.BLOCK, Category.CLAIM, "No investigations from this admission",
                                   f"All {len(dated)} lab values predate this stay (earliest {min(r.collected_at for r in dated).date()}). "
                                   "Auditors read this as no work-up during the billed admission.",
                                   [Evidence(path="labs", value=f"{len(dated)} results, none dated {lo}–{hi}")],
                                   "Attach this admission's reports, or label old values as 'previous reports'."))
        for i, t in enumerate(case.course.icu_transfers):
            if t.transferred_at and not (a.date_of_admission <= t.transferred_at <= a.date_of_discharge):
                flags.append(make_flag("R04", Severity.BLOCK, Category.LEGAL, "ICU transfer outside stay",
                                       "ICU transfer time falls outside admission–discharge.",
                                       [Evidence(path=f"course.icu_transfers[{i}].transferred_at", value=str(t.transferred_at))]))
    return flags


# ------------------------------------------------------------------ R05
@rule("R05", "Treatment duration vs length of stay")
def r05_duration(case: Case) -> list[Flag]:
    los = los_days(case)
    if los is None:
        return []
    a = case.admission
    flags = []
    for i, d in enumerate(case.drug_chart):
        if d.phase != "INPATIENT":
            continue
        if d.duration_days and d.duration_days > los:
            flags.append(make_flag(
                "R05", Severity.BLOCK, Category.CLAIM, "Inpatient treatment longer than stay",
                f"{d.name} charted for {d.duration_days:g} days on a {los}-day stay. Claim auditors reject "
                "billed treatment days that exceed the admission.",
                [Evidence(path=f"drug_chart[{i}].duration_days", value=f"{d.duration_days:g}"),
                 Evidence(path="admission.date_of_admission", value=str(a.date_of_admission.date())),
                 Evidence(path="admission.date_of_discharge", value=str(a.date_of_discharge.date()))],
                "Correct to the days actually given, or move the remainder to discharge medication."))
        for fld in ("start_date", "stop_date"):
            v = getattr(d, fld)
            if v and not (a.date_of_admission.date() <= v <= a.date_of_discharge.date()):
                flags.append(make_flag(
                    "R05", Severity.BLOCK, Category.CLAIM, "Inpatient drug dated outside stay",
                    f"{d.name} {fld.replace('_', ' ')} {v} is outside the admission.",
                    [Evidence(path=f"drug_chart[{i}].{fld}", value=str(v))]))
    return flags


# ------------------------------------------------------------------ R06
@rule("R06", "Dose ceiling / copy-paste overdose")
def r06_dose_ceiling(case: Case) -> list[Flag]:
    flags, unknown = [], []
    for i, d in enumerate(case.drug_chart):
        g = generic(d)
        mg = to_mg(d.dose_value, d.dose_unit)
        if not g or mg is None:
            continue
        ref = FORMULARY.get(g)
        if not ref:
            unknown.append((i, d))
            continue
        problems = []
        if mg > ref["max_single_mg"]:
            problems.append(f"single dose {mg:g} mg > max {ref['max_single_mg']:g} mg "
                            f"({mg / ref['max_single_mg']:.0f}x)")
        if d.doses_per_day and mg * d.doses_per_day > ref["max_daily_mg"]:
            problems.append(f"daily {mg * d.doses_per_day:g} mg > max {ref['max_daily_mg']:g} mg")
        if not problems:
            continue
        ev = [Evidence(path=f"drug_chart[{i}].dose_value", value=f"{d.dose_value:g} {d.dose_unit}")]
        clone = next((j for j, o in enumerate(case.drug_chart)
                      if j != i and o.dose_value == d.dose_value and o.dose_unit == d.dose_unit
                      and generic(o) != g), None)
        msg = f"{d.form or ''} {d.name}: " + "; ".join(problems) + "."
        if clone is not None:
            o = case.drug_chart[clone]
            msg += f" Same strength as {o.form or ''} {o.name} {o.dose_value:g} {o.dose_unit} (row {clone + 1}): likely copy-paste."
            ev.append(Evidence(path=f"drug_chart[{clone}].dose_value", value=f"{o.dose_value:g} {o.dose_unit}"))
        flags.append(make_flag("R06", Severity.BLOCK, Category.SAFETY, "Dose above ceiling", msg.strip(), ev,
                               "Verify against the nursing drug chart and correct the strength."))
    if unknown:
        flags.append(make_flag(
            "R06", Severity.INFO, Category.SAFETY, "Drugs not in pilot formulary",
            "Not ceiling-checked: " + ", ".join(sorted({d.name or '?' for _, d in unknown})),
            [Evidence(path=f"drug_chart[{i}].name", value=d.name) for i, d in unknown]))
    return flags


# ------------------------------------------------------------------ R07
@rule("R07", "Conflicting dosing for the same drug")
def r07_conflicts(case: Case) -> list[Flag]:
    groups: dict[tuple, list[int]] = {}
    for i, d in enumerate(case.drug_chart):
        g = generic(d)
        if g:
            groups.setdefault((g, d.phase), []).append(i)
    flags = []
    # Same drug, inpatient vs discharge, covering overlapping dates with a different regimen
    # (e.g. Treatment says 1-0-0 from 6/11 to 7/12, Advice says 2-0-1 for the same dates).
    for (g, phase), idx in list(groups.items()):
        if phase != "INPATIENT" or (g, "DISCHARGE") not in groups:
            continue
        for i in idx:
            for j in groups[(g, "DISCHARGE")]:
                a, b = case.drug_chart[i], case.drug_chart[j]
                if not (a.start_date and b.start_date):
                    continue
                a_end, b_end = a.stop_date or a.start_date, b.stop_date or b.start_date
                overlap = a.start_date <= b_end and b.start_date <= a_end
                differs = (a.dose_value, a.dose_unit, (a.frequency or "").upper()) != \
                          (b.dose_value, b.dose_unit, (b.frequency or "").upper())
                if overlap and differs:
                    flags.append(make_flag(
                        "R07", Severity.BLOCK, Category.SAFETY, f"Conflicting {g} dosing across sections",
                        f"{a.page_ref or 'Treatment'}: {g} {a.dose_value:g}{a.dose_unit} {a.frequency}; "
                        f"{b.page_ref or 'Advice'}: {g} {b.dose_value:g}{b.dose_unit} {b.frequency} for overlapping dates "
                        f"({b.start_date}–{b_end}). The patient will follow one of these.",
                        [Evidence(path=f"drug_chart[{i}].frequency", value=a.frequency),
                         Evidence(path=f"drug_chart[{j}].frequency", value=b.frequency)],
                        "Confirm the intended regimen with the consultant and make both sections match."))
    for (g, phase), idx in groups.items():
        if len(idx) < 2:
            continue
        sigs = {(case.drug_chart[i].dose_value, case.drug_chart[i].dose_unit,
                 (case.drug_chart[i].frequency or "").upper()) for i in idx}
        if len(sigs) < 2:
            continue
        # Intentional titration is allowed only when dated, non-overlapping and explained.
        rows = [case.drug_chart[i] for i in idx]
        dated = all(r.start_date for r in rows)
        explained = any(r.indication_note for r in rows)
        if dated and explained:
            continue
        desc = "; ".join(f"{r.page_ref or f'row {i + 1}'}: {r.dose_value:g}{r.dose_unit or ''} {r.frequency or '?'}"
                         if r.dose_value is not None else f"row {i + 1}: dose ?" for i, r in zip(idx, rows))
        flags.append(make_flag(
            "R07", Severity.BLOCK, Category.SAFETY, f"Conflicting {g} dosing",
            f"{phase.title()} {g} appears with different dose/frequency: {desc}.",
            [Evidence(path=f"drug_chart[{i}]", value=f"{case.drug_chart[i].frequency}") for i in idx],
            "Confirm the single correct regimen; if it was changed, date each regimen and add the reason."))
    return flags


# ------------------------------------------------------------------ R08
@rule("R08", "Drug–lab contraindication (renal & haematological)")
def r08_renal(case: Case) -> list[Flag]:
    flags = _drug_lab_holds(case)
    path, cr = latest(case, "CREAT")
    if not cr:
        return flags
    p = case.patient
    egfr = ckd_epi_2021(cr.value, p.age_years, p.sex) if (p.age_years and p.sex in (Sex.M, Sex.F)) else None
    for i, d in enumerate(case.drug_chart):
        g = generic(d)
        renal = FORMULARY.get(g or "", {}).get("renal")
        if not renal:
            continue
        contra, caution = renal
        ev = [Evidence(path=f"{path}.value", value=f"Creatinine {cr.value:g}"),
              Evidence(path=f"drug_chart[{i}].name", value=d.name)]
        if egfr is None:
            if cr.value >= 1.5:
                flags.append(make_flag("R08", Severity.WARN, Category.SAFETY, f"{d.name} with raised creatinine",
                                       f"Creatinine {cr.value:g} mg/dL; eGFR not computable (age/sex missing).", ev))
            continue
        sev = None
        if contra is not None and egfr < contra:
            sev, word = Severity.BLOCK, "contraindicated"
        elif caution is not None and egfr < caution:
            sev, word = Severity.WARN, "needs dose adjustment"
        if not sev:
            continue
        if d.indication_note and sev == Severity.BLOCK:
            sev = Severity.WARN  # clinician rationale documented: keep visible for SR, unblock
        urea_path, urea = latest(case, "UREA")
        msg = (f"{d.form or ''} {d.name} {word} at eGFR {egfr:.0f} (creatinine {cr.value:g}"
               + (f", urea {urea.value:g}" if urea else "") + ", CKD-EPI 2021)."
               + ("" if d.indication_note else " No renal rationale documented."))
        flags.append(make_flag("R08", sev, Category.SAFETY, f"{d.name} vs renal function", msg.strip(), ev,
                               "Stop/adjust, or document the clinical rationale in the drug row.", key=g or ""))
    return flags


def _drug_lab_holds(case: Case) -> list[Flag]:
    flags = []
    for i, d in enumerate(case.drug_chart):
        g = generic(d)
        for drug_name, test, op, thr, sev, why in DRUG_LAB:
            if g != drug_name:
                continue
            path, r = latest(case, test)
            if not r:
                continue
            v = thousands(r.value) if test in ("TLC", "PLT") else r.value
            if not (v < thr if op == "<" else v > thr):
                continue
            severity = Severity(sev)
            if d.indication_note and severity == Severity.BLOCK:
                severity = Severity.WARN
            flags.append(make_flag(
                "R08", severity, Category.SAFETY, f"{d.name} with {test} {r.value:g}",
                f"{why}. Latest {test} {r.value:g}" + (f" (dated {r.collected_at.date()})" if r.collected_at else "")
                + f"; {d.name} is on the {'discharge advice' if d.phase == 'DISCHARGE' else 'treatment chart'}."
                + ("" if d.indication_note else " No rationale documented."),
                [Evidence(path=f"{path}.value", value=f"{test} {r.value:g}"),
                 Evidence(path=f"drug_chart[{i}].name", value=d.name)],
                "Hold / adjust per protocol, or document why it is continued (oncologist decision).",
                key=f"{g}-{test}-{d.phase}"))
    return flags


# ------------------------------------------------------------------ R09
NORMAL_CLAIM = re.compile(
    r"(investigations?|labs?|reports?|blood tests?|work-?up)[^.]{0,60}?"
    r"(were |was |are |is )?(within normal limits|wnl|normal|unremarkable|nad)\b", re.I)


@rule("R09", "Narrative contradicts lab values")
def r09_narrative(case: Case) -> list[Flag]:
    text = case.course.course_in_hospital or ""
    m = NORMAL_CLAIM.search(text)
    if not m:
        return []
    abnormal = [(p, r) for p, r in all_labs(case) if is_abnormal(r)]
    if not abnormal:
        return []
    listing = ", ".join(f"{r.test} {r.value:g}" for _, r in abnormal[:6])
    return [make_flag(
        "R09", Severity.BLOCK, Category.LEGAL, "Course says investigations normal",
        f"Course states \"{m.group(0)}\" but {len(abnormal)} result(s) are abnormal: {listing}.",
        [Evidence(path="course.course_in_hospital", value=m.group(0))]
        + [Evidence(path=f"{p}.value", value=f"{r.test} {r.value:g}") for p, r in abnormal[:6]],
        "Replace the blanket statement with the actual significant results.")]


# ------------------------------------------------------------------ R10
CRITICAL = [
    # test, predicate, label, "addressed-by" regex over narrative, or callable on case
    ("HB", lambda v: v < 7.0, "Hb < 7 g/dL", r"prbc|transfus|blood unit|palliative|dnr|declined|refused|iron sucrose|fcm"),
    ("TLC", lambda v: thousands(v) > 20 or thousands(v) < 2.0, "TLC > 20k or < 2k",
     r"leukemoid|leuk(a)?emia|cml|aml|steroid[- ]induced|palliative|haematolog|hematolog|g-?csf|febrile neutropenia"),
    ("PLT", lambda v: thousands(v) < 20, "Platelets < 20k", r"platelet transfus|sdp|rdp|prp|palliative|dengue"),
    ("K", lambda v: v > 6.0 or v < 2.8, "K+ critical", r"kcl|potassium|insulin.?dextrose|calcium gluconate|dialysis|resonium|k bind"),
    ("NA", lambda v: v < 120 or v > 160, "Na+ critical", r"hypertonic|3% ?nacl|fluid restrict|tolvaptan|free water|hyponatr|hypernatr"),
    ("CREAT", lambda v: v >= 3.0, "Creatinine ≥ 3", r"aki|ckd|dialysis|nephrolog|renal|esrd|hemodialysis"),
    ("RBS", lambda v: v < 54 or v > 400, "Glucose critical", r"insulin|dextrose|dka|hypoglyc|hyperglyc"),
    ("INR", lambda v: v > 4, "INR > 4", r"vitamin k|ffp|warfarin (held|stopped)|coagulopathy"),
]


@rule("R10", "Unaddressed critical lab")
def r10_critical(case: Case) -> list[Flag]:
    blob = text_blob(case)
    on_antibiotic = any(generic(d) in ANTIBIOTICS for d in case.drug_chart if d.phase == "INPATIENT")
    flags = []
    for test, pred, label, addressed in CRITICAL:
        for path, r in all_labs(case):
            if r.test.upper() != test or r.value is None or not pred(r.value):
                continue
            handled = re.search(addressed, blob) is not None
            if test == "TLC" and thousands(r.value) > 20 and on_antibiotic:
                handled = True
            if handled:
                continue
            extra = " No antibiotic on the drug chart." if test == "TLC" and thousands(r.value) > 20 else ""
            flags.append(make_flag(
                "R10", Severity.BLOCK, Category.SAFETY, f"Unaddressed: {label}",
                f"{test} {r.value:g} with no documented action or rationale (treatment, transfusion, "
                f"palliative/DNR decision, or explanation).{extra}",
                [Evidence(path=f"{path}.value", value=f"{test} {r.value:g}")],
                "Document what was done, or why nothing was done."))
            break  # one flag per test
    return flags


# ------------------------------------------------------------------ R11
@rule("R11", "PM-JAY/TPA inpatient medical necessity")
def r11_necessity(case: Case) -> list[Flag]:
    a, c = case.admission, case.course
    if a.payer not in (Payer.PMJAY, Payer.TPA) or is_death(case):
        return []
    los = los_days(case)
    ip = [d for d in case.drug_chart if d.phase == "INPATIENT"]
    parenteral = [d for d in ip if (d.form or "").upper() in PARENTERAL_FORMS
                  or (d.route or "").upper() in ("IV", "IM", "SC")]
    oral_only = bool(ip) and not parenteral
    has_support = bool(c.procedures or c.icu_transfers or c.inpatient_severity_criteria)
    if has_support or (not oral_only and ip):
        return []
    oral_names = sorted({generic(d) or d.name or "?" for d in ip})
    opd_like = [n for n in oral_names if n in ORAL_OPD_MANAGEABLE]
    msg = (f"{los or '?'}-day {a.payer.value} admission with "
           + ("only oral medication (" + ", ".join(oral_names) + ")" if ip else "no inpatient drug chart")
           + ", no procedure, no ICU stay and no documented inpatient severity criteria. "
           "Expect an 'OPD-manageable' rejection.")
    if opd_like:
        msg += f" {', '.join(opd_like)} is routinely given as outpatient."
    return [make_flag(
        "R11", Severity.BLOCK, Category.CLAIM, "No documented inpatient necessity", msg,
        [Evidence(path="course.inpatient_severity_criteria", value="[]")]
        + [Evidence(path=f"drug_chart[{case.drug_chart.index(d)}].form", value=d.form) for d in ip[:5]],
        "If admission was clinically needed, the treating doctor documents the actual criteria "
        "(e.g. vitals, toxicity grade, monitoring need). If not, do not bill as inpatient.")]


# ------------------------------------------------------------------ R12
def _dept(s: Optional[str]) -> str:
    return re.sub(r"[^a-z]", "", (s or "").lower().replace("department of", "").replace("dept", ""))


@rule("R12", "Department consistency")
def r12_department(case: Case) -> list[Flag]:
    h, s = case.admission.department, case.signatures.department
    if h and s and _dept(h) != _dept(s):
        return [make_flag("R12", Severity.BLOCK, Category.FORMAT, "Header and signature departments differ",
                          f"Header says {h}; signature block says {s}. Template copied from another unit?",
                          [Evidence(path="admission.department", value=h),
                           Evidence(path="signatures.department", value=s)],
                          "Use the admitting department's template and signatory.")]
    return []


# ------------------------------------------------------------------ R13
PLACEHOLDER = re.compile(r"(x{3,}|_{3,}|\{\{|\}\}|<<|>>|\[\s*\]|lorem|to be filled|tbd\b|\.\.\.\.)", re.I)


_COMMON_WORDS = ("chemotherapy", "adjuvant", "surgery", "transfusion", "diagnosis", "history",
                 "hospital", "discharge", "treatment", "investigation", "carcinoma", "metastatic",
                 "patient", "admitted", "cycle", "radiotherapy", "satisfactory", "symptoms")


def _looks_truncated(text: str) -> bool:
    t = text.rstrip()
    if not t or t[-1] in ".!?)]:":
        return False
    if re.search(r"(\s|^)[A-Za-z]{1,2}/$", t):  # e.g. ends with "S/"
        return True
    last = re.findall(r"[A-Za-z]+$", t)
    if not last or len(last[0]) < 4:
        return False
    w = last[0].lower()
    return any(cw.startswith(w) and cw != w for cw in _COMMON_WORDS)


@rule("R13", "Template hygiene")
def r13_hygiene(case: Case) -> list[Flag]:
    flags = []
    c = case.course
    fields = {"course.chief_complaints": c.chief_complaints, "course.history": c.history,
              "course.examination": c.examination, "course.final_diagnosis": c.final_diagnosis,
              "course.course_in_hospital": c.course_in_hospital, "course.advice_on_discharge": c.advice_on_discharge,
              "course.follow_up": c.follow_up}
    for path, v in fields.items():
        if v and PLACEHOLDER.search(v):
            flags.append(make_flag("R13", Severity.BLOCK, Category.FORMAT, "Template placeholder left in text",
                                   f"{path} contains placeholder text '{PLACEHOLDER.search(v).group(0)}'.",
                                   [Evidence(path=path, value=PLACEHOLDER.search(v).group(0))]))
    for path, v in fields.items():
        if v and _looks_truncated(v):
            flags.append(make_flag("R13", Severity.BLOCK, Category.FORMAT, "Text cut off mid-sentence",
                                   f"{path} ends with \"…{v.strip()[-30:]}\". Looks truncated during copy-paste.",
                                   [Evidence(path=path, value=v.strip()[-30:])],
                                   "Complete the sentence from the case sheet."))
    texts = [(p, v.strip().lower()) for p, v in fields.items() if v and len(v.strip()) > 80]
    for a_i in range(len(texts)):
        for b_i in range(a_i + 1, len(texts)):
            (pa, va), (pb, vb) = texts[a_i], texts[b_i]
            if va[:80] == vb[:80]:
                flags.append(make_flag("R13", Severity.WARN, Category.FORMAT, "Section copy-pasted",
                                       f"{pb} starts with the same text as {pa}.",
                                       [Evidence(path=pa), Evidence(path=pb)],
                                       "Course in hospital should describe what happened during this stay."))
    seen = {}
    for i, d in enumerate(case.drug_chart):
        sig = (d.phase, generic(d), d.dose_value, d.dose_unit, (d.frequency or "").upper(), d.start_date)
        if sig in seen and sig[1]:
            flags.append(make_flag("R13", Severity.WARN, Category.FORMAT, "Duplicate drug row",
                                   f"Row {i + 1} duplicates row {seen[sig] + 1} ({d.name}).",
                                   [Evidence(path=f"drug_chart[{i}]"), Evidence(path=f"drug_chart[{seen[sig]}]")]))
        seen.setdefault(sig, i)
    return flags


# ------------------------------------------------------------------ R14
@rule("R14", "Unconfirmed / unreadable extractions")
def r14_unconfirmed(case: Case) -> list[Flag]:
    pending: list[Evidence] = []
    for path, r in all_labs(case):
        if r.value is None or (r.provenance.needs_confirmation and not r.provenance.confirmed_by):
            pending.append(Evidence(path=f"{path}.value", value=r.provenance.raw_text or r.test))
    for i, d in enumerate(case.drug_chart):
        pv = d.provenance
        if (pv.needs_confirmation and not pv.confirmed_by) or (d.dose_value is None and (d.frequency or "").upper() != "SOS"):
            pending.append(Evidence(path=f"drug_chart[{i}]", value=pv.raw_text or d.name))
    for i, im in enumerate(case.imaging):
        if im.provenance.needs_confirmation and not im.provenance.confirmed_by:
            pending.append(Evidence(path=f"imaging[{i}].impression", value=im.provenance.raw_text))
    cp = case.course.provenance
    if cp.needs_confirmation and not cp.confirmed_by:
        pending.append(Evidence(path="course", value="voice transcript not confirmed"))
    if not pending:
        return []
    return [make_flag("R14", Severity.BLOCK, Category.DATA, f"{len(pending)} value(s) need human confirmation",
                      "These were unreadable or low-confidence at capture and were left blank, not guessed. "
                      "Confirm each against the source before sign-off.", pending,
                      "Open each item, compare with the photo, type or confirm the value.",
                      key=str(len(pending)))]


# ================================================================== OBG rule pack
def is_obg(case: Case) -> bool:
    return bool(re.search(r"obg|obstet|gyn", _dept(case.admission.department)))


def is_rh_negative(case: Case) -> bool:
    bg = (case.patient.blood_group or "").lower()
    return bool(re.search(r"neg|-ve|\bve-|rh\s*-", bg)) or "rh negative" in (case.course.final_diagnosis or "").lower()


_OBS = re.compile(r"(?:G(?P<g>\d+))?\s*P(?P<p>\d+)\s*(?:L(?P<l>\d+))?\s*(?:A(?P<a>\d+))?", re.I)


@rule("OB1", "Rh-negative mother: anti-D")
def ob1_anti_d(case: Case) -> list[Flag]:
    dl = case.course.delivery
    if not dl or not is_rh_negative(case):
        return []
    blob = text_blob(case) + " " + (dl.anti_d_note or "").lower()
    if re.search(r"anti[- ]?d|rhogam|rho\(d\)|ict (negative|positive)|husband rh positive|husband.*negative", blob):
        return []
    return [make_flag("OB1", Severity.BLOCK, Category.SAFETY, "Anti-D not documented",
                      f"Rh-negative mother ({case.patient.blood_group or 'per diagnosis'}) after {dl.event.replace('_', ' ').lower()} "
                      "with no anti-D given / ICT / husband's blood group documented.",
                      [Evidence(path="patient.blood_group", value=case.patient.blood_group),
                       Evidence(path="course.delivery.anti_d_note")],
                      "Document anti-D dose and time, or why it was not indicated.")]


@rule("OB2", "Obstetric score consistency")
def ob2_obstetric_score(case: Case) -> list[Flag]:
    oh = case.course.obstetric_history
    if not oh or not oh.raw:
        return []
    m = _OBS.search(oh.raw.replace(" ", ""))
    flags = []
    if not m or not m.group("p"):
        return [make_flag("OB2", Severity.WARN, Category.DATA, "Obstetric score not readable",
                          f"Obstetric history '{oh.raw}' is not in G/P/L/A form.", [Evidence(path="course.obstetric_history.raw", value=oh.raw)])]
    g = int(m.group("g")) if m.group("g") else None
    p_, l_ = int(m.group("p")), (int(m.group("l")) if m.group("l") else None)
    a_ = int(m.group("a")) if m.group("a") else None
    problems = []
    if g is not None and p_ + (a_ or 0) > g + (1 if case.course.delivery else 0):
        problems.append("para + abortions exceeds gravida")
    for name, parsed, stored in (("gravida", g, oh.gravida), ("para", p_, oh.para), ("living", l_, oh.living), ("abortions", a_, oh.abortions)):
        if parsed is not None and stored is not None and parsed != stored:
            problems.append(f"{name} {stored} vs '{oh.raw}'")
    if problems:
        flags.append(make_flag("OB2", Severity.WARN, Category.DATA, "Obstetric score inconsistent", "; ".join(problems) + ".",
                               [Evidence(path="course.obstetric_history.raw", value=oh.raw)]))
    return flags


@rule("OB3", "Delivery record completeness")
def ob3_delivery(case: Case) -> list[Flag]:
    dl = case.course.delivery
    if not dl:
        return []
    need = {"at": dl.at, "third_stage_note": dl.third_stage_note}
    if dl.event in ("VAGINAL_DELIVERY", "LSCS", "INSTRUMENTAL"):
        need.update({"baby_sex": dl.baby_sex, "baby_weight_kg": dl.baby_weight_kg, "apgar_1_5": dl.apgar_1_5,
                     "gestational_age_weeks": dl.gestational_age_weeks})
    if dl.event in ("LSCS", "INSTRUMENTAL"):
        need["indication"] = dl.indication
    missing = [k for k, v in need.items() if v in (None, "")]
    if not missing:
        return []
    return [make_flag("OB3", Severity.BLOCK, Category.CLAIM, "Delivery record incomplete",
                      f"{dl.event.replace('_', ' ').title()}: missing " + ", ".join(missing) + ". PM-JAY obstetric packages "
                      "are audited on these.", [Evidence(path=f"course.delivery.{k}") for k in missing],
                      "Copy from the labour / OT notes.", key=",".join(missing))]


@rule("OB4", "OBG history & examination sections")
def ob4_sections(case: Case) -> list[Flag]:
    if not is_obg(case) or case.patient.sex == Sex.M:
        return []
    c = case.course
    missing = [k for k, v in {"course.menstrual_history": c.menstrual_history,
                              "course.obstetric_history": c.obstetric_history and c.obstetric_history.raw,
                              "course.per_speculum_vaginal": c.per_speculum_vaginal,
                              "patient.blood_group": case.patient.blood_group}.items() if not v]
    if not missing:
        return []
    return [make_flag("OB4", Severity.WARN, Category.DATA, "OBG sections missing",
                      "Not documented: " + ", ".join(m.split(".")[-1].replace("_", " ") for m in missing) + ".",
                      [Evidence(path=m) for m in missing], key=",".join(missing))]


# ------------------------------------------------------------------ C01
# Claim query gaps: the things a PM-JAY / TPA / CGHS medical auditor asks about that the
# mandatory-field and date rules above don't already catch. WARN only: the SR acknowledges or fixes.
INSURED = (Payer.PMJAY, Payer.TPA, Payer.CGHS_ECHS)
VAGUE_DIAGNOSIS = re.compile(
    r"\?|\b(r/o|rule out|ruled out|under evaluation|for evaluation|to be evaluated|query|suspected|probable|"
    r"provisional|differential|ddx|yet to be|awaiting)\b", re.I)
HAS_DATE = re.compile(
    r"\b\d{1,2}[/.\-]\d{1,2}(?:[/.\-]\d{2,4})?\b|\b\d{4}-\d{2}-\d{2}\b|"
    r"\b\d{1,2}\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b", re.I)
DELIVERY_WORDS = {
    "LSCS": r"\b(lscs|caesarean|cesarean|c-section)\b",
    "VAGINAL_DELIVERY": r"\b(delivery|nvd|vaginal)\b",
    "INSTRUMENTAL": r"\b(forceps|vacuum|ventouse|instrumental)\b",
    "ABORTION": r"\b(abortion|d\s*&\s*c|evacuation)\b",
    "MTP": r"\b(mtp)\b",
    "ECTOPIC": r"\b(ectopic|salpingectomy|laparotomy|laparoscop\w*)\b",
}


def dated_by_delivery(case: Case, procedure: str) -> bool:
    dl = case.course.delivery
    return bool(dl and dl.at and re.search(DELIVERY_WORDS[dl.event], procedure, re.I))


@rule("C01", "Claim query gaps (insured stays)")
def c01_claim_gaps(case: Case) -> list[Flag]:
    a, c = case.admission, case.course
    if a.payer not in INSURED:
        return []
    flags = []
    if c.final_diagnosis:
        m = VAGUE_DIAGNOSIS.search(c.final_diagnosis)
        if m:
            flags.append(make_flag(
                "C01", Severity.WARN, Category.CLAIM, "Final diagnosis reads as unconfirmed",
                f"Final diagnosis contains '{m.group(0)}'. {a.payer.value} auditors query or cut claims "
                "where the final diagnosis is not confirmed.",
                [Evidence(path="course.final_diagnosis", value=c.final_diagnosis)],
                "Write the confirmed diagnosis, or state what the work-up established."))
    undated = [(i, p) for i, p in enumerate(c.procedures)
               if p and not HAS_DATE.search(p) and not dated_by_delivery(case, p)]
    if undated:
        flags.append(make_flag(
            "C01", Severity.WARN, Category.CLAIM, "Procedure without a date",
            "No date on: " + ", ".join(f"'{p}'" for _, p in undated) + ". Package claims are checked against "
            "the procedure date and the OT / procedure note.",
            [Evidence(path=f"course.procedures[{i}]", value=p) for i, p in undated],
            "Add the date from the OT register or procedure note.", key=",".join(p for _, p in undated)))
    has_results = any(p.results for p in case.labs) or bool(case.imaging)
    if not has_results:
        flags.append(make_flag(
            "C01", Severity.WARN, Category.CLAIM, "No investigations recorded",
            f"No lab or imaging results are recorded for this {a.payer.value} stay. Insurers query a claim "
            "with no work-up attached.",
            [Evidence(path="labs", value="[]"), Evidence(path="imaging", value="[]")],
            "Add this admission's reports (lab PDF, typed values or imaging impressions)."))
    if not is_death(case):
        for i, t in enumerate(c.icu_transfers):
            if t.transferred_at and not t.returned_at:
                flags.append(make_flag(
                    "C01", Severity.WARN, Category.CLAIM, "ICU stay without step-down time",
                    f"ICU transfer on {t.transferred_at.date()} has no return time, so ICU days can't be "
                    "counted or defended.",
                    [Evidence(path=f"course.icu_transfers[{i}].returned_at")],
                    "Add the step-down time from the ICU transfer note."))
    no_report = [(i, s) for i, s in enumerate(case.imaging) if not (s.impression or "").strip()]
    if no_report:
        flags.append(make_flag(
            "C01", Severity.WARN, Category.CLAIM, "Imaging without a report",
            "No impression recorded for: " + ", ".join(
                (s.modality + (" " + s.region if s.region else "")) for _, s in no_report)
            + ". Insurers ask for the report of every billed study.",
            [Evidence(path=f"imaging[{i}].impression") for i, _ in no_report],
            "Type the radiology impression, or attach the report."))
    return flags


# ------------------------------------------------------------------ engine
def run_deterministic(case: Case) -> list[Flag]:
    flags: list[Flag] = []
    for rule_id, _title, fn in RULES:
        flags.extend(fn(case))
    return flags


RULE_CATALOG = [(rid, title) for rid, title, _ in RULES] + [("R15", "Claude clinical cross-check (advisory)")]

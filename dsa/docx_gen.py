"""Discharge / death summary .docx generator.

Mirrors the pilot hospital's Word layout (A4, 1.27 cm margins, department header, 3x3 demographics
table, title, consultants, sections, per-panel lab tables, treatment, course, advice, signature row).

Two outputs:
  * upload copy   - the clean summary for BackBone upload.
  * print pack    - the same summary + a "Review & sign-off sheet" (flag resolutions, turnaround,
                    consultant signature line, document hash). Consultants sign this on paper.

Zero blank pages: one section only (section breaks are what produced the trailing blank page in the
real OBG sample), no trailing empty paragraphs, no trailing page break, empty optional sections omitted,
and `count_blank_pages()` verifies the rendered PDF in tests.

The generator only prints what is in the validated case. It never writes clinical text.
"""
from __future__ import annotations

import hashlib
import io
import shutil
import subprocess
import tempfile
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

from .engine import content_hash, turnaround
from .rules import is_death, los_days
from .schema import Case, DocumentType, Severity


@dataclass
class HospitalProfile:
    name: Optional[str] = None             # None when printing on pre-printed letterhead
    address_line: Optional[str] = None
    letterhead_spacer_cm: float = 0.0      # blank space at top for pre-printed letterhead paper
    font: str = "Cambria"
    font_size_pt: float = 9
    emergency_contact: Optional[str] = None
    extra_signatories: list[str] = field(default_factory=list)  # e.g. "SIGNATURE OF RADIATION ONCOLOGIST"


class NotReadyError(Exception):
    pass


LAB_LABELS = {"HB": "Hb (g/dL)", "TLC": "WBC (10³/µL)", "PLT": "Platelet (10³/µL)", "RBC": "RBC", "PCV": "PCV (%)",
              "UREA": "Urea", "CREAT": "Creatinine", "NA": "Sodium", "K": "Potassium", "CL": "Chloride",
              "TBIL": "T. Bilirubin", "DBIL": "D. Bilirubin", "SGOT": "AST", "SGPT": "ALT", "ALP": "ALP",
              "ALB": "Albumin", "TP": "T. Protein", "GLOB": "Globulin", "GGT": "GGT", "RBS": "RBS", "INR": "INR"}


# ------------------------------------------------------------------ low-level helpers
IST = ZoneInfo("Asia/Kolkata")


def _fmt_dt(d, with_time=False) -> str:
    if not d:
        return ""
    if isinstance(d, datetime) and d.tzinfo is not None:
        d = d.astimezone(IST)  # audit stamps are stored in UTC, printed in IST
    return d.strftime("%d/%m/%Y %H:%M") if with_time and isinstance(d, datetime) else d.strftime("%d/%m/%Y")


def _num(v) -> str:
    return "" if v is None else f"{v:g}"


def _set_cell_borders(table, show=True):
    tbl = table._tbl
    tblPr = tbl.tblPr
    borders = OxmlElement("w:tblBorders")
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        el = OxmlElement(f"w:{edge}")
        el.set(qn("w:val"), "single" if show else "nil")
        el.set(qn("w:sz"), "4")
        el.set(qn("w:color"), "000000")
        borders.append(el)
    tblPr.append(borders)


class Writer:
    def __init__(self, profile: HospitalProfile):
        self.p = profile
        self.doc = Document()
        sec = self.doc.sections[0]
        sec.page_width, sec.page_height = Cm(21.0), Cm(29.7)
        for side in ("left_margin", "right_margin", "top_margin", "bottom_margin"):
            setattr(sec, side, Cm(1.27))
        st = self.doc.styles["Normal"]
        st.font.name = profile.font
        st.element.rPr.rFonts.set(qn("w:eastAsia"), profile.font)
        st.font.size = Pt(profile.font_size_pt)
        st.paragraph_format.space_after = Pt(1)
        st.paragraph_format.space_before = Pt(0)
        # python-docx starts with one empty paragraph; remove it so nothing trails.
        body = self.doc.element.body
        for p in list(body.findall(qn("w:p"))):
            body.remove(p)

    def para(self, text="", bold=False, size=None, align=None, space_before=0, italic=False, color=None):
        par = self.doc.add_paragraph()
        if text:
            r = par.add_run(text)
            r.bold, r.italic = bold, italic
            if size:
                r.font.size = Pt(size)
            if color:
                r.font.color.rgb = RGBColor.from_string(color)
        if align:
            par.alignment = align
        par.paragraph_format.space_before = Pt(space_before)
        return par

    def labelled(self, label: str, value: Optional[str], space_before=3):
        """'LABEL: value' — omitted entirely when value is empty (no empty headings)."""
        if not value or not str(value).strip():
            return None
        par = self.para(space_before=space_before)
        par.add_run(f"{label}: ").bold = True
        lines = str(value).strip().split("\n")
        par.add_run(lines[0])
        for ln in lines[1:]:
            par.add_run().add_break()
            par.add_run(ln)
        return par

    def heading(self, text, space_before=4):
        return self.para(text, bold=True, space_before=space_before)

    def table(self, rows: list[list[str]], bold_header=True, borders=True, widths_cm=None):
        t = self.doc.add_table(rows=len(rows), cols=len(rows[0]))
        t.alignment = WD_TABLE_ALIGNMENT.CENTER
        _set_cell_borders(t, borders)
        for i, row in enumerate(rows):
            for j, val in enumerate(row):
                cell = t.cell(i, j)
                cell.text = ""
                run = cell.paragraphs[0].add_run(val)
                run.bold = bold_header and i == 0
                if widths_cm:
                    cell.width = Cm(widths_cm[j])
        if widths_cm:
            t.autofit = False
            for j, wcm in enumerate(widths_cm):
                t.columns[j].width = Cm(wcm)
        return t

    def page_break(self):
        self.doc.add_paragraph().add_run().add_break(WD_BREAK.PAGE)


def strip_trailing_blanks(doc) -> None:
    """Remove trailing empty paragraphs / page breaks and collapse to a single section."""
    body = doc.element.body
    sect = body.find(qn("w:sectPr"))
    # Extra section breaks live inside paragraphs' pPr; remove them (keeps one final sectPr).
    for p in body.iter(qn("w:p")):
        ppr = p.find(qn("w:pPr"))
        if ppr is not None and ppr.find(qn("w:sectPr")) is not None:
            ppr.remove(ppr.find(qn("w:sectPr")))
    children = [c for c in body if c is not sect]
    for el in reversed(children):
        if el.tag != qn("w:p"):
            break
        text = "".join(t.text or "" for t in el.iter(qn("w:t"))).strip()
        has_drawing = el.find(".//" + qn("w:drawing")) is not None
        if text or has_drawing:
            break
        body.remove(el)
    # A table cannot be the last body element in Word without a following paragraph; add a tiny one.
    last = [c for c in body if c is not sect][-1]
    if last.tag == qn("w:tbl"):
        p = OxmlElement("w:p")
        ppr = OxmlElement("w:pPr")
        sp = OxmlElement("w:spacing")
        sp.set(qn("w:after"), "0")
        sp.set(qn("w:line"), "20")
        sp.set(qn("w:lineRule"), "exact")
        ppr.append(sp)
        p.append(ppr)
        sect.addprevious(p)


# ------------------------------------------------------------------ content
def _drug_line(d) -> str:
    parts = [d.form or "", (d.name or "").upper(), f"{_num(d.dose_value)} {d.dose_unit or ''}".strip(),
             d.route or "", d.frequency or ""]
    s = " ".join(p for p in parts if p)
    if d.duration_days:
        s += f" × {d.duration_days:g} days"
    if d.start_date and d.stop_date:
        s += f" ({_fmt_dt(d.start_date)} to {_fmt_dt(d.stop_date)})"
    elif d.start_date:
        s += f" from {_fmt_dt(d.start_date)}"
    return s


def _lab_tables(w: Writer, case: Case):
    a = case.admission
    lo = a.date_of_admission.date() if a.date_of_admission else None
    w.heading("INVESTIGATIONS")
    w.labelled("BLOOD GROUP", case.patient.blood_group, 0)
    for panel in case.labs:
        results = [r for r in panel.results if r.value is not None]
        if not results:
            continue
        tests = list(dict.fromkeys(r.test for r in results))
        by_date: dict[str, dict[str, str]] = {}
        for r in results:
            key = _fmt_dt(r.collected_at) or "Undated"
            if lo and r.collected_at and (lo - r.collected_at.date()).days > 2:
                key += " (previous)"
            by_date.setdefault(key, {})[r.test] = _num(r.value)
        rows = [["Date"] + [LAB_LABELS.get(t, t) for t in tests]]
        rows += [[d] + [vals.get(t, "") for t in tests] for d, vals in by_date.items()]
        w.para(panel.panel, bold=True, space_before=3)
        w.table(rows)
    for im in case.imaging:
        if im.impression:
            w.labelled(f"{im.modality} {im.region or ''}".strip() + (f" ({_fmt_dt(im.performed_at)})" if im.performed_at else ""),
                       im.impression)


def _header(w: Writer, case: Case):
    p, a = case.patient, case.admission
    if w.p.letterhead_spacer_cm:
        par = w.para()
        par.paragraph_format.space_before = Cm(w.p.letterhead_spacer_cm)
    if w.p.name:
        w.para(w.p.name.upper(), bold=True, size=w.p.font_size_pt + 3, align=WD_ALIGN_PARAGRAPH.CENTER)
        if w.p.address_line:
            w.para(w.p.address_line, align=WD_ALIGN_PARAGRAPH.CENTER)
    if a.department:
        dept = a.department.upper()
        w.para(dept if dept.startswith("DEPARTMENT") else f"DEPARTMENT OF {dept}", bold=True,
               size=w.p.font_size_pt + 2, align=WD_ALIGN_PARAGRAPH.CENTER, space_before=2)
    sex = {"M": "MALE", "F": "FEMALE"}.get(p.sex.value if p.sex else "", p.sex.value if p.sex else "")
    w.table([
        [f"NAME: {p.name or ''}", f"IP NO: {p.ip_number or ''}", f"WARD: {p.ward or ''}{(' / BED ' + p.bed) if p.bed else ''}"],
        [f"AGE: {_num(p.age_years)} YEARS", (a.unit or "").upper(), f"DOA: {_fmt_dt(a.date_of_admission)}"],
        [f"SEX: {sex}" + (f" / HUSBAND NAME: {p.spouse_name}" if p.spouse_name else ""), f"UHID NO: {p.uhid or ''}",
         f"{'DATE/TIME OF DEATH' if is_death(case) else 'DOD'}: {_fmt_dt(a.date_of_discharge, with_time=is_death(case))}"],
    ], bold_header=False)
    if a.payer and a.payer.value in ("PMJAY", "TPA"):
        ids = (f"PM-JAY ID: {a.pmjay_beneficiary_id or ''}   PACKAGE: {a.pmjay_package_code or ''}" if a.payer.value == "PMJAY"
               else f"TPA: {a.tpa_name or ''}   PRE-AUTH NO: {a.preauth_number or ''}")
        w.para(ids, space_before=2)


def _norm_dept(x):
    import re
    return re.sub(r"[^a-z]", "", (x or "").lower().replace("department of", ""))


def build_summary(case: Case, profile: HospitalProfile, *, draft: bool = False) -> Writer:
    if not draft and case.status not in ("SR_REVIEWED", "CONSULTANT_SIGNED"):
        raise NotReadyError(f"Case is {case.status}; final copy needs SR review complete (no open BLOCK/WARN flags).")
    w = Writer(profile)
    if draft:
        hdr = w.doc.sections[0].header.paragraphs[0]
        r = hdr.add_run("DRAFT – NOT FOR UPLOAD – UNDER REVIEW")
        r.bold, r.font.color.rgb = True, RGBColor(0xC0, 0x00, 0x00)
        hdr.alignment = WD_ALIGN_PARAGRAPH.CENTER
    a, c, s = case.admission, case.course, case.signatures
    death = is_death(case) or a.document_type == DocumentType.DEATH
    _header(w, case)
    w.para("DEATH  SUMMARY" if death else "DISCHARGE  SUMMARY", bold=True, size=profile.font_size_pt + 3,
           align=WD_ALIGN_PARAGRAPH.CENTER, space_before=4)

    w.labelled("ADMITTING UNIT CHIEF", a.unit_chief)
    w.labelled("ADMITTING CONSULTANT", a.consultant)
    w.labelled("ADMITTING DIAGNOSIS", c.provisional_diagnosis if c.provisional_diagnosis != c.final_diagnosis else None)
    w.labelled("FINAL DIAGNOSIS" if c.provisional_diagnosis else "DIAGNOSIS", c.final_diagnosis)
    w.labelled("CO-MORBIDITIES", ", ".join(c.comorbidities))
    w.labelled("CHIEF COMPLAINTS", c.chief_complaints)
    w.labelled("HISTORY OF PRESENTING ILLNESS", c.history)
    w.labelled("MENSTRUAL HISTORY", c.menstrual_history)
    oh = c.obstetric_history
    if oh and (oh.raw or oh.notes):
        w.labelled("OBSTETRIC HISTORY", " ".join(x for x in [
            f"Married life – {oh.married_life_years:g} yrs." if oh.married_life_years else "", oh.raw or "", oh.notes or ""] if x))
    w.labelled("PAST HISTORY", c.past_history)
    w.labelled("PERSONAL HISTORY", c.personal_history)
    w.labelled("FAMILY HISTORY", c.family_history)
    w.labelled("ON EXAMINATION", c.examination)
    w.labelled("PER SPECULUM / PER VAGINA", c.per_speculum_vaginal)
    w.labelled("PER RECTUM", c.per_rectal)
    if case.labs or case.imaging:
        _lab_tables(w, case)

    ip = [d for d in case.drug_chart if d.phase == "INPATIENT"]
    if ip:
        w.heading("TREATMENT GIVEN")
        for d in ip:
            w.para(_drug_line(d))
    if c.procedures:
        w.labelled("PROCEDURES", "\n".join(c.procedures))
    dl = c.delivery
    if dl:
        w.heading("DELIVERY DETAILS")
        w.labelled("Event", dl.event.replace("_", " ").title() + (f" on {_fmt_dt(dl.at, True)}" if dl.at else ""), 0)
        w.labelled("Indication", dl.indication, 0)
        w.labelled("Gestational age", f"{dl.gestational_age_weeks:g} weeks" if dl.gestational_age_weeks else None, 0)
        baby = ", ".join(x for x in [
            {"M": "Male", "F": "Female", "AMBIGUOUS": "Ambiguous"}.get(dl.baby_sex or "", ""),
            f"{dl.baby_weight_kg:g} kg" if dl.baby_weight_kg else "", f"APGAR {dl.apgar_1_5}" if dl.apgar_1_5 else ""] if x)
        w.labelled("Baby", baby, 0)
        w.labelled("Third stage", dl.third_stage_note, 0)
        w.labelled("Anti-D", dl.anti_d_note, 0)
    w.labelled("COURSE IN THE HOSPITAL", c.course_in_hospital)
    if c.inpatient_severity_criteria:
        w.labelled("INDICATION FOR INPATIENT CARE", "\n".join(f"• {x}" for x in c.inpatient_severity_criteria))
    for i, t in enumerate(c.icu_transfers, 1):
        w.labelled(f"ICU TRANSFER {i}", f"{_fmt_dt(t.transferred_at, True)}"
                   + (f" – {t.reason}" if t.reason else "")
                   + (f"; shifted back {_fmt_dt(t.returned_at, True)}" if t.returned_at else ""))

    if death:
        d = c.death
        if d:
            w.labelled("DATE AND TIME OF DEATH", _fmt_dt(d.time_of_death, True))
            w.heading("CAUSE OF DEATH")
            w.labelled("I (a) Immediate cause", d.cause.immediate, 0)
            w.labelled("   (b) Antecedent cause", d.cause.antecedent, 0)
            w.labelled("   (c) Underlying cause", d.cause.underlying, 0)
            w.labelled("II  Other significant conditions", d.cause.contributory, 0)
            w.labelled("RESUSCITATION", d.resuscitation_note)
            w.labelled("FAMILY COUNSELLING", d.family_counseling_note)
            w.labelled("MLC", {True: "Yes", False: "No"}.get(d.mlc))
            w.labelled("BODY HANDED OVER TO", d.body_handed_over_to)
    else:
        dc = [d for d in case.drug_chart if d.phase == "DISCHARGE"]
        if dc or c.advice_on_discharge:
            w.heading("ADVICE ON DISCHARGE")
            for d in dc:
                w.para(_drug_line(d))
            if c.advice_on_discharge:
                w.para(c.advice_on_discharge)
        w.labelled("FOLLOW UP", c.follow_up)
        w.labelled("CONDITION AT DISCHARGE", c.condition_at_discharge)

    if profile.emergency_contact:
        w.labelled("IN CASE OF EMERGENCY KINDLY CONTACT", profile.emergency_contact)
    sig_start = len(w.doc.paragraphs)
    w.labelled("DUTY POST GRADUATES", s.duty_postgraduates, 6)
    # Signature block, like the hospital template
    w.para("SIGNATURE OF CONSULTANTS:" + (f" {s.consultant_name or a.consultant}" if (s.consultant_name or a.consultant) else ""),
           bold=True, space_before=10)
    for extra in s.other_signatories + profile.extra_signatories:
        w.para(f"SIGNATURE OF {extra}" if not extra.upper().startswith("SIGNATURE") else extra, bold=True, space_before=10)
    if s.unit_chief or a.unit_chief:
        w.para(f"SIGNATURE OF UNIT CHIEF: {s.unit_chief or a.unit_chief}", bold=True, space_before=10)
    w.labelled("SUMMARY PREPARED BY", s.prepared_by, 8)
    if s.department and _norm_dept(s.department) != _norm_dept(a.department):
        w.labelled("DEPARTMENT", s.department.upper(), 4)
    if not death and s.received_by:
        w.labelled("SUMMARY EXPLAINED / ISSUED TO", s.received_by)
    w.para(f"Ref {case.case_id} · content {content_hash(case)[:12]}", size=6, color="808080", space_before=4)
    # Keep the signature block together so signatures never sit alone on a final page.
    for par in w.doc.paragraphs[max(sig_start - 1, 0):-1]:
        par.paragraph_format.keep_with_next = True
    return w


def _signoff_sheet(w: Writer, case: Case):
    w.page_break()
    w.para("REVIEW & SIGN-OFF SHEET", bold=True, size=w.p.font_size_pt + 3, align=WD_ALIGN_PARAGRAPH.CENTER)
    w.para("For the consultant's signature. Not part of the uploaded summary.", italic=True,
           align=WD_ALIGN_PARAGRAPH.CENTER)
    p = case.patient
    w.para(f"{p.name or ''} · UHID {p.uhid or ''} · IP {p.ip_number or ''} · {case.admission.department or ''}",
           bold=True, space_before=4)
    flags = [f for f in case.flags if f.severity != Severity.INFO]
    if flags:
        rows = [["#", "Check", "Finding", "Resolution", "By"]]
        for i, f in enumerate(flags, 1):
            r = f.resolution
            rows.append([str(i), f"{f.rule_id} {f.severity.value}", f"{f.title}: {f.message}",
                         f"{r.action.title().replace('_', ' ')}: {r.note}" if r else "OPEN",
                         f"{r.by} ({r.role.value}) {_fmt_dt(r.at, True)}" if r else ""])
        w.table(rows, widths_cm=[0.7, 2.2, 8.4, 4.6, 2.5])
    else:
        w.para("No safety or claim flags were raised.", space_before=4)
    tat = turnaround(case)
    t = case.timeline
    w.labelled("Discharge decision", _fmt_dt(t.discharge_decision_at, True))
    w.labelled("Summary ready (SR reviewed)", _fmt_dt(t.sr_reviewed_at, True)
               + (f"  ({tat['to_summary_ready']} min after decision)" if tat["to_summary_ready"] is not None else ""))
    los = los_days(case)
    w.labelled("Length of stay", f"{los} day(s)" if los else None)
    w.para("I have reviewed this summary and the resolutions above.", space_before=10)
    w.table([["Consultant name", "Signature", "Date / time"], ["", "", ""]], widths_cm=[6, 6, 6])
    w.para("Changes requested (if any):", bold=True, space_before=8)
    w.table([[" "], [" "], [" "]], bold_header=False)


def build_print_pack(case: Case, profile: HospitalProfile) -> Writer:
    w = build_summary(case, profile, draft=case.status not in ("SR_REVIEWED", "CONSULTANT_SIGNED"))
    _signoff_sheet(w, case)
    return w


def to_bytes(w: Writer) -> bytes:
    strip_trailing_blanks(w.doc)
    buf = io.BytesIO()
    w.doc.save(buf)
    return buf.getvalue()


def doc_hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ------------------------------------------------------------------ docxtpl path (hospital's own template)
def render_hospital_template(template_path: str, case: Case) -> bytes:
    """Render the hospital's own .docx with Jinja tags (docxtpl), then strip blank trailing content.
    Tags available: {{ p.name }}, {{ a.department }}, {% for d in ip_drugs %}...; see docs/TEMPLATE_TAGS.md."""
    from docxtpl import DocxTemplate
    tpl = DocxTemplate(template_path)
    ctx = {"p": case.patient, "a": case.admission, "c": case.course, "s": case.signatures,
           "labs": case.labs, "ip_drugs": [d for d in case.drug_chart if d.phase == "INPATIENT"],
           "dc_drugs": [d for d in case.drug_chart if d.phase == "DISCHARGE"], "is_death": is_death(case),
           "fmt": _fmt_dt, "drug_line": _drug_line}
    tpl.render(ctx)
    strip_trailing_blanks(tpl.docx)
    buf = io.BytesIO()
    tpl.save(buf)
    return buf.getvalue()


# ------------------------------------------------------------------ verification
def count_blank_pages(docx_bytes: bytes) -> tuple[int, int]:
    """Render with LibreOffice and return (pages, blank_pages). Requires soffice + pdftotext."""
    if not (shutil.which("soffice") and shutil.which("pdftotext")):
        raise RuntimeError("LibreOffice/pdftotext not available")
    with tempfile.TemporaryDirectory() as d:
        src = Path(d) / "s.docx"
        src.write_bytes(docx_bytes)
        subprocess.run(["soffice", "--headless", "--convert-to", "pdf", "--outdir", d, str(src)],
                       capture_output=True, check=True, timeout=120)
        pdf = str(Path(d) / "s.pdf")
        info = subprocess.run(["pdfinfo", pdf], capture_output=True, text=True).stdout
        n = int(info.split("Pages:")[1].split()[0])
        blank = 0
        for i in range(1, n + 1):
            t = subprocess.run(["pdftotext", "-f", str(i), "-l", str(i), pdf, "-"], capture_output=True, text=True).stdout
            blank += not t.strip()
        return n, blank

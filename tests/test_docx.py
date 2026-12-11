import shutil
from datetime import datetime

import pytest
from docx import Document
import io

from dsa.docx_gen import (HospitalProfile, NotReadyError, build_print_pack, build_summary, count_blank_pages,
                          strip_trailing_blanks, to_bytes)
from dsa.engine import audit, mark_discharge_decision, resolve_flag, sr_complete, submit_jr
from dsa.schema import CauseOfDeath, DeathDetails, DocumentType, IcuTransfer, Role, Severity
from tests.fixtures.cases import ALL

PROFILE = HospitalProfile(letterhead_spacer_cm=2.5, emergency_contact="08xxx-xxxxxx",
                          )
needs_office = pytest.mark.skipif(not shutil.which("soffice"), reason="LibreOffice not installed")


def reviewed(key):
    c = ALL[key]()
    mark_discharge_decision(c, "sr", Role.SR)
    submit_jr(c, "jr")
    for f in c.flags:
        if f.severity != Severity.INFO and not f.resolution:
            resolve_flag(c, f.id, "RATIONALE_DOCUMENTED", "Checked with consultant", "sr", Role.SR)
    sr_complete(c, "sr")
    return c


def complete_death():
    c = ALL["C"]()
    c.admission.document_type = DocumentType.DEATH
    c.signatures.received_by = None
    c.course.icu_transfers = [IcuTransfer(transferred_at=datetime(2025, 9, 2, 22, 15), reason="Hypotension on 2 inotropes")]
    c.course.death = DeathDetails(
        time_of_death=datetime(2025, 9, 4, 3, 40),
        cause=CauseOfDeath(immediate="Refractory septic shock", antecedent="Community acquired pneumonia",
                           underlying="Community acquired pneumonia", contributory="Type 2 DM"),
        resuscitation_note="CPR per ACLS for 30 min, no ROSC.", family_counseling_note="Son counselled on 03/09 re prognosis.",
        body_handed_over_to="Son, with ID")
    return c


def text_of(data: bytes) -> str:
    d = Document(io.BytesIO(data))
    parts = [p.text for p in d.paragraphs] + [c.text for t in d.tables for r in t.rows for c in r.cells]
    return "\n".join(parts)


def test_final_copy_refused_before_sr_review():
    with pytest.raises(NotReadyError):
        build_summary(ALL["A"](), PROFILE)


def test_discharge_summary_layout_and_content():
    data = to_bytes(build_summary(reviewed("CLEAN"), PROFILE))
    t = text_of(data)
    assert "DISCHARGE  SUMMARY" in t and "DEPARTMENT OF SURGERY" in t
    assert "Creatinine" in t and "3.2" in t
    assert "DRAFT" not in t
    assert "None" not in t  # nulls never printed as text


def test_obg_primary_layout():
    data = to_bytes(build_summary(reviewed("B_CLEAN"), PROFILE))
    t = text_of(data)
    for heading in ("DEPARTMENT OF OBG", "HUSBAND NAME", "ADMITTING UNIT CHIEF", "ADMITTING DIAGNOSIS", "FINAL DIAGNOSIS",
                    "MENSTRUAL HISTORY", "OBSTETRIC HISTORY", "P3L3", "PER SPECULUM / PER VAGINA", "PER RECTUM",
                    "BLOOD GROUP", "O NEGATIVE", "DUTY POST GRADUATES", "SIGNATURE OF RADIATION ONCOLOGIST",
                    "SIGNATURE OF UNIT CHIEF", "SUMMARY PREPARED BY"):
        assert heading in t, heading
    assert t.index("MENSTRUAL HISTORY") < t.index("ON EXAMINATION") < t.index("INVESTIGATIONS") < t.index("COURSE IN THE HOSPITAL")


def test_death_summary_switches_template():
    c = complete_death()
    flags = audit(c, use_llm=False)
    assert not [f for f in flags if f.severity == Severity.BLOCK and f.rule_id in ("R01", "R02")]
    t = text_of(to_bytes(build_summary(c, PROFILE, draft=True)))
    assert "DEATH  SUMMARY" in t and "Immediate cause" in t and "BODY HANDED OVER TO" in t
    assert "ISSUED TO" not in t and "ADVICE ON DISCHARGE" not in t


def test_print_pack_has_signoff_sheet():
    c = reviewed("A")
    t = text_of(to_bytes(build_print_pack(c, PROFILE)))
    assert "REVIEW & SIGN-OFF SHEET" in t and "Atenolol" in t and "Checked with consultant" in t


@needs_office
@pytest.mark.parametrize("builder", ["summary", "obg", "obg_pack", "pack", "death"])
def test_zero_blank_pages(builder):
    if builder == "summary":
        data = to_bytes(build_summary(reviewed("CLEAN"), PROFILE))
    elif builder == "obg":
        data = to_bytes(build_summary(reviewed("B_CLEAN"), PROFILE))
    elif builder == "obg_pack":
        data = to_bytes(build_print_pack(reviewed("B"), PROFILE))
    elif builder == "pack":
        data = to_bytes(build_print_pack(reviewed("A"), PROFILE))
    else:
        data = to_bytes(build_summary(complete_death(), PROFILE, draft=True))
    pages, blank = count_blank_pages(data)
    assert pages >= 1 and blank == 0

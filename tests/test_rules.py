import pytest
from pydantic import ValidationError

from dsa.engine import (WorkflowError, audit, mark_discharge_decision, open_blockers, record_signoff,
                        resolve_flag, sr_complete, submit_jr, turnaround)
from dsa.parsing import parse_drug_line
from dsa.schema import Case, DocumentType, Role, Severity
from tests.fixtures.cases import ALL


def run(key):
    c = ALL[key]()
    return c, audit(c, use_llm=False)


def ids(flags, sev=Severity.BLOCK):
    return {f.rule_id for f in flags if f.severity == sev}


def titles(flags):
    return " | ".join(f.title + " " + f.message for f in flags)


# ------------------------------------------------ real sample A (surgery / GIST)
def test_case_a_catches_every_real_error():
    _, fl = run("A")
    blocks = ids(fl)
    assert {"R05", "R06", "R07", "R08", "R09", "R11", "R12"} <= blocks
    t = titles(fl)
    assert "Atenolol" in t and "12x" in t                      # 1.2 GM atenolol
    assert "Metformin" in t and "eGFR 20" in t                 # creat 3.2 + metformin
    assert "investigations done were normal" in t             # narrative contradiction
    assert "Radiation Oncology" in t                           # dept mismatch
    assert "Conflicting sunitinib dosing across sections" in t  # 1-0-0 vs 2-0-1
    assert "14-day PMJAY admission with only oral" in t         # OPD-manageable


def test_case_b_obg_primary_sample():
    _, fl = run("B")
    t = titles(fl)
    assert "No investigations from this admission" in t          # labs from June for an Oct stay
    assert t.count("Text cut off mid-sentence") == 2               # "S/" and "chemothe"
    assert "Section copy-pasted" in t                              # course = complaints
    assert "Olaparib with HB 7.9" in t and "interrupt if Hb < 8" in t
    assert "Olaparib with TLC 2.99" in t
    assert "4-day PMJAY admission with only oral medication (olaparib)" in t
    r14 = next(f for f in fl if f.rule_id == "R14")                # olaparib / ultracet strength never written
    assert "3 value(s)" in r14.title
    assert "Lab dated outside the stay" not in t                   # blanket block replaces 9 noisy warnings
    assert {"R04", "R08", "R11", "R13", "R14"} <= ids(fl)


def test_obg_clean_passes():
    _, fl = run("B_CLEAN")
    assert ids(fl) == set() and ids(fl, Severity.WARN) == set(), titles(fl)


def test_obg_obstetric_rules():
    _, fl = run("F")
    t = titles(fl)
    assert "Anti-D not documented" in t and "B NEGATIVE" in t
    assert "Delivery record incomplete" in t and "apgar_1_5" in t and "indication" in t
    assert "living 1 vs 'G2P2L2'" in t


def test_obg_anti_d_documented_clears():
    c = ALL["F"]()
    c.course.delivery.anti_d_note = "Inj Anti-D 300 mcg IM given at 14:00 on 01/11, ICT negative"
    assert "OB1" not in ids(audit(c, use_llm=False))


def test_rh_negative_postmenopausal_not_flagged_for_anti_d():
    _, fl = run("B")  # O NEGATIVE, no obstetric event
    assert "OB1" not in ids(fl)


def test_case_c_death_misfiled():
    _, fl = run("C")
    t = titles(fl)
    assert "Expired patient filed as discharge" in t
    assert "Death record incomplete" in t and "ICU transfer without timestamps" in t
    assert "R11" not in ids(fl)  # deaths aren't judged on OPD-manageability


def test_case_c_received_by_on_death_summary():
    c = ALL["C"]()
    c.admission.document_type = DocumentType.DEATH
    fl = audit(c, use_llm=False)
    assert "'Received by' on a death summary" in titles(fl)
    assert "condition_at_discharge" not in titles(fl)  # discharge-only fields not demanded for death


def test_case_d_unaddressed_critical_labs():
    _, fl = run("D")
    t = titles(fl)
    assert "Hb < 7" in t and "HB 6.9" in t
    assert "TLC 33.31" in t and "No antibiotic" in t


def test_case_d_addressed_when_documented():
    c = ALL["D"]()
    c.course.course_in_hospital = "Transfused 2 units PRBC. Leukemoid reaction; haematology opinion taken."
    assert "R10" not in ids(audit(c, use_llm=False))


def test_case_e_duration_and_copy_paste_overdose():
    _, fl = run("E")
    t = titles(fl)
    assert "charted for 6 days on a 3-day stay" in t
    assert "Augmentin 1.2 g" in t and "copy-paste" in t


def test_clean_case_has_no_blockers():
    _, fl = run("CLEAN")
    assert ids(fl) == set(), titles([f for f in fl if f.severity == Severity.BLOCK])


# ------------------------------------------------ anti-fabrication guardrails
def test_unreadable_values_stay_null_and_block():
    c = ALL["CLEAN"]()
    c.labs[0].results[0].value = None
    c.labs[0].results[0].provenance.raw_text = "9.?5"
    fl = audit(c, use_llm=False)
    r14 = [f for f in fl if f.rule_id == "R14"]
    assert r14 and r14[0].severity == Severity.BLOCK
    assert c.labs[0].results[0].value is None  # engine never fills it


def test_schema_rejects_unknown_fields():
    with pytest.raises(ValidationError):
        Case.model_validate({"case_id": "x", "patient": {"name": "a", "pulse": 80}})


def test_engine_never_mutates_clinical_content():
    c = ALL["A"]()
    before = c.model_dump(exclude={"flags", "audit_trail"})
    audit(c, use_llm=False)
    assert c.model_dump(exclude={"flags", "audit_trail"}) == before


# ------------------------------------------------ parsing
@pytest.mark.parametrize("line,exp", [
    ("TAB ATENELOL P/O 1.2 GM 1-0-0", {"generic": "atenolol", "dose_value": 1.2, "dose_unit": "g"}),  # real misspelling
    ("T PCM SOS X2 DAYS", None),  # no strength written -> left blank for JR, not guessed
    ("Tab Atenolol 1.2 GM 1-0-0 X 6 DAYS", {"generic": "atenolol", "dose_value": 1.2, "dose_unit": "g",
                                            "doses_per_day": 1, "duration_days": 6}),
    ("Inj Augmentin 1.2 gm BD x 5 days", {"generic": "amoxicillin-clavulanate", "doses_per_day": 2}),
    ("Tab Sunitinib 25 mg 2-0-1", {"doses_per_day": 3}),
])
def test_parse_drug_line(line, exp):
    out = parse_drug_line(line)
    if exp is None:
        assert out["dose_value"] is None
    else:
        for k, v in exp.items():
            assert out[k] == v


# ------------------------------------------------ workflow (paper sign-off)
def test_workflow_paper_signoff_and_turnaround():
    c = ALL["A"]()
    mark_discharge_decision(c, "sr1", Role.SR)
    submit_jr(c, "jr1")
    with pytest.raises(WorkflowError):
        sr_complete(c, "sr1")
    f = open_blockers(c)[0]
    with pytest.raises(WorkflowError):
        resolve_flag(c, f.id, "ACKNOWLEDGED", "ok", "sr1", Role.SR)  # blockers can't be just acked
    for f in list(c.flags):
        if not f.resolution and f.severity != Severity.INFO:
            resolve_flag(c, f.id, "OVERRIDDEN", "Verified against case sheet", "sr1", Role.SR)
    sr_complete(c, "sr1")
    with pytest.raises(WorkflowError):
        record_signoff(c, method="PAPER_SIGNATURE", consultant_name="X", recorded_by="dr", role=Role.CONSULTANT,
                       printed_doc_hash="h")
    record_signoff(c, method="PAPER_SIGNATURE", consultant_name="DR CONSULTANT A", recorded_by="jr1",
                   role=Role.JR, printed_doc_hash="abc")
    assert c.status == "CONSULTANT_SIGNED"
    tat = turnaround(c)
    assert tat["to_summary_ready"] is not None and tat["to_consultant_signed"] is not None


def test_resolutions_survive_reaudit():
    c = ALL["E"]()
    audit(c, use_llm=False)
    f = open_blockers(c)[0]
    resolve_flag(c, f.id, "RATIONALE_DOCUMENTED", "Typed by SR", "sr1", Role.SR)
    audit(c, use_llm=False)
    assert next(x for x in c.flags if x.id == f.id).resolution is not None


# ------------------------------------------------ lab PDF text layer (de-identified copy of a real report)
def test_lab_pdf_text_parser_exact():
    from pathlib import Path
    from dsa.labpdf import parse_lab_text
    panels, unparsed, collected = parse_lab_text((Path(__file__).parent / "fixtures/lab_cdls_sample.txt").read_text())
    vals = {r.test: r for p in panels for r in p.results}
    assert len(vals) == 14 and unparsed == []
    assert vals["HB"].value == 9.2 and vals["HB"].reference_range == "11.5 - 15.5"
    assert vals["TLC"].value == 4.11 and vals["PLT"].value == 289
    assert collected.isoformat() == "2026-01-12T07:37:00"
    assert all(not r.provenance.needs_confirmation and r.provenance.raw_text for r in vals.values())

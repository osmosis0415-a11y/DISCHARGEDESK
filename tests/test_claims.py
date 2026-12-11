"""Claim query gaps (C01) and the charge-capture list for billing."""
from datetime import datetime

from dsa.charges import charge_list, charges_csv
from dsa.engine import audit
from dsa.schema import IcuTransfer, ImagingStudy, Payer, Severity
from tests.fixtures.cases import ALL


def c01(case):
    return {f.title: f for f in audit(case, use_llm=False) if f.rule_id == "C01"}


# ------------------------------------------------ C01
def test_c01_catches_the_insurer_queries():
    gaps = c01(ALL["G"]())
    assert set(gaps) == {"Final diagnosis reads as unconfirmed", "ICU stay without step-down time", "Imaging without a report"}
    assert all(f.severity == Severity.WARN and f.category.value == "CLAIM" for f in gaps.values())
    assert "'?'" in gaps["Final diagnosis reads as unconfirmed"].message
    assert "XRAY Chest" in gaps["Imaging without a report"].message


def test_c01_undated_procedure_and_no_workup():
    gaps = c01(ALL["E"]())
    assert "'Incision and drainage'" in gaps["Procedure without a date"].message
    assert "TPA stay" in gaps["No investigations recorded"].message


def test_c01_delivery_record_dates_the_lscs():
    assert "Procedure without a date" not in c01(ALL["F"]())  # "Emergency LSCS" is dated by the delivery record


def test_c01_clears_when_documented():
    c = ALL["G"]()
    c.course.final_diagnosis = "Dengue fever with thrombocytopenia and warning signs"
    c.course.icu_transfers[0].returned_at = datetime(2025, 9, 13, 10)
    c.imaging[1].impression = "No consolidation"
    assert c01(c) == {}


def test_c01_only_for_insured_stays():
    c = ALL["G"]()
    c.admission.payer = Payer.CASH
    assert c01(c) == {}
    assert c01(ALL["B_CLEAN"]()) == {}


def test_c01_not_raised_on_icu_for_deaths():
    c = ALL["C"]()
    c.course.icu_transfers = [IcuTransfer(transferred_at=datetime(2025, 9, 2, 22))]
    assert "ICU stay without step-down time" not in c01(c)


# ------------------------------------------------ charge list
def items(case, category=None):
    return [r for r in charge_list(case) if category is None or r["category"] == category]


def test_charge_list_structured_sections():
    rows = items(ALL["G"]())
    ward = rows[0]
    assert (ward["item"], ward["quantity"]) == ("Ward stay", "6 days")
    icu = next(r for r in rows if r["item"] == "ICU stay")
    assert icu["quantity"] == "" and "step-down" in icu["check"]
    assert [r["date"] for r in items(ALL["G"](), "Investigation")] == ["2025-09-10", "2025-09-12"]
    cef = next(r for r in rows if "Ceftriaxone" in r["item"])
    assert cef["quantity"] == "10 doses" and "consumables" in cef["check"]
    assert next(r for r in rows if r["item"] == "XRAY Chest")["check"] == "No report recorded"


def test_charge_list_quotes_mentions_and_skips_negated_or_covered():
    mentions = {r["item"]: r for r in items(ALL["G"](), "Mentioned in notes")}
    assert set(mentions) == {"Blood transfusion", "Oxygen therapy"}
    assert mentions["Blood transfusion"]["detail"] == "Transfused 2 units SDP on 10/09"
    # "No intubation was needed" is negated; Foley is in procedures; MICU has an ICU transfer row


def test_charge_list_skips_past_history():
    c = ALL["G"]()
    c.course.course_in_hospital = "K/c/o CKD, h/o dialysis 2 years back. Managed with IV fluids."
    assert items(c, "Mentioned in notes") == []


def test_charge_list_flags_old_labs_and_out_of_stay_drugs():
    assert all("outside this stay" in r["check"] for r in items(ALL["B"](), "Investigation"))
    sun = next(r for r in items(ALL["A"](), "Drug / consumable") if "Sunitinib" in r["item"])
    assert "outside this stay" in sun["check"]


def test_charge_list_adds_unlisted_delivery():
    c = ALL["F"]()
    c.course.procedures = []
    proc = items(c, "Procedure")
    assert [(r["item"], r["date"]) for r in proc] == [("LSCS", "2025-11-01")]
    assert proc[0]["check"] == "Not in the procedures list; add it"


def test_charge_list_imaging_mention_covered_by_study():
    c = ALL["G"]()
    c.course.course_in_hospital = "USG abdomen showed ascites. No CT was needed."
    assert items(c, "Mentioned in notes") == []  # USG is in imaging; the CT is negated


def test_charges_csv_for_excel():
    c = ALL["G"]()
    c.imaging.append(ImagingStudy(modality="CT", region="Head, plain"))
    out = charges_csv(c)
    assert out.startswith("﻿Category,Item,Detail,Date,Qty,Found in,Check for billing\r\n")
    assert '"CT Head, plain"' in out

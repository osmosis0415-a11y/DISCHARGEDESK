"""De-identified fixtures.

CASE_A / CASE_B are modelled on two real Word summaries the pilot hospital shared
(names, IDs, phone numbers, doctors and dates are replaced; clinical errors are kept as found).
CASE_C / CASE_D / CASE_E reproduce the other Section 4 failure patterns from the brief.
CLEAN is a corrected version of CASE_A that should pass.
CASE_G is a made-up insured medicine stay that exercises the claim-gap rule (C01) and the charge list.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import date, datetime

from dsa.schema import (Admission, CauseOfDeath, Case, ClinicalCourse, DeathDetails, DeliveryDetails, DocumentType,
                        DrugOrder, IcuTransfer, ImagingStudy, LabPanel, LabResult, ObstetricHistory, Outcome, Patient, Payer, Provenance, Sex,
                        SignatureBlock, Source)


def lab(test, value, unit=None, when=None, rr=None, raw=None, needs=False):
    return LabResult(test=test, value=value, unit=unit, collected_at=when, reference_range=rr,
                     provenance=Provenance(source=Source.PHOTO, raw_text=raw or (str(value) if value is not None else None),
                                           needs_confirmation=needs))


def drug(id, name, dose, unit, freq=None, form="TAB", phase="INPATIENT", dpd=None, days=None,
         start=None, stop=None, page=None, note=None, route=None):
    return DrugOrder(id=id, phase=phase, form=form, name=name, dose_value=dose, dose_unit=unit, frequency=freq,
                     doses_per_day=dpd, duration_days=days, start_date=start, stop_date=stop, page_ref=page,
                     indication_note=note, route=route)


# ---------------------------------------------------------------- CASE A (real sample 1, surgery/GIST)
def case_a() -> Case:
    d0 = datetime(2025, 10, 23, 10, 0)
    return Case(
        case_id="A-gist-surgery",
        patient=Patient(name="PATIENT A", age_years=67, sex=Sex.M, uhid="U-0001", ip_number="IP-0001", ward="203"),
        admission=Admission(document_type=DocumentType.DISCHARGE, outcome=Outcome.DISCHARGED,
                            department="Department of Surgery", unit="Surgery Unit 3", consultant="DR CONSULTANT A",
                            payer=Payer.PMJAY, pmjay_beneficiary_id="PMJAY-XXXX", pmjay_package_code="MO-PKG",
                            date_of_admission=d0, date_of_discharge=datetime(2025, 11, 6, 12, 0)),
        labs=[
            LabPanel(panel="CBC", results=[lab("TLC", 9.55, "10^3/uL", d0), lab("PLT", 257, "10^3/uL", d0),
                                           lab("HB", 10.8, "g/dL", d0)]),
            LabPanel(panel="RFT", results=[lab("UREA", 56, "mg/dL", d0), lab("CREAT", 3.2, "mg/dL", d0),
                                           lab("K", 4.7, "mEq/L", d0), lab("NA", 143, "mEq/L", d0)]),
            LabPanel(panel="LFT", results=[lab("ALB", 4.1, "g/dL", d0), lab("TBIL", 0.4, "mg/dL", d0),
                                           lab("SGOT", 25, "U/L", d0), lab("SGPT", 15, "U/L", d0), lab("ALP", 92, "U/L", d0)]),
        ],
        drug_chart=[
            drug("ip-1", "Sunitinib", 25, "mg", "1-0-0", dpd=1, start=date(2025, 11, 6), stop=date(2025, 12, 7), page="Treatment"),
            drug("ip-2", "Limcee", 500, "mg", "0-1-0", dpd=1, days=2),
            drug("ip-3", "PCM", 650, "mg", "SOS", days=2),
            drug("ip-4", "Pan", 40, "mg", "OD", dpd=1, days=2),
            drug("ip-5", "Metformin", 500, "mg", "1-0-0", dpd=1),
            drug("ip-6", "Atenolol", 1.2, "g", "1-0-0", dpd=1),
            drug("dc-1", "Sunitinib", 25, "mg", "2-0-1", phase="DISCHARGE", dpd=3, page="Advice on discharge",
                 start=date(2025, 11, 6), stop=date(2025, 12, 7)),
        ],
        course=ClinicalCourse(
            chief_complaints="Known case of recurrent GIST, came for 1st cycle of targeted therapy Tab Sunitinib.",
            final_diagnosis="Recurrent gastrointestinal stromal tumour",
            course_in_hospital=("Patient with recurrent gastrointestinal stromal tumour came for 1st cycle of "
                                "targeted chemotherapy Tab Sunitinib. Relevant investigations done were normal. "
                                "Patient admitted for 1st cycle of Tab Sunitinib 25 mg 1-0-0."),
            condition_at_discharge="Satisfactory", advice_on_discharge="Tab Sunitinib as advised",
            follow_up="Review in oncology OPD for next cycle on 7/12/25"),
        signatures=SignatureBlock(department="Radiation Oncology", consultant_name="DR CONSULTANT A",
                                  received_by="Attender"),
    )


# ---------------------------------------------------------------- CASE B (real sample 2, OBG – PRIMARY)
# Gynae-oncology admission for an oral PARP-inhibitor cycle, as found in the shared OBG Word file.
def case_b() -> Case:
    old = datetime(2025, 6, 30, 9, 0)
    return Case(
        case_id="B-ovary-obg",
        patient=Patient(name="PATIENT B", age_years=59, sex=Sex.F, uhid="U-0002", ip_number="IP-0002", ward="118",
                        spouse_name="SPOUSE B", blood_group="O NEGATIVE"),
        admission=Admission(document_type=DocumentType.DISCHARGE, outcome=Outcome.DISCHARGED, department="Department of OBG",
                            unit="OBG Unit 3", unit_chief="DR UNIT CHIEF B", consultant="DR CONSULTANT B1 / DR B2 / DR B3",
                            payer=Payer.PMJAY, pmjay_beneficiary_id="PMJAY-YYYY", pmjay_package_code="MO-PKG-2",
                            date_of_admission=datetime(2025, 10, 14, 9), date_of_discharge=datetime(2025, 10, 18, 11)),
        labs=[LabPanel(panel="CBC", results=[lab("HB", 7.9, "g/dL", old), lab("RBC", 2.15, "M/cumm", old),
                                             lab("PCV", 23.8, "%", old), lab("PLT", 154, "10^3/uL", old),
                                             lab("TLC", 2.99, "10^3/uL", old)]),
              LabPanel(panel="RFT", results=[lab("UREA", 10, "mg/dL", old), lab("CREAT", 0.5, "mg/dL", old),
                                             lab("NA", 136, "mEq/L", old), lab("K", 3.8, "mEq/L", old)])],
        drug_chart=[
            # Real sample writes "T.OLAPARIB 2-0-1" and "TAB ULTRACET 1-1-1" with no strength -> left null, not guessed.
            DrugOrder(id="ip-1", phase="INPATIENT", form="TAB", name="Olaparib", frequency="2-0-1", doses_per_day=3,
                      provenance=Provenance(source=Source.TYPED, raw_text="PATIENT RECEIVED ONE CYCLE OF T.OLAPARIB 2-0-1")),
            drug("dc-1", "Rantac", 150, "mg", "1-0-0", phase="DISCHARGE", dpd=1),
            DrugOrder(id="dc-2", phase="DISCHARGE", form="TAB", name="Ultracet", frequency="1-1-1", doses_per_day=3,
                      provenance=Provenance(source=Source.TYPED, raw_text="TAB ULTRACET P/O 1-1-1 TO BE CONTINUED")),
            DrugOrder(id="dc-3", phase="DISCHARGE", form="TAB", name="Olaparib", frequency="2-0-1", doses_per_day=3,
                      start_date=date(2025, 10, 17), stop_date=date(2025, 11, 7),
                      provenance=Provenance(source=Source.TYPED, raw_text="TAB OLAPARIB 2-0-1 FROM (17/10/25-7/11/25)")),
        ],
        course=ClinicalCourse(
            provisional_diagnosis="P3L3 / K/C/O metastatic carcinoma ovary IV / S/P interval debulking surgery",
            final_diagnosis="P3L3 / K/C/O metastatic carcinoma ovary IV / S/P interval debulking surgery / Rh negative status",
            chief_complaints=("A 59 year old P3L3, S/P abdominal hysterectomy 35 years back with known case of "
                              "carcinoma ovary III C, underwent interval debulking surgery and adjuvant chemotherapy. S/"),
            history="H/o 1 pint PRBC transfusion 3 months back. No h/o iron sucrose infusion in the past.",
            past_history="K/c/o diabetes mellitus since 1 year 9 months on Tab Isryl M2 1-0-0.",
            menstrual_history="Attained menopause 10 years ago.",
            obstetric_history=ObstetricHistory(raw="P3L3", para=3, living=3, married_life_years=41),
            examination="Conscious, oriented. Pallor present. PR 88 bpm, BP 120/80 mmHg, RR 20/min. CVS S1S2 heard, RS B/L NVBS.",
            per_speculum_vaginal="Labia minora involved on right; both labia on left. Induration around urethra. Cervix not visualised.",
            per_rectal="Anal canal free",
            course_in_hospital=("A 59 year old P3L3, S/P abdominal hysterectomy 35 years back with known case of "
                                "carcinoma ovary III C, underwent interval debulking surgery and adjuvant chemothe"),
            condition_at_discharge="Satisfactory", advice_on_discharge="As below",
            follow_up="Radiation oncology OPD on 7/11/2025 for response assessment"),
        signatures=SignatureBlock(department="Department of OBG", consultant_name="DR CONSULTANT B1 / DR B2 / DR B3",
                                  unit_chief="DR UNIT CHIEF B", duty_postgraduates="DR PG1 / DR PG2 / DR PG3",
                                  prepared_by="DR PG2", other_signatories=["RADIATION ONCOLOGIST: DR RO1 / DR RO2"],
                                  received_by="Patient (summary explained)"),
    )


def clean_obg() -> Case:
    """Case B after the JR/SR fixed what the audit raised (what a passing OBG summary looks like)."""
    c = case_b()
    c.case_id = "B-obg-clean"
    d0 = datetime(2025, 10, 14, 10)
    c.labs = [LabPanel(panel="CBC", results=[lab("HB", 8.6, "g/dL", d0), lab("PLT", 168, "10^3/uL", d0), lab("TLC", 4.2, "10^3/uL", d0)]),
              LabPanel(panel="RFT", results=[lab("UREA", 14, "mg/dL", d0), lab("CREAT", 0.6, "mg/dL", d0)])]
    c.drug_chart = [
        drug("ip-1", "Olaparib", 150, "mg", "2-0-2", dpd=4, start=date(2025, 10, 17), stop=date(2025, 10, 18)),
        drug("ip-2", "Iron sucrose", 200, "mg", "OD", form="INJ", dpd=1, days=3, route="IV", start=date(2025, 10, 14)),
        drug("dc-1", "Rantac", 150, "mg", "1-0-0", phase="DISCHARGE", dpd=1),
        drug("dc-3", "Olaparib", 150, "mg", "2-0-2", phase="DISCHARGE", dpd=4, start=date(2025, 10, 19), stop=date(2025, 11, 7)),
    ]
    c.course.chief_complaints = "Known case of carcinoma ovary III C, s/p interval debulking surgery and adjuvant chemotherapy, admitted for PARP inhibitor initiation."
    c.course.course_in_hospital = ("Admitted with Hb 8.6 and pallor; received IV iron sucrose 200 mg x 3 doses. Counts reviewed by "
                                   "oncology before starting Tab Olaparib 300 mg BD on 17/10.")
    c.course.inpatient_severity_criteria = ["Symptomatic anaemia (Hb 8.6) needing IV iron and count monitoring before PARP inhibitor start"]
    return c


# ---------------------------------------------------------------- CASE C (expired filed as discharge)
def case_c() -> Case:
    return Case(
        case_id="C-death-misfiled",
        patient=Patient(name="PATIENT C", age_years=72, sex=Sex.M, uhid="U-0003"),
        admission=Admission(document_type=DocumentType.DISCHARGE, outcome=Outcome.EXPIRED, department="General Medicine",
                            consultant="DR CONSULTANT C", payer=Payer.PMJAY, pmjay_beneficiary_id="P", pmjay_package_code="M",
                            date_of_admission=datetime(2025, 9, 1, 8), date_of_discharge=datetime(2025, 9, 4, 3, 40)),
        course=ClinicalCourse(final_diagnosis="Septic shock, CAP",
                              course_in_hospital="Patient deteriorated and was shifted to MICU, intubated, expired despite resuscitation."),
        signatures=SignatureBlock(department="General Medicine", received_by="Patient attenders"),
    )


# ---------------------------------------------------------------- CASE D (Hb 6.9, WBC 33.31, nothing done)
def case_d() -> Case:
    d0 = datetime(2025, 8, 10, 9)
    return Case(
        case_id="D-critical-labs",
        patient=Patient(name="PATIENT D", age_years=48, sex=Sex.F, uhid="U-0004"),
        admission=Admission(department="General Medicine", consultant="DR D", payer=Payer.CASH, outcome=Outcome.DISCHARGED,
                            date_of_admission=d0, date_of_discharge=datetime(2025, 8, 14, 10)),
        labs=[LabPanel(panel="CBC", results=[lab("HB", 6.9, "g/dL", d0), lab("TLC", 33.31, "10^3/uL", d0)])],
        drug_chart=[drug("ip-1", "Pan", 40, "mg", "OD", form="INJ", dpd=1, route="IV")],
        course=ClinicalCourse(final_diagnosis="Anaemia under evaluation", course_in_hospital="Treated symptomatically.",
                              condition_at_discharge="Stable", advice_on_discharge="Review", follow_up="OPD 1 week"),
        signatures=SignatureBlock(department="General Medicine"),
    )


# ---------------------------------------------------------------- CASE E (X 6 DAYS on a 3-day stay)
def case_e() -> Case:
    return Case(
        case_id="E-duration",
        patient=Patient(name="PATIENT E", age_years=35, sex=Sex.M, uhid="U-0005"),
        admission=Admission(department="General Surgery", consultant="DR E", payer=Payer.TPA, tpa_name="TPA X",
                            preauth_number="PA-1", outcome=Outcome.DISCHARGED,
                            date_of_admission=datetime(2025, 7, 1, 10), date_of_discharge=datetime(2025, 7, 4, 10)),
        drug_chart=[drug("ip-1", "Augmentin", 1.2, "g", "BD", form="INJ", dpd=2, days=6, route="IV"),
                    drug("ip-2", "Atenolol", 1.2, "g", "1-0-0", dpd=1, days=3)],
        course=ClinicalCourse(final_diagnosis="Cellulitis left leg", course_in_hospital="IV antibiotics, limb elevation.",
                              procedures=["Incision and drainage"], condition_at_discharge="Improved",
                              advice_on_discharge="Oral antibiotics", follow_up="OPD 5 days"),
        signatures=SignatureBlock(department="General Surgery"),
    )


# ---------------------------------------------------------------- CLEAN (case A corrected by clinicians)
def clean() -> Case:
    c = case_a()
    c.case_id = "A-clean"
    c.signatures.department = "Department of Surgery"
    c.signatures.received_by = "Son (attendant)"
    c.drug_chart = [d for d in c.drug_chart if d.name not in ("Metformin", "Atenolol", "Sunitinib")]
    c.drug_chart.append(drug("ip-6", "Atenolol", 25, "mg", "1-0-0", dpd=1))
    c.drug_chart.append(drug("dc-1", "Sunitinib", 25, "mg", "1-0-0", phase="DISCHARGE", dpd=1,
                             start=date(2025, 11, 6), stop=date(2025, 12, 3)))
    c.course.course_in_hospital = (
        "Admitted with creatinine 3.2 mg/dL (urea 56). Metformin stopped in view of AKI on CKD; nephrology opinion taken. "
        "Started on first cycle of Tab Sunitinib after renal review.")
    c.course.inpatient_severity_criteria = ["AKI with creatinine 3.2 needing monitoring before TKI initiation"]
    return c


# ---------------------------------------------------------------- CASE F (OBG obstetric: Rh-neg LSCS)
def case_f() -> Case:
    return Case(
        case_id="F-lscs-rhneg",
        patient=Patient(name="PATIENT F", age_years=26, sex=Sex.F, uhid="U-0006", blood_group="B NEGATIVE", spouse_name="SPOUSE F"),
        admission=Admission(department="Department of OBG", consultant="DR F", payer=Payer.PMJAY, pmjay_beneficiary_id="P",
                            pmjay_package_code="SG-LSCS", outcome=Outcome.DISCHARGED,
                            date_of_admission=datetime(2025, 11, 1, 6), date_of_discharge=datetime(2025, 11, 5, 11)),
        drug_chart=[drug("ip-1", "Cefuroxime", 1.5, "g", "BD", form="INJ", dpd=2, days=3, route="IV"),
                    drug("ip-2", "Methergin", 0.2, "mg", "STAT", form="INJ", dpd=1, route="IM")],
        course=ClinicalCourse(
            final_diagnosis="G2P2L2 with previous LSCS, delivered by emergency LSCS", obstetric_history=ObstetricHistory(raw="G2P2L2", gravida=2, para=2, living=1),
            menstrual_history="LMP 03/02/2025", per_speculum_vaginal="Os closed, lochia normal",
            course_in_hospital="Emergency LSCS under spinal anaesthesia. Post-op uneventful.",
            procedures=["Emergency LSCS"], condition_at_discharge="Stable, wound healthy", advice_on_discharge="Suture removal day 7",
            follow_up="OBG OPD day 7",
            delivery=DeliveryDetails(event="LSCS", at=datetime(2025, 11, 1, 9, 40), baby_sex="F", baby_weight_kg=2.9)),
        signatures=SignatureBlock(department="Department of OBG"),
    )


# ---------------------------------------------------------------- CASE G (made up: TPA dengue stay, claim gaps + charges)
def case_g() -> Case:
    d0 = datetime(2025, 9, 10, 8)
    return Case(
        case_id="G-dengue-claim",
        patient=Patient(name="PATIENT G", age_years=54, sex=Sex.M, uhid="U-0007", ward="Medicine"),
        admission=Admission(department="General Medicine", consultant="DR G", payer=Payer.TPA, tpa_name="TPA Y",
                            preauth_number="PA-2", outcome=Outcome.DISCHARGED, admission_type="EMERGENCY",
                            date_of_admission=d0, date_of_discharge=datetime(2025, 9, 16, 11)),
        labs=[LabPanel(panel="CBC", results=[lab("HB", 13.9, "g/dL", d0), lab("PLT", 18, "10^3/uL", d0), lab("TLC", 3.1, "10^3/uL", d0)]),
              LabPanel(panel="CBC", results=[lab("PLT", 42, "10^3/uL", datetime(2025, 9, 12, 7))])],
        imaging=[ImagingStudy(modality="USG", region="Abdomen", performed_at=datetime(2025, 9, 10, 12),
                              impression="Mild ascites, gall bladder wall oedema"),
                 ImagingStudy(modality="XRAY", region="Chest", performed_at=datetime(2025, 9, 11, 9))],
        drug_chart=[drug("ip-1", "Ceftriaxone", 1, "g", "BD", form="INJ", dpd=2, days=5, route="IV", start=date(2025, 9, 10)),
                    drug("ip-2", "Normal saline", 500, "ml", "TDS", form="IVF", dpd=3, days=3, route="IV", start=date(2025, 9, 11)),
                    drug("ip-3", "Pan", 40, "mg", "OD", dpd=1, days=6)],
        course=ClinicalCourse(
            final_diagnosis="Dengue fever with thrombocytopenia ? dengue shock syndrome",
            course_in_hospital=("Admitted with fever and platelet count 18,000. Transfused 2 units SDP on 10/09. "
                                "Shifted to MICU on 11/09 for hypotension, managed with IV fluids and oxygen by mask. "
                                "Foley catheterisation done for urine output monitoring. No intubation was needed. "
                                "Shifted back to ward and improved."),
            procedures=["Foley catheterisation 11/09/2025"],
            inpatient_severity_criteria=["Platelet count 18,000 with hypotension needing ICU monitoring"],
            icu_transfers=[IcuTransfer(transferred_at=datetime(2025, 9, 11, 14), reason="Hypotension")],
            condition_at_discharge="Afebrile, haemodynamically stable", advice_on_discharge="Oral fluids, avoid NSAIDs",
            follow_up="Medicine OPD after 1 week with CBC"),
        signatures=SignatureBlock(department="General Medicine"),
    )


ALL = {"B": case_b, "B_CLEAN": clean_obg, "F": case_f,  # OBG first – primary pilot unit
       "A": case_a, "CLEAN": clean, "C": case_c, "D": case_d, "E": case_e, "G": case_g}

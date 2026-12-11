"""Strict case schema for ward discharge / death summaries.

Design rules (the anti-fabrication guardrail lives here first):
  * Every clinical value that came from capture (voice, photo, typing) is Optional.
    `None` means "not captured or unreadable", never "normal".
  * Extracted values carry `raw_text` (exactly what was read) and `needs_confirmation`.
    The engine never fills a missing value; a human must type or confirm it.
  * `extra="forbid"` everywhere so an extractor cannot smuggle in fields.
"""
from __future__ import annotations

from datetime import date, datetime
from enum import Enum
from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", validate_assignment=True)


# ---------------------------------------------------------------- enums
class DocumentType(str, Enum):
    DISCHARGE = "DISCHARGE"
    DEATH = "DEATH"
    LAMA = "LAMA"          # left against medical advice
    REFERRAL = "REFERRAL"  # transferred out


class Outcome(str, Enum):
    DISCHARGED = "DISCHARGED"
    EXPIRED = "EXPIRED"
    LAMA = "LAMA"
    REFERRED = "REFERRED"


class Payer(str, Enum):
    PMJAY = "PMJAY"      # Ayushman Bharat / state co-branded scheme
    TPA = "TPA"          # private insurance via TPA
    CGHS_ECHS = "CGHS_ECHS"
    CASH = "CASH"
    OTHER = "OTHER"


class Sex(str, Enum):
    M = "M"
    F = "F"
    OTHER = "OTHER"


class Source(str, Enum):
    VOICE = "VOICE"
    PHOTO = "PHOTO"
    TYPED = "TYPED"
    HMS_IMPORT = "HMS_IMPORT"


class Role(str, Enum):
    JR = "JR"
    SR = "SR"
    CONSULTANT = "CONSULTANT"
    SYSTEM = "SYSTEM"


# ---------------------------------------------------------------- provenance
class Provenance(Strict):
    source: Source = Source.TYPED
    raw_text: Optional[str] = Field(None, description="Verbatim text the value was read from")
    image_ref: Optional[str] = Field(None, description="Storage key of the photo / audio clip")
    confidence: Optional[float] = Field(None, ge=0, le=1)
    needs_confirmation: bool = False
    confirmed_by: Optional[str] = None
    confirmed_at: Optional[datetime] = None


# ---------------------------------------------------------------- demographics
class Patient(Strict):
    name: Optional[str] = None
    age_years: Optional[float] = Field(None, ge=0, le=120)
    sex: Optional[Sex] = None
    uhid: Optional[str] = None
    ip_number: Optional[str] = None
    ward: Optional[str] = None
    bed: Optional[str] = None
    address: Optional[str] = None
    attendant_name: Optional[str] = None
    attendant_relation: Optional[str] = None
    attendant_phone: Optional[str] = None  # never sent in WhatsApp text
    spouse_name: Optional[str] = Field(None, description="Husband's name, printed on OBG summaries")
    blood_group: Optional[str] = Field(None, description="e.g. 'O NEGATIVE'")


class Admission(Strict):
    document_type: DocumentType = DocumentType.DISCHARGE
    outcome: Optional[Outcome] = None
    department: Optional[str] = Field(None, description="Department in the document header")
    unit: Optional[str] = None
    consultant: Optional[str] = Field(None, description="Admitting consultant(s) as printed")
    unit_chief: Optional[str] = None
    payer: Optional[Payer] = None
    pmjay_beneficiary_id: Optional[str] = None
    pmjay_package_code: Optional[str] = None
    tpa_name: Optional[str] = None
    preauth_number: Optional[str] = None
    date_of_admission: Optional[datetime] = None
    date_of_discharge: Optional[datetime] = Field(None, description="DOD; for deaths = date/time of death")
    admission_type: Optional[Literal["EMERGENCY", "ELECTIVE", "DAYCARE"]] = None


# ---------------------------------------------------------------- investigations
class LabResult(Strict):
    test: str = Field(..., description="Canonical code, e.g. HB, TLC, PLT, UREA, CREAT, NA, K, TBIL, SGOT, SGPT, ALP, ALB, RBS, INR")
    value: Optional[float] = Field(None, description="null when unreadable; never guessed")
    unit: Optional[str] = None
    reference_range: Optional[str] = None
    collected_at: Optional[datetime] = None
    provenance: Provenance = Field(default_factory=Provenance)


class LabPanel(Strict):
    panel: Literal["CBC", "RFT", "LFT", "ELECTROLYTES", "COAG", "SUGAR", "OTHER"]
    results: list[LabResult] = Field(default_factory=list)


class ImagingStudy(Strict):
    modality: Literal["XRAY", "USG", "CT", "MRI", "ECHO", "ECG", "OTHER"]
    region: Optional[str] = None
    performed_at: Optional[datetime] = None
    impression: Optional[str] = None
    provenance: Provenance = Field(default_factory=Provenance)


# ---------------------------------------------------------------- drug chart
class DrugOrder(Strict):
    id: str = Field(..., description="Stable row id, e.g. 'ip-3' or 'dc-1'")
    phase: Literal["INPATIENT", "DISCHARGE"] = "INPATIENT"
    form: Optional[str] = Field(None, description="TAB, CAP, INJ, SYP, NEB, IVF, ...")
    name: Optional[str] = Field(None, description="Generic or brand as written")
    generic: Optional[str] = Field(None, description="Normalised generic, lowercase")
    dose_value: Optional[float] = None
    dose_unit: Optional[Literal["mg", "g", "mcg", "IU", "ml", "units", "mEq"]] = None
    route: Optional[str] = None
    frequency: Optional[str] = Field(None, description="As written: 1-0-1, BD, TDS, SOS ...")
    doses_per_day: Optional[float] = None
    duration_days: Optional[float] = None
    start_date: Optional[date] = None
    stop_date: Optional[date] = None
    page_ref: Optional[str] = Field(None, description="Where it appeared (page/section)")
    indication_note: Optional[str] = Field(None, description="Clinician-typed rationale only")
    provenance: Provenance = Field(default_factory=Provenance)


# ---------------------------------------------------------------- course / death
class IcuTransfer(Strict):
    transferred_at: Optional[datetime] = None
    reason: Optional[str] = None
    returned_at: Optional[datetime] = None


class CauseOfDeath(Strict):
    """WHO / MCCD Form-4 style chain."""
    immediate: Optional[str] = None
    antecedent: Optional[str] = None
    underlying: Optional[str] = None
    contributory: Optional[str] = None


class DeathDetails(Strict):
    time_of_death: Optional[datetime] = None
    cause: CauseOfDeath = Field(default_factory=CauseOfDeath)
    resuscitation_note: Optional[str] = None
    family_counseling_note: Optional[str] = None
    body_handed_over_to: Optional[str] = None
    mlc: Optional[bool] = None


class ObstetricHistory(Strict):
    raw: Optional[str] = Field(None, description="As written, e.g. 'P3L3' or 'G3P2L2A0'")
    gravida: Optional[int] = Field(None, ge=0)
    para: Optional[int] = Field(None, ge=0)
    living: Optional[int] = Field(None, ge=0)
    abortions: Optional[int] = Field(None, ge=0)
    married_life_years: Optional[float] = None
    notes: Optional[str] = None


class DeliveryDetails(Strict):
    """Only for obstetric admissions (delivery / abortion / ectopic)."""
    event: Literal["VAGINAL_DELIVERY", "LSCS", "INSTRUMENTAL", "ABORTION", "ECTOPIC", "MTP"]
    at: Optional[datetime] = None
    gestational_age_weeks: Optional[float] = None
    baby_sex: Optional[Literal["M", "F", "AMBIGUOUS"]] = None
    baby_weight_kg: Optional[float] = None
    apgar_1_5: Optional[str] = None
    indication: Optional[str] = Field(None, description="Indication for LSCS / instrumental")
    third_stage_note: Optional[str] = Field(None, description="Oxytocin / blood loss / PPH")
    anti_d_note: Optional[str] = Field(None, description="Anti-D given or reason not given (Rh-negative mothers)")


class ClinicalCourse(Strict):
    chief_complaints: Optional[str] = None
    history: Optional[str] = None
    past_history: Optional[str] = None
    personal_history: Optional[str] = None
    family_history: Optional[str] = None
    menstrual_history: Optional[str] = None
    obstetric_history: Optional[ObstetricHistory] = None
    examination: Optional[str] = Field(None, description="General + systemic examination")
    per_speculum_vaginal: Optional[str] = Field(None, description="PS/PV findings (OBG)")
    per_rectal: Optional[str] = None
    delivery: Optional[DeliveryDetails] = None
    provisional_diagnosis: Optional[str] = None
    final_diagnosis: Optional[str] = None
    comorbidities: list[str] = Field(default_factory=list)
    course_in_hospital: Optional[str] = None
    procedures: list[str] = Field(default_factory=list)
    inpatient_severity_criteria: list[str] = Field(
        default_factory=list,
        description="Clinician-documented reasons the stay needed admission (claim defence)",
    )
    condition_at_discharge: Optional[str] = None
    advice_on_discharge: Optional[str] = None
    follow_up: Optional[str] = None
    icu_transfers: list[IcuTransfer] = Field(default_factory=list)
    death: Optional[DeathDetails] = None
    provenance: Provenance = Field(default_factory=lambda: Provenance(source=Source.VOICE))


class SignatureBlock(Strict):
    department: Optional[str] = Field(None, description="Department printed in the signature block")
    jr_name: Optional[str] = None
    sr_name: Optional[str] = None
    consultant_name: Optional[str] = None
    unit_chief: Optional[str] = None
    duty_postgraduates: Optional[str] = None
    prepared_by: Optional[str] = None
    other_signatories: list[str] = Field(default_factory=list, description="e.g. 'RADIATION ONCOLOGIST: DR X'")
    received_by: Optional[str] = Field(None, description="'ISSUED TO' / 'EXPLAINED TO' line, discharge only")


# ---------------------------------------------------------------- audit
class Severity(str, Enum):
    BLOCK = "BLOCK"   # cannot be approved until resolved
    WARN = "WARN"     # SR must acknowledge
    INFO = "INFO"


class Category(str, Enum):
    SAFETY = "SAFETY"
    CLAIM = "CLAIM"
    LEGAL = "LEGAL"
    FORMAT = "FORMAT"
    DATA = "DATA"


class Evidence(Strict):
    path: str = Field(..., description="JSON path into the case, e.g. drug_chart[2].dose_value")
    value: Optional[str] = None


class Resolution(Strict):
    action: Literal["CORRECTED", "RATIONALE_DOCUMENTED", "ACKNOWLEDGED", "OVERRIDDEN"]
    note: str = Field(..., min_length=3, description="Typed by the clinician; never auto-generated")
    by: str
    role: Role
    at: datetime


class Flag(Strict):
    id: str
    rule_id: str
    severity: Severity
    category: Category
    title: str
    message: str
    evidence: list[Evidence] = Field(default_factory=list)
    suggested_action: Optional[str] = None
    source: Literal["RULE", "LLM"] = "RULE"
    resolution: Optional[Resolution] = None


class AuditEvent(Strict):
    at: datetime
    actor: str
    role: Role
    action: str
    detail: Optional[str] = None
    content_hash: Optional[str] = None


class ConsultantSignoff(Strict):
    """Consultants mostly sign on paper. The JR/SR records that the printed,
    flag-summarised copy was signed; mobile approval is an optional path."""
    method: Literal["PAPER_SIGNATURE", "MOBILE_APPROVE"]
    consultant_name: str
    signed_at: datetime
    recorded_by: str
    recorded_by_role: Role
    printed_doc_hash: str = Field(..., description="SHA-256 of the print pack the consultant signed")
    signed_copy_image_ref: Optional[str] = Field(None, description="Photo of the signed page, optional")
    consultant_comments: Optional[str] = Field(None, description="Handwritten changes transcribed by JR/SR")


class DischargeTimeline(Strict):
    """Primary product metric: decision-to-discharge turnaround (bed release).
    Stamped by the app at each step; the clinician can correct with a note."""
    discharge_decision_at: Optional[datetime] = Field(None, description="Consultant/SR says 'discharge today'")
    capture_started_at: Optional[datetime] = None
    jr_submitted_at: Optional[datetime] = None
    sr_reviewed_at: Optional[datetime] = None      # summary ready for print
    printed_at: Optional[datetime] = None
    consultant_signed_at: Optional[datetime] = None
    patient_left_at: Optional[datetime] = Field(None, description="Bed vacated (nurse/JR taps)")
    expected_discharge_date: Optional[date] = None


class Case(Strict):
    schema_version: Literal["1.0"] = "1.0"
    case_id: str
    patient: Patient = Field(default_factory=Patient)
    admission: Admission = Field(default_factory=Admission)
    labs: list[LabPanel] = Field(default_factory=list)
    imaging: list[ImagingStudy] = Field(default_factory=list)
    drug_chart: list[DrugOrder] = Field(default_factory=list)
    course: ClinicalCourse = Field(default_factory=ClinicalCourse)
    signatures: SignatureBlock = Field(default_factory=SignatureBlock)
    flags: list[Flag] = Field(default_factory=list)
    status: Literal[
        "DRAFT",               # JR capturing
        "JR_SUBMITTED",        # waiting for SR digital review
        "SR_REVIEWED",         # SR is the last digital reviewer; print pack can be generated
        "CONSULTANT_SIGNED",   # consultant signed the printed copy (recorded by JR/SR) or tapped approve
    ] = "DRAFT"
    consultant_signoff: Optional["ConsultantSignoff"] = None
    timeline: DischargeTimeline = Field(default_factory=DischargeTimeline)
    audit_trail: list[AuditEvent] = Field(default_factory=list)


def export_json_schema() -> dict:
    return Case.model_json_schema()

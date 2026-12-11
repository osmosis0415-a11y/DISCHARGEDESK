"""Capture -> structured JSON, with zero-hallucination checks enforced in code.

Three paths, cheapest and safest first:
  1. Lab PDF with a text layer  -> labpdf.parse_lab_pdf (deterministic, no AI).
  2. Photo of a lab screen/printout or the nursing drug chart -> Claude vision.
     Every value must come with the exact characters read (raw_text); the number is re-parsed
     from raw_text in code and must match, else it is set to null. All photo values arrive with
     needs_confirmation=True; the JR confirms them panel-by-panel against the photo.
  3. JR voice note -> speech-to-text (pluggable; see transcribe()) -> Claude maps the transcript
     into course fields. Each field must carry a verbatim supporting quote that is found in the
     transcript, else the field is dropped (left empty for the JR).
"""
from __future__ import annotations

import base64
import os
import re
from typing import Literal, Optional

from pydantic import BaseModel

from .formulary import normalise_generic
from .parsing import parse_duration_days, parse_frequency
from .schema import ClinicalCourse, DrugOrder, LabPanel, LabResult, Provenance, Source

MODEL = os.environ.get("DSA_LLM_MODEL", "claude-opus-5-5")

VISION_RULES = """Read the photo exactly as printed or handwritten. Rules:
- Copy each value's characters exactly into raw_text, including units and arrows.
- If a character is unclear, smudged, cut off, or you are not certain, set legible=false and value=null.
  Never estimate, round, autocorrect, or infer from clinical context or other rows.
- Do not add rows that are not visible. Do not fill missing dates.
- Patient names and ID numbers: do not output them."""


# ------------------------------------------------------------------ labs from photo
class PhotoLabRow(BaseModel):
    test_label: str
    test_code: Optional[Literal["HB", "TLC", "PLT", "RBC", "PCV", "UREA", "CREAT", "NA", "K", "CL", "TBIL",
                                "DBIL", "SGOT", "SGPT", "ALP", "ALB", "TP", "GGT", "RBS", "INR", "OTHER"]]
    raw_text: str
    value: Optional[float]
    unit: Optional[str]
    reference_range: Optional[str]
    legible: bool


class PhotoLabSheet(BaseModel):
    collected_on_raw: Optional[str]
    rows: list[PhotoLabRow]


class PhotoDrugRow(BaseModel):
    raw_text: str
    form: Optional[str]
    name: Optional[str]
    dose_value: Optional[float]
    dose_unit: Optional[Literal["mg", "g", "mcg", "IU", "ml", "units", "mEq"]]
    route: Optional[str]
    frequency_raw: Optional[str]
    duration_raw: Optional[str]
    legible: bool


class PhotoDrugChart(BaseModel):
    rows: list[PhotoDrugRow]


_NUM = re.compile(r"-?\d+(?:\.\d+)?")


def grounded_number(value: Optional[float], raw: str) -> Optional[float]:
    """Keep a number only if exactly that number appears in the verbatim text."""
    if value is None:
        return None
    nums = [float(n) for n in _NUM.findall(raw or "")]
    return value if value in nums else None


def _image_block(data: bytes, media_type: str) -> dict:
    return {"type": "image", "source": {"type": "base64", "media_type": media_type,
                                        "data": base64.b64encode(data).decode()}}


def _call(client, content, schema):
    resp = client.beta.messages.parse(
        model=MODEL, max_tokens=16000, thinking={"type": "adaptive"}, output_config={"effort": "high"},
        betas=["server-side-fallback-2026-07-01"], fallbacks="default",
        system=VISION_RULES, messages=[{"role": "user", "content": content}], output_format=schema)
    if resp.stop_reason == "refusal" or resp.parsed_output is None:
        raise RuntimeError("Extraction declined or empty; enter values manually.")
    return resp.parsed_output


def lab_rows_to_panels(sheet: PhotoLabSheet, image_ref: str) -> list[LabPanel]:
    panel_of = {"HB": "CBC", "TLC": "CBC", "PLT": "CBC", "RBC": "CBC", "PCV": "CBC", "UREA": "RFT",
                "CREAT": "RFT", "NA": "ELECTROLYTES", "K": "ELECTROLYTES", "CL": "ELECTROLYTES",
                "TBIL": "LFT", "DBIL": "LFT", "SGOT": "LFT", "SGPT": "LFT", "ALP": "LFT", "ALB": "LFT",
                "TP": "LFT", "GGT": "LFT", "RBS": "SUGAR", "INR": "COAG"}
    panels: dict[str, LabPanel] = {}
    for r in sheet.rows:
        code = r.test_code if r.test_code and r.test_code != "OTHER" else None
        value = grounded_number(r.value, r.raw_text) if r.legible else None
        res = LabResult(test=code or r.test_label.upper()[:16], value=value, unit=r.unit,
                        reference_range=r.reference_range,
                        provenance=Provenance(source=Source.PHOTO, raw_text=r.raw_text, image_ref=image_ref,
                                              needs_confirmation=True))
        panels.setdefault(panel_of.get(code or "", "OTHER"), LabPanel(panel=panel_of.get(code or "", "OTHER"))).results.append(res)
    return list(panels.values())


def extract_labs_from_photo(image: bytes, media_type: str, image_ref: str, client=None) -> list[LabPanel]:
    import anthropic
    client = client or anthropic.Anthropic()
    sheet = _call(client, [_image_block(image, media_type),
                           {"type": "text", "text": "Extract every lab result row visible in this report."}], PhotoLabSheet)
    return lab_rows_to_panels(sheet, image_ref)


def drug_rows_to_orders(chart: PhotoDrugChart, image_ref: str, phase: str = "INPATIENT") -> list[DrugOrder]:
    out = []
    for i, r in enumerate(chart.rows):
        dose = grounded_number(r.dose_value, r.raw_text) if r.legible else None
        freq, per_day = parse_frequency(r.frequency_raw)
        out.append(DrugOrder(
            id=f"{'ip' if phase == 'INPATIENT' else 'dc'}-ph{i + 1}", phase=phase, form=(r.form or "").upper() or None,
            name=r.name, generic=normalise_generic(r.name), dose_value=dose,
            dose_unit=r.dose_unit if dose is not None else None, route=r.route, frequency=freq or r.frequency_raw,
            doses_per_day=per_day, duration_days=parse_duration_days(r.duration_raw),
            provenance=Provenance(source=Source.PHOTO, raw_text=r.raw_text, image_ref=image_ref,
                                  needs_confirmation=True)))
    return out


def extract_drug_chart_from_photo(image: bytes, media_type: str, image_ref: str, client=None) -> list[DrugOrder]:
    import anthropic
    client = client or anthropic.Anthropic()
    chart = _call(client, [_image_block(image, media_type),
                           {"type": "text", "text": "Extract every medication row on this nursing drug chart."}],
                  PhotoDrugChart)
    return drug_rows_to_orders(chart, image_ref)


# ------------------------------------------------------------------ voice
def transcribe(audio: bytes, language_hint: str = "hi-en") -> str:
    """ASSUMPTION: speech-to-text is a pluggable provider (Claude does not take audio).
    Candidates for Hindi/Hinglish/Kannada-English medical dictation: AI4Bharat IndicConformer
    (self-hosted, India region), Sarvam, Google Chirp (asia-south1). To be chosen in the pilot."""
    raise NotImplementedError("Configure an India-region speech-to-text provider.")


COURSE_FIELDS = ("chief_complaints", "history", "examination", "provisional_diagnosis", "final_diagnosis",
                 "course_in_hospital", "condition_at_discharge", "advice_on_discharge", "follow_up")


class CourseField(BaseModel):
    field: Literal["chief_complaints", "history", "examination", "provisional_diagnosis", "final_diagnosis",
                   "course_in_hospital", "condition_at_discharge", "advice_on_discharge", "follow_up"]
    text: str
    supporting_quote: str


class CourseFromTranscript(BaseModel):
    fields: list[CourseField]


TRANSCRIPT_SYSTEM = """You turn a junior doctor's dictated ward note (Hindi, Hinglish or English) into \
English discharge-summary sections. Write in standard Indian clinical shorthand. Rules:
- Only include what the doctor actually said. Never add findings, vitals, values, negatives \
("no pallor") or plans that were not dictated.
- For each section give a supporting_quote copied verbatim from the transcript.
- If a section was not dictated, omit it."""


def _norm(s: str) -> str:
    return re.sub(r"\W+", " ", s.lower()).strip()


def course_from_transcript(transcript: str, audio_ref: str, client=None) -> ClinicalCourse:
    import anthropic
    client = client or anthropic.Anthropic()
    resp = client.beta.messages.parse(
        model=MODEL, max_tokens=16000, thinking={"type": "adaptive"}, output_config={"effort": "medium"},
        betas=["server-side-fallback-2026-07-01"], fallbacks="default", system=TRANSCRIPT_SYSTEM,
        messages=[{"role": "user", "content": transcript}], output_format=CourseFromTranscript)
    parsed = resp.parsed_output if resp.stop_reason != "refusal" else None
    return course_fields_to_model(parsed.fields if parsed else [], transcript, audio_ref)


def course_fields_to_model(fields: list[CourseField], transcript: str, audio_ref: str) -> ClinicalCourse:
    t = _norm(transcript)
    kept = {}
    for f in fields:
        q = _norm(f.supporting_quote)
        if len(q) >= 3 and q in t:  # quote must really be in what was said
            kept[f.field] = f.text
    return ClinicalCourse(**kept, provenance=Provenance(source=Source.VOICE, raw_text=transcript,
                                                        image_ref=audio_ref, needs_confirmation=True))

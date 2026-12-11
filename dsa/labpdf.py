"""Deterministic parser for the central lab's PDF reports (text layer, no AI).

Works on `pdftotext -layout` output of the CDLS-style report:
    *Haemoglobin - (BLOOD)      9.2 ↓     gm%     11.5 - 15.5    CELL COUNTER
Values are copied character-for-character; a row that doesn't match exactly is skipped
and reported in `unparsed` for the JR to enter by hand.
"""
from __future__ import annotations

import re
import shutil
import subprocess
from datetime import datetime
from typing import Optional

from .schema import LabPanel, LabResult, Provenance, Source

# Report label (lowercase, before " - (") -> (canonical code, panel)
TEST_MAP = {
    "haemoglobin": ("HB", "CBC"), "hemoglobin": ("HB", "CBC"), "rbc count": ("RBC", "CBC"),
    "pcv": ("PCV", "CBC"), "mcv": ("MCV", "CBC"), "mch": ("MCH", "CBC"), "mchc": ("MCHC", "CBC"),
    "rdw": ("RDW", "CBC"), "wbc count": ("TLC", "CBC"), "total leucocyte count": ("TLC", "CBC"),
    "neutrophils": ("NEUT", "CBC"), "lymphocytes": ("LYMPH", "CBC"), "eosinophils": ("EOS", "CBC"),
    "monocytes": ("MONO", "CBC"), "basophils": ("BASO", "CBC"), "platelet": ("PLT", "CBC"),
    "platelet count": ("PLT", "CBC"),
    "urea": ("UREA", "RFT"), "blood urea": ("UREA", "RFT"), "creatinine": ("CREAT", "RFT"),
    "serum creatinine": ("CREAT", "RFT"), "sodium": ("NA", "ELECTROLYTES"), "potassium": ("K", "ELECTROLYTES"),
    "chloride": ("CL", "ELECTROLYTES"),
    "total bilirubin": ("TBIL", "LFT"), "direct bilirubin": ("DBIL", "LFT"), "sgot": ("SGOT", "LFT"),
    "ast": ("SGOT", "LFT"), "sgpt": ("SGPT", "LFT"), "alt": ("SGPT", "LFT"),
    "alkaline phosphatase": ("ALP", "LFT"), "total protein": ("TP", "LFT"), "albumin": ("ALB", "LFT"),
    "globulin": ("GLOB", "LFT"), "ggt": ("GGT", "LFT"),
    "random blood sugar": ("RBS", "SUGAR"), "rbs": ("RBS", "SUGAR"), "pt inr": ("INR", "COAG"), "inr": ("INR", "COAG"),
}

ROW = re.compile(
    r"^\s*\*?(?P<label>[A-Za-z][A-Za-z0-9 .\-/]*?)\s*-\s*\((?P<spec>[A-Z ]+)\)\s{2,}"
    r"(?P<value>-?\d+(?:\.\d+)?)\s*(?P<flag>[↑↓HL])?(?:\s{2,}(?P<rest>.*))?$"
)
RANGE = re.compile(r"(\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?|[Uu]pto\s*\d+(?:\.\d+)?)")
COLLECTED = re.compile(r"Collected on\s*:\s*(\d{2})-(\d{2})-(\d{4})\s*/\s*(\d{2}):(\d{2})")


def pdf_to_text(path: str) -> str:
    if shutil.which("pdftotext"):
        return subprocess.run(["pdftotext", "-layout", path, "-"], capture_output=True, text=True, check=False).stdout
    from pypdf import PdfReader  # fallback
    return "\n".join(p.extract_text(extraction_mode="layout") or "" for p in PdfReader(path).pages)


def parse_lab_text(text: str, image_ref: Optional[str] = None) -> tuple[list[LabPanel], list[str], Optional[datetime]]:
    collected = None
    m = COLLECTED.search(text)
    if m:
        d, mo, y, hh, mm = map(int, m.groups())
        collected = datetime(y, mo, d, hh, mm)
    panels: dict[str, LabPanel] = {}
    unparsed: list[str] = []
    seen: set[str] = set()
    for line in text.splitlines():
        if "- (" not in line:
            continue
        r = ROW.match(line)
        label = (r.group("label") if r else line.split("- (")[0]).strip(" *").lower()
        code_panel = TEST_MAP.get(label)
        if not r or not code_panel:
            if code_panel or re.search(r"\d", line):
                unparsed.append(line.strip())
            continue
        code, panel = code_panel
        if code in seen:  # page-2 header repeats; keep first occurrence
            continue
        seen.add(code)
        rest = r.group("rest") or ""
        rm = RANGE.search(rest)
        unit = (rest[:rm.start()] if rm else rest.split("  ")[0]).strip() or None
        res = LabResult(
            test=code, value=float(r.group("value")), unit=unit,
            reference_range=rm.group(0).strip() if rm else None, collected_at=collected,
            provenance=Provenance(source=Source.HMS_IMPORT, raw_text=line.strip(), image_ref=image_ref,
                                  confidence=1.0, needs_confirmation=False))
        panels.setdefault(panel, LabPanel(panel=panel)).results.append(res)
    return list(panels.values()), unparsed, collected


def parse_lab_pdf(path: str) -> tuple[list[LabPanel], list[str], Optional[datetime]]:
    return parse_lab_text(pdf_to_text(path), image_ref=path)

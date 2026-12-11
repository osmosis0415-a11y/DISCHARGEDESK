"""Deterministic parsers for drug lines and units. Unparseable -> None, never a guess."""
from __future__ import annotations

import re
from typing import Optional

from .formulary import normalise_generic

FREQ_WORDS = {
    "OD": 1, "HS": 1, "QHS": 1, "STAT": 1, "ONCE": 1, "QD": 1,
    "BD": 2, "BID": 2, "Q12H": 2,
    "TDS": 3, "TID": 3, "Q8H": 3,
    "QID": 4, "Q6H": 4,
    "Q4H": 6,
}

_UNIT_MAP = {"mg": "mg", "gm": "g", "g": "g", "gram": "g", "grams": "g", "mcg": "mcg", "µg": "mcg",
             "iu": "IU", "u": "units", "units": "units", "ml": "ml", "meq": "mEq"}

DRUG_LINE = re.compile(
    r"^\s*(?P<form>tab|cap|inj|syp|susp|neb|ivf)\.?\s+"
    r"(?P<name>[a-z][a-z0-9\- ]*?)\s+"
    r"(?:(?:p/?o|iv|im|sc|s/c|oral)\.?\s+)?"
    r"(?P<dose>\d+(?:\.\d+)?)\s*(?P<unit>mg|gm|g|grams?|mcg|µg|iu|units|u|ml|meq)\b"
    r"(?P<rest>.*)$",
    re.I,
)
PATTERN_FREQ = re.compile(r"\b(\d(?:\.\d)?)\s*-\s*(\d(?:\.\d)?)\s*-\s*(\d(?:\.\d)?)(?:\s*-\s*(\d(?:\.\d)?))?\b")
DURATION = re.compile(r"[x×*]\s*(\d+)\s*(day|days|d|week|weeks|wk)\b", re.I)


def to_mg(value: Optional[float], unit: Optional[str]) -> Optional[float]:
    if value is None or unit is None:
        return None
    return {"mg": value, "g": value * 1000, "mcg": value / 1000}.get(unit)


def parse_frequency(text: str | None) -> tuple[Optional[str], Optional[float]]:
    if not text:
        return None, None
    m = PATTERN_FREQ.search(text)
    if m:
        parts = [float(p) for p in m.groups() if p is not None]
        # 1-0-1 = number of tablets per slot. Sum = units/day.
        return m.group(0).replace(" ", ""), sum(parts)
    for word, n in FREQ_WORDS.items():
        if re.search(rf"\b{word}\b", text, re.I):
            return word, float(n)
    if re.search(r"\bSOS\b|\bPRN\b", text, re.I):
        return "SOS", None
    return None, None


def parse_duration_days(text: str | None) -> Optional[float]:
    if not text:
        return None
    m = DURATION.search(text)
    if not m:
        return None
    n = float(m.group(1))
    return n * 7 if m.group(2).lower().startswith("w") else n


def parse_drug_line(line: str) -> dict:
    """Parse e.g. 'Tab Atenolol 1.2 GM 1-0-0 X 6 DAYS'. Fields it cannot read stay None."""
    out: dict = {"raw": line, "form": None, "name": None, "generic": None, "dose_value": None,
                 "dose_unit": None, "frequency": None, "doses_per_day": None, "duration_days": None}
    m = DRUG_LINE.match(line)
    if not m:
        return out
    out["form"] = m.group("form").upper()
    out["name"] = m.group("name").strip()
    out["generic"] = normalise_generic(out["name"])
    out["dose_value"] = float(m.group("dose"))
    out["dose_unit"] = _UNIT_MAP.get(m.group("unit").lower())
    rest = m.group("rest")
    out["frequency"], out["doses_per_day"] = parse_frequency(rest)
    out["duration_days"] = parse_duration_days(rest)
    return out

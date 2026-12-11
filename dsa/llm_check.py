"""R15: optional Claude clinical cross-check.

Claude reads the de-identified case JSON and may raise *additional* advisory flags
(drug-drug interactions, drug-lab issues outside the formulary table, unaddressed findings).
Hard limits enforced in code, not just in the prompt:
  * Claude never edits the case and its output never enters the summary.
  * Every flag must cite JSON paths that exist in the case and quote their actual values;
    flags with unverifiable evidence are dropped.
  * Severity is capped at WARN, so an LLM finding can never be the only reason a summary is blocked,
    and can never clear a deterministic BLOCK.
  * Patient identifiers are stripped before the call (DPDP).
"""
from __future__ import annotations

import json
import os
import re
from typing import Any, Literal, Optional

from pydantic import BaseModel

from .rules import make_flag
from .schema import Case, Category, Evidence, Flag, Severity

MODEL = os.environ.get("DSA_LLM_MODEL", "claude-opus-5-5")

SYSTEM = """You are a clinical pharmacist and claims auditor reviewing an Indian hospital ward \
discharge/death summary that has ALREADY been checked by deterministic rules (dose ceilings, renal \
dosing for listed drugs, critical labs, date math, PM-JAY necessity). Your job is to find additional, \
clinically important problems those rules may miss: drug-drug interactions, drug-disease or drug-lab \
conflicts, findings with no documented plan, internally inconsistent statements.

Rules:
- Use only facts present in the JSON. Never infer or invent vitals, values, notes or events.
- For every finding cite one or more JSON paths (e.g. drug_chart[3].dose_value, labs[0].results[2].value, \
course.course_in_hospital) and quote the exact value at that path.
- Do not repeat findings listed in already_flagged.
- Do not suggest wording to put in the summary. Suggest what the clinician should check or document.
- If there is nothing important, return an empty list."""


class LlmEvidence(BaseModel):
    path: str
    quoted_value: str


class LlmFinding(BaseModel):
    title: str
    message: str
    category: Literal["SAFETY", "CLAIM", "LEGAL"]
    severity: Literal["WARN", "INFO"]
    evidence: list[LlmEvidence]
    suggested_action: Optional[str] = None


class LlmFindings(BaseModel):
    findings: list[LlmFinding]


PII_FIELDS = ("name", "uhid", "ip_number", "address", "attendant_name", "attendant_phone", "bed")


def deidentify(case: Case) -> dict:
    d = case.model_dump(mode="json", exclude={"flags", "audit_trail", "consultant_signoff"})
    for f in PII_FIELDS:
        d["patient"].pop(f, None)
    d["admission"].pop("pmjay_beneficiary_id", None)
    d["admission"].pop("preauth_number", None)
    d["signatures"] = {"department": d["signatures"].get("department")}
    return d


_TOKEN = re.compile(r"([a-z_]+)|\[(\d+)\]")


def resolve(doc: Any, path: str) -> Any:
    cur = doc
    for name, idx in _TOKEN.findall(path):
        if name:
            if not isinstance(cur, dict) or name not in cur:
                raise KeyError(path)
            cur = cur[name]
        else:
            i = int(idx)
            if not isinstance(cur, list) or i >= len(cur):
                raise KeyError(path)
            cur = cur[i]
    return cur


def _norm(x: Any) -> str:
    return re.sub(r"\s+", " ", str(x)).strip().lower()


def validate_findings(case_doc: dict, findings: list[LlmFinding]) -> list[Flag]:
    flags = []
    for f in findings:
        ev, ok = [], bool(f.evidence)
        for e in f.evidence:
            try:
                actual = resolve(case_doc, e.path)
            except KeyError:
                ok = False
                break
            # The quote must actually appear at that path (substring for text, exact for numbers).
            if isinstance(actual, (int, float)):
                try:
                    ok = float(e.quoted_value.split()[0]) == float(actual)
                except ValueError:
                    ok = False
            else:
                ok = _norm(e.quoted_value) in _norm(json.dumps(actual) if not isinstance(actual, str) else actual)
            if not ok:
                break
            ev.append(Evidence(path=e.path, value=e.quoted_value))
        if not ok:
            continue  # unverifiable -> dropped, never shown
        sev = Severity.WARN if f.severity == "WARN" else Severity.INFO
        flag = make_flag("R15", sev, Category(f.category), f.title, f.message, ev, f.suggested_action,
                         key=f.title.lower())
        flag.source = "LLM"
        flags.append(flag)
    return flags


def llm_cross_check(case: Case, already: list[Flag], client=None) -> list[Flag]:
    import anthropic

    client = client or anthropic.Anthropic()
    doc = deidentify(case)
    payload = {"case": doc, "already_flagged": [f"{f.rule_id}: {f.title}" for f in already]}
    resp = client.beta.messages.parse(
        model=MODEL,
        max_tokens=16000,
        thinking={"type": "adaptive"},
        output_config={"effort": "high"},
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
        system=SYSTEM,
        messages=[{"role": "user", "content": json.dumps(payload, ensure_ascii=False)}],
        output_format=LlmFindings,
    )
    if resp.stop_reason == "refusal" or resp.parsed_output is None:
        return []
    return validate_findings(doc, resp.parsed_output.findings)

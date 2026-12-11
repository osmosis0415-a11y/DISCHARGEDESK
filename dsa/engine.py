"""Audit orchestration + workflow gates.

Workflow (consultants sign on paper):
  DRAFT --JR submit--> JR_SUBMITTED --SR resolves all BLOCKs, acks WARNs--> SR_REVIEWED
  --print pack generated, consultant signs paper, JR/SR records it--> CONSULTANT_SIGNED
  (optional: consultant taps approve on mobile instead of paper)
"""
from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime, timezone
from typing import Optional

from .rules import make_flag, run_deterministic
from .schema import (AuditEvent, Case, Category, ConsultantSignoff, Flag, Resolution, Role, Severity)


def now() -> datetime:
    return datetime.now(timezone.utc)


def content_hash(case: Case) -> str:
    body = case.model_dump(mode="json", exclude={"flags", "audit_trail", "status", "consultant_signoff"})
    return hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()


def log(case: Case, actor: str, role: Role, action: str, detail: Optional[str] = None) -> None:
    case.audit_trail.append(AuditEvent(at=now(), actor=actor, role=role, action=action, detail=detail,
                                       content_hash=content_hash(case)))


def audit(case: Case, use_llm: Optional[bool] = None, llm_client=None) -> list[Flag]:
    """Re-run all rules. Resolutions carry over to flags with the same stable id."""
    prior = {f.id: f.resolution for f in case.flags if f.resolution}
    flags = run_deterministic(case)
    if use_llm is None:
        use_llm = bool(os.environ.get("ANTHROPIC_API_KEY")) and os.environ.get("DSA_LLM", "1") == "1"
    if use_llm:
        try:
            from .llm_check import llm_cross_check
            flags += llm_cross_check(case, flags, client=llm_client)
        except Exception as e:  # LLM is advisory; failure must never block or pass a case
            flags.append(make_flag("R15", Severity.INFO, Category.DATA, "AI cross-check unavailable",
                                   f"Deterministic rules ran; AI cross-check failed: {type(e).__name__}."))
    else:
        flags.append(make_flag("R15", Severity.INFO, Category.DATA, "AI cross-check not run",
                               "Deterministic rules ran. AI cross-check is disabled."))
    for f in flags:
        if f.id in prior:
            f.resolution = prior[f.id]
    order = {Severity.BLOCK: 0, Severity.WARN: 1, Severity.INFO: 2}
    flags.sort(key=lambda f: (order[f.severity], f.rule_id))
    case.flags = flags
    log(case, "system", Role.SYSTEM, "AUDIT",
        f"{sum(f.severity == Severity.BLOCK for f in flags)} block / {sum(f.severity == Severity.WARN for f in flags)} warn")
    return flags


class WorkflowError(Exception):
    pass


def resolve_flag(case: Case, flag_id: str, action: str, note: str, by: str, role: Role) -> Flag:
    flag = next((f for f in case.flags if f.id == flag_id), None)
    if not flag:
        raise WorkflowError(f"No flag {flag_id}")
    if flag.severity == Severity.BLOCK and action == "ACKNOWLEDGED":
        raise WorkflowError("A BLOCK flag needs a correction or a documented rationale, not just an acknowledgement.")
    if action == "OVERRIDDEN" and role not in (Role.SR, Role.CONSULTANT):
        raise WorkflowError("Only SR or consultant can override.")
    flag.resolution = Resolution(action=action, note=note, by=by, role=role, at=now())
    log(case, by, role, "RESOLVE_FLAG", f"{flag.id} {action}: {note}")
    return flag


def open_blockers(case: Case) -> list[Flag]:
    return [f for f in case.flags if f.severity == Severity.BLOCK and not f.resolution]


def open_warnings(case: Case) -> list[Flag]:
    return [f for f in case.flags if f.severity == Severity.WARN and not f.resolution]


def submit_jr(case: Case, by: str) -> None:
    audit(case)
    case.status = "JR_SUBMITTED"
    case.timeline.jr_submitted_at = now()
    log(case, by, Role.JR, "SUBMIT")


def sr_complete(case: Case, by: str) -> None:
    """SR is the last digital reviewer. Re-audits first so edits made during review are checked."""
    audit(case)
    if open_blockers(case) or open_warnings(case):
        raise WorkflowError(f"{len(open_blockers(case))} blocking and {len(open_warnings(case))} warning flags still open.")
    case.status = "SR_REVIEWED"
    case.timeline.sr_reviewed_at = now()
    log(case, by, Role.SR, "SR_REVIEW_COMPLETE")


def record_signoff(case: Case, *, method: str, consultant_name: str, recorded_by: str, role: Role,
                   printed_doc_hash: str, signed_at: Optional[datetime] = None,
                   image_ref: Optional[str] = None, comments: Optional[str] = None) -> None:
    if case.status != "SR_REVIEWED":
        raise WorkflowError("Consultant sign-off can only be recorded after SR review is complete.")
    if method == "PAPER_SIGNATURE" and role not in (Role.JR, Role.SR):
        raise WorkflowError("Paper sign-off is recorded by the JR or SR.")
    if method == "MOBILE_APPROVE" and role != Role.CONSULTANT:
        raise WorkflowError("Mobile approval must come from the consultant's own login.")
    case.consultant_signoff = ConsultantSignoff(
        method=method, consultant_name=consultant_name, signed_at=signed_at or now(),
        recorded_by=recorded_by, recorded_by_role=role, printed_doc_hash=printed_doc_hash,
        signed_copy_image_ref=image_ref, consultant_comments=comments)
    case.status = "CONSULTANT_SIGNED"
    case.timeline.consultant_signed_at = case.consultant_signoff.signed_at
    log(case, recorded_by, role, "CONSULTANT_SIGNOFF", f"{method} by {consultant_name}")


def mark_discharge_decision(case: Case, by: str, role: Role, at: Optional[datetime] = None) -> None:
    case.timeline.discharge_decision_at = at or now()
    log(case, by, role, "DISCHARGE_DECISION")


def mark_patient_left(case: Case, by: str, role: Role, at: Optional[datetime] = None) -> None:
    case.timeline.patient_left_at = at or now()
    log(case, by, role, "BED_VACATED")


def turnaround(case: Case) -> dict:
    """Minutes between steps, from the discharge decision. None where a step isn't stamped yet."""
    t = case.timeline
    start = t.discharge_decision_at

    def mins(x):
        return round((x - start).total_seconds() / 60) if (start and x) else None
    return {"to_jr_submit": mins(t.jr_submitted_at), "to_summary_ready": mins(t.sr_reviewed_at),
            "to_consultant_signed": mins(t.consultant_signed_at), "to_bed_vacated": mins(t.patient_left_at)}

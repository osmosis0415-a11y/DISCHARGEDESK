"""FastAPI backend for the shadow-pilot PWA.

PILOT ASSUMPTIONS (to replace before live data):
  * Auth is a stub: X-User / X-Role headers. Live: phone OTP + role-based access.
  * Storage is JSON files in DSA_DATA_DIR. Live: encrypted Postgres + object store in an
    India region (Mumbai), with raw audio/photos auto-purged after 30 days.
  * No patient identifiers ever go into WhatsApp text; only links to this app.
"""
from __future__ import annotations

import json
import os
import re
import threading
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, Header, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import engine
from .charges import charge_list, charges_csv
from .docx_gen import HospitalProfile, NotReadyError, build_print_pack, build_summary, doc_hash, to_bytes
from .labpdf import parse_lab_pdf
from .parsing import parse_drug_line
from .rules import RULE_CATALOG
from .schema import Case, ClinicalCourse, DrugOrder, Provenance, Role, Severity, Source

DATA = Path(os.environ.get("DSA_DATA_DIR", "./data"))
UPLOADS = DATA / "uploads"
CASES = DATA / "cases"
for d in (UPLOADS, CASES):
    d.mkdir(parents=True, exist_ok=True)
PWA_DIR = Path(__file__).resolve().parent.parent / "pwa"
PROFILE = HospitalProfile(letterhead_spacer_cm=float(os.environ.get("DSA_LETTERHEAD_CM", "2.5")),
                          emergency_contact=os.environ.get("DSA_EMERGENCY_CONTACT"))
_lock = threading.Lock()

app = FastAPI(title="Discharge Safety Audit – pilot")


# ------------------------------------------------------------------ storage
def load(case_id: str) -> Case:
    if not re.fullmatch(r"[A-Za-z0-9_\-]+", case_id):
        raise HTTPException(400, "bad id")
    f = CASES / f"{case_id}.json"
    if not f.exists():
        raise HTTPException(404, "case not found")
    return Case.model_validate_json(f.read_text())


def save(case: Case) -> Case:
    with _lock:
        (CASES / f"{case.case_id}.json").write_text(case.model_dump_json(indent=1))
    return case


def who(x_user: Optional[str], x_role: Optional[str]) -> tuple[str, Role]:
    try:
        return (x_user or "anonymous"), Role(x_role or "JR")
    except ValueError:
        raise HTTPException(400, "X-Role must be JR, SR or CONSULTANT")


@app.exception_handler(engine.WorkflowError)
async def wf_error(_: Request, e: engine.WorkflowError):
    return JSONResponse({"detail": str(e)}, status_code=409)


# ------------------------------------------------------------------ board
@app.get("/api/board")
def board():
    out = []
    for f in sorted(CASES.glob("*.json")):
        c = Case.model_validate_json(f.read_text())
        if c.timeline.patient_left_at:
            continue
        start = c.timeline.discharge_decision_at
        out.append({
            "case_id": c.case_id, "name": c.patient.name, "ward": c.patient.ward, "bed": c.patient.bed,
            "uhid": c.patient.uhid, "ip_number": c.patient.ip_number,
            "department": c.admission.department, "doc_type": c.admission.document_type.value,
            "payer": c.admission.payer.value if c.admission.payer else None, "status": c.status,
            "decision_at": start.isoformat() if start else None,
            "open_blocks": len(engine.open_blockers(c)), "open_warns": len(engine.open_warnings(c)),
            "turnaround": engine.turnaround(c),
        })
    out.sort(key=lambda r: r["decision_at"] or "9999")
    return out


@app.get("/api/rules")
def rules():
    return [{"id": i, "title": t} for i, t in RULE_CATALOG]


@app.get("/api/schema")
def schema():
    return Case.model_json_schema()


# ------------------------------------------------------------------ case CRUD
@app.post("/api/cases")
def create(case: dict, x_user: str = Header(None), x_role: str = Header(None)):
    case.setdefault("case_id", uuid.uuid4().hex[:10])
    c = Case.model_validate(case)
    u, r = who(x_user, x_role)
    c.timeline.capture_started_at = engine.now()
    engine.log(c, u, r, "CREATE")
    return save(c)


@app.get("/api/cases/{case_id}")
def get(case_id: str):
    return load(case_id)


@app.put("/api/cases/{case_id}")
def update(case_id: str, body: dict, x_user: str = Header(None), x_role: str = Header(None)):
    old = load(case_id)
    if old.status == "CONSULTANT_SIGNED":
        raise HTTPException(409, "Signed case is locked. Reopen via SR.")
    body = {**body, "case_id": case_id, "flags": [f.model_dump(mode="json") for f in old.flags],
            "audit_trail": [e.model_dump(mode="json") for e in old.audit_trail],
            "status": old.status, "timeline": old.timeline.model_dump(mode="json"),
            "consultant_signoff": None}
    c = Case.model_validate(body)
    u, r = who(x_user, x_role)
    engine.log(c, u, r, "EDIT")
    if c.status != "DRAFT":
        engine.audit(c)  # any edit after submission is re-checked
        if c.status == "SR_REVIEWED" and (engine.open_blockers(c) or engine.open_warnings(c)):
            c.status = "JR_SUBMITTED"
    return save(c)


@app.post("/api/cases/{case_id}/decision")
def decision(case_id: str, x_user: str = Header(None), x_role: str = Header(None)):
    c = load(case_id)
    engine.mark_discharge_decision(c, *who(x_user, x_role))
    return save(c)


# ------------------------------------------------------------------ capture
def _store(upload: UploadFile, data: bytes) -> str:
    ext = Path(upload.filename or "").suffix.lower()[:6] or ".bin"
    key = f"{uuid.uuid4().hex}{ext}"
    (UPLOADS / key).write_bytes(data)
    return key


@app.post("/api/cases/{case_id}/labs/pdf")
async def labs_pdf(case_id: str, file: UploadFile = File(...)):
    c = load(case_id)
    data = await file.read()
    key = _store(file, data)
    panels, unparsed, collected = parse_lab_pdf(str(UPLOADS / key))
    c.labs.extend(panels)
    save(c)
    return {"added": sum(len(p.results) for p in panels), "unparsed_lines": unparsed,
            "collected_at": collected, "case": c}


@app.post("/api/cases/{case_id}/labs/photo")
async def labs_photo(case_id: str, file: UploadFile = File(...)):
    c = load(case_id)
    data = await file.read()
    key = _store(file, data)
    try:
        from .extract import extract_labs_from_photo
        panels = extract_labs_from_photo(data, file.content_type or "image/jpeg", key)
    except Exception as e:
        raise HTTPException(503, f"Photo extraction unavailable ({type(e).__name__}). Photo saved; type values manually.")
    c.labs.extend(panels)
    return save(c)


@app.post("/api/cases/{case_id}/drugs/photo")
async def drugs_photo(case_id: str, file: UploadFile = File(...)):
    c = load(case_id)
    data = await file.read()
    key = _store(file, data)
    try:
        from .extract import extract_drug_chart_from_photo
        rows = extract_drug_chart_from_photo(data, file.content_type or "image/jpeg", key)
    except Exception as e:
        raise HTTPException(503, f"Photo extraction unavailable ({type(e).__name__}). Photo saved; type drugs manually.")
    c.drug_chart.extend(rows)
    return save(c)


class DrugText(BaseModel):
    lines: str
    phase: str = "INPATIENT"


@app.post("/api/cases/{case_id}/drugs/text")
def drugs_text(case_id: str, body: DrugText):
    """JR types or pastes drug lines; parsed deterministically. Unparsed parts stay null."""
    c = load(case_id)
    n = len(c.drug_chart)
    for i, line in enumerate(l for l in body.lines.splitlines() if l.strip()):
        p = parse_drug_line(line)
        c.drug_chart.append(DrugOrder(
            id=f"{'ip' if body.phase == 'INPATIENT' else 'dc'}-t{n + i + 1}", phase=body.phase, form=p["form"],
            name=p["name"] or line.strip()[:60], generic=p["generic"], dose_value=p["dose_value"],
            dose_unit=p["dose_unit"], frequency=p["frequency"], doses_per_day=p["doses_per_day"],
            duration_days=p["duration_days"],
            provenance=Provenance(source=Source.TYPED, raw_text=line.strip(),
                                  needs_confirmation=p["dose_value"] is None)))
    return save(c)


class Transcript(BaseModel):
    text: str


@app.post("/api/cases/{case_id}/voice/transcript")
def voice_transcript(case_id: str, body: Transcript):
    c = load(case_id)
    try:
        from .extract import course_from_transcript
        course = course_from_transcript(body.text, "typed-transcript")
    except Exception as e:
        raise HTTPException(503, f"Structuring unavailable ({type(e).__name__}). Fill sections manually.")
    merged = c.course.model_dump()
    for k, v in course.model_dump(exclude={"provenance"}).items():
        if v and not merged.get(k):
            merged[k] = v  # never overwrite what the JR already typed
    merged["provenance"] = course.provenance
    c.course = ClinicalCourse.model_validate(merged)
    return save(c)


@app.post("/api/cases/{case_id}/voice/audio")
async def voice_audio(case_id: str, file: UploadFile = File(...)):
    load(case_id)
    key = _store(file, await file.read())
    return {"audio_ref": key, "detail": "Audio saved. Speech-to-text provider not configured in pilot; "
                                        "type or paste the transcript."}


class Confirm(BaseModel):
    paths: list[str]


@app.post("/api/cases/{case_id}/confirm")
def confirm(case_id: str, body: Confirm, x_user: str = Header(None), x_role: str = Header(None)):
    """JR confirms extracted values against the photo. Null values cannot be 'confirmed' – type them first."""
    c = load(case_id)
    u, r = who(x_user, x_role)
    done, refused = [], []
    for path in body.paths:
        m = re.fullmatch(r"labs\[(\d+)\]\.results\[(\d+)\]|drug_chart\[(\d+)\]|imaging\[(\d+)\]|course", path)
        if not m:
            refused.append(path)
            continue
        if m.group(1) is not None:
            obj = c.labs[int(m.group(1))].results[int(m.group(2))]
            if obj.value is None:
                refused.append(path)
                continue
        elif m.group(3) is not None:
            obj = c.drug_chart[int(m.group(3))]
            if obj.dose_value is None and (obj.frequency or "").upper() != "SOS":
                refused.append(path)
                continue
        elif m.group(4) is not None:
            obj = c.imaging[int(m.group(4))]
        else:
            obj = c.course
        obj.provenance.confirmed_by, obj.provenance.confirmed_at = u, engine.now()
        obj.provenance.needs_confirmation = False
        done.append(path)
    engine.log(c, u, r, "CONFIRM", f"{len(done)} confirmed")
    save(c)
    return {"confirmed": done, "refused": refused, "case": c}


# ------------------------------------------------------------------ audit / review
@app.post("/api/cases/{case_id}/audit")
def run_audit(case_id: str, llm: bool = False):
    c = load(case_id)
    engine.audit(c, use_llm=llm or None)
    return save(c)


@app.post("/api/cases/{case_id}/submit")
def submit(case_id: str, x_user: str = Header(None)):
    c = load(case_id)
    engine.submit_jr(c, x_user or "jr")
    return save(c)


class ResolveBody(BaseModel):
    action: str
    note: str


@app.post("/api/cases/{case_id}/flags/{flag_id}/resolve")
def resolve(case_id: str, flag_id: str, body: ResolveBody, x_user: str = Header(None), x_role: str = Header(None)):
    c = load(case_id)
    u, r = who(x_user, x_role)
    engine.resolve_flag(c, flag_id, body.action, body.note, u, r)
    return save(c)


@app.post("/api/cases/{case_id}/sr-complete")
def sr_done(case_id: str, x_user: str = Header(None), x_role: str = Header(None)):
    c = load(case_id)
    u, r = who(x_user, x_role)
    if r not in (Role.SR, Role.CONSULTANT):
        raise HTTPException(403, "SR review must be completed by an SR")
    engine.sr_complete(c, u)
    return save(c)


# ------------------------------------------------------------------ documents
@app.get("/api/cases/{case_id}/docx")
def docx(case_id: str, kind: str = "pack"):
    c = load(case_id)
    try:
        if kind == "upload":
            data = to_bytes(build_summary(c, PROFILE))
        elif kind == "draft":
            data = to_bytes(build_summary(c, PROFILE, draft=True))
        else:
            data = to_bytes(build_print_pack(c, PROFILE))
            if c.status == "SR_REVIEWED":
                c.timeline.printed_at = c.timeline.printed_at or engine.now()
                engine.log(c, "system", Role.SYSTEM, "PRINT_PACK", doc_hash(data))
                save(c)
    except NotReadyError as e:
        raise HTTPException(409, str(e))
    kind_name = {"upload": "summary", "draft": "DRAFT", "pack": "print-pack"}.get(kind, kind)
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    headers={"Content-Disposition": f'attachment; filename="{c.case_id}-{kind_name}.docx"',
                             "X-Doc-Hash": doc_hash(data)})


@app.get("/api/cases/{case_id}/charges")
def charges(case_id: str, format: str = "json"):
    """Charge-capture list for billing, plus the claim gaps the audit raised (CLAIM-category flags)."""
    c = load(case_id)
    if format == "csv":
        return Response(charges_csv(c), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="{c.case_id}-charges.csv"'})
    gaps = [f.model_dump(mode="json") for f in c.flags if f.category.value == "CLAIM"]
    return {"case_id": c.case_id, "payer": c.admission.payer.value if c.admission.payer else None,
            "rows": charge_list(c), "claim_gaps": gaps}


class SignoffBody(BaseModel):
    method: str = "PAPER_SIGNATURE"
    consultant_name: str
    signed_at: Optional[datetime] = None
    comments: Optional[str] = None


@app.post("/api/cases/{case_id}/signoff")
def signoff(case_id: str, body: SignoffBody, x_user: str = Header(None), x_role: str = Header(None)):
    c = load(case_id)
    u, r = who(x_user, x_role)
    pack_hash = next((e.detail for e in reversed(c.audit_trail) if e.action == "PRINT_PACK"), None)
    if body.method == "PAPER_SIGNATURE" and not pack_hash:
        raise HTTPException(409, "Print the sign-off pack first.")
    engine.record_signoff(c, method=body.method, consultant_name=body.consultant_name, recorded_by=u, role=r,
                          printed_doc_hash=pack_hash or "mobile", signed_at=body.signed_at, comments=body.comments)
    return save(c)


@app.post("/api/cases/{case_id}/left")
def left(case_id: str, x_user: str = Header(None), x_role: str = Header(None)):
    c = load(case_id)
    engine.mark_patient_left(c, *who(x_user, x_role))
    return save(c)


# ------------------------------------------------------------------ demo seed + PWA
def seed_demo():
    from tests.fixtures.cases import ALL
    base = engine.now()
    for i, (k, f) in enumerate(ALL.items()):
        if (CASES / f"{f().case_id}.json").exists():
            continue
        c = f()
        c.patient.bed = f"{i + 1:02d}"
        c.timeline.discharge_decision_at = base - timedelta(minutes=35 * (i + 1))
        if k != "CLEAN":
            engine.submit_jr(c, "demo-jr")
        save(c)


if os.environ.get("DSA_DEMO") == "1":
    seed_demo()

if PWA_DIR.exists():
    @app.get("/")
    def index():
        return FileResponse(PWA_DIR / "index.html")

    app.mount("/", StaticFiles(directory=PWA_DIR), name="pwa")

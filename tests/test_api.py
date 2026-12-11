"""End-to-end through the HTTP API: OBG case from JR capture to bed vacated."""
import os
import tempfile

os.environ["DSA_DATA_DIR"] = tempfile.mkdtemp()
os.environ.pop("ANTHROPIC_API_KEY", None)

from fastapi.testclient import TestClient  # noqa: E402

from dsa.api import app  # noqa: E402
from tests.fixtures.cases import ALL  # noqa: E402

JR = {"X-User": "jr1", "X-Role": "JR"}
SR = {"X-User": "sr1", "X-Role": "SR"}
cl = TestClient(app)


def test_obg_flow_end_to_end():
    body = ALL["B"]().model_dump(mode="json")
    body["case_id"] = "api-obg"
    assert cl.post("/api/cases", json=body, headers=JR).status_code == 200
    cl.post("/api/cases/api-obg/decision", headers=SR)
    r = cl.post("/api/cases/api-obg/submit", headers=JR).json()
    blocks = [f for f in r["flags"] if f["severity"] == "BLOCK"]
    assert len(blocks) >= 6
    board = cl.get("/api/board").json()
    assert board[0]["case_id"] == "api-obg" and board[0]["open_blocks"] == len(blocks)
    # final copy refused while flags are open
    assert cl.get("/api/cases/api-obg/docx?kind=upload").status_code == 409
    assert cl.get("/api/cases/api-obg/docx?kind=draft").status_code == 200
    # JR cannot override; SR resolves with typed notes
    f0 = blocks[0]["id"]
    assert cl.post(f"/api/cases/api-obg/flags/{f0}/resolve", json={"action": "OVERRIDDEN", "note": "x ok"}, headers=JR).status_code == 409
    for f in r["flags"]:
        if f["severity"] != "INFO":
            cl.post(f"/api/cases/api-obg/flags/{f['id']}/resolve", json={"action": "RATIONALE_DOCUMENTED", "note": "Oncologist reviewed"}, headers=SR)
    assert cl.post("/api/cases/api-obg/sr-complete", headers=SR).json()["status"] == "SR_REVIEWED"
    # paper sign-off needs the print pack first
    assert cl.post("/api/cases/api-obg/signoff", json={"consultant_name": "DR B"}, headers=JR).status_code == 409
    pack = cl.get("/api/cases/api-obg/docx?kind=pack")
    assert pack.status_code == 200 and pack.headers["x-doc-hash"]
    s = cl.post("/api/cases/api-obg/signoff", json={"consultant_name": "DR B"}, headers=JR).json()
    assert s["status"] == "CONSULTANT_SIGNED" and s["consultant_signoff"]["printed_doc_hash"] == pack.headers["x-doc-hash"]
    assert cl.get("/api/cases/api-obg/docx?kind=upload").status_code == 200
    # signed case is locked
    assert cl.put("/api/cases/api-obg", json=body, headers=JR).status_code == 409
    cl.post("/api/cases/api-obg/left", headers=JR)
    assert all(b["case_id"] != "api-obg" for b in cl.get("/api/board").json())


def test_typed_drug_lines_and_confirmation():
    cl.post("/api/cases", json={"case_id": "api-drugs"}, headers=JR)
    c = cl.post("/api/cases/api-drugs/drugs/text", json={"lines": "Inj Augmentin 1.2 gm IV BD x 3 days\nT PCM SOS"}).json()
    assert c["drug_chart"][0]["dose_value"] == 1.2 and c["drug_chart"][0]["doses_per_day"] == 2
    assert c["drug_chart"][1]["dose_value"] is None and c["drug_chart"][1]["provenance"]["needs_confirmation"]
    r = cl.post("/api/cases/api-drugs/confirm", json={"paths": ["drug_chart[0]", "drug_chart[1]"]}, headers=JR).json()
    assert r["confirmed"] == ["drug_chart[0]"]  # a blank dose can't be "confirmed" – must be typed


def test_llm_endpoints_degrade_without_key():
    cl.post("/api/cases", json={"case_id": "api-llm"}, headers=JR)
    assert cl.post("/api/cases/api-llm/voice/transcript", json={"text": "bukhar tha"}).status_code == 503


def test_pwa_served():
    assert "Discharge Desk" in cl.get("/").text
    assert cl.get("/app.js").status_code == 200


def test_charges_endpoint_json_and_csv():
    body = ALL["G"]().model_dump(mode="json")
    body["case_id"] = "api-charges"
    cl.post("/api/cases", json=body, headers=JR)
    cl.post("/api/cases/api-charges/submit", headers=JR)
    r = cl.get("/api/cases/api-charges/charges").json()
    assert r["payer"] == "TPA" and r["rows"][0]["item"] == "Ward stay"
    assert {f["rule_id"] for f in r["claim_gaps"]} == {"C01"}
    csv = cl.get("/api/cases/api-charges/charges?format=csv")
    assert csv.headers["content-type"].startswith("text/csv")
    assert "api-charges-charges.csv" in csv.headers["content-disposition"]
    assert "Blood transfusion" in csv.text

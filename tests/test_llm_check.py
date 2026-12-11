"""R15 guardrails, tested with a fake client (no network)."""
from types import SimpleNamespace

from dsa.engine import audit
from dsa.llm_check import LlmEvidence, LlmFinding, LlmFindings, deidentify, validate_findings
from dsa.schema import Severity
from tests.fixtures.cases import ALL


def finding(path, quote, sev="WARN"):
    return LlmFinding(title="t " + path, message="m", category="SAFETY", severity=sev,
                      evidence=[LlmEvidence(path=path, quoted_value=quote)])


def test_drops_invented_or_misquoted_evidence():
    c = ALL["A"]()
    doc = deidentify(c)
    good = finding("labs[1].results[1].value", "3.2")
    wrong_value = finding("labs[1].results[1].value", "2.1")
    bad_path = finding("vitals[0].bp", "90/60")
    out = validate_findings(doc, [good, wrong_value, bad_path])
    assert len(out) == 1 and out[0].source == "LLM" and out[0].severity == Severity.WARN


def test_deidentify_strips_identifiers():
    doc = deidentify(ALL["A"]())
    assert "name" not in doc["patient"] and "uhid" not in doc["patient"]
    assert "pmjay_beneficiary_id" not in doc["admission"]


class FakeClient:
    def __init__(self, findings):
        self.beta = SimpleNamespace(messages=SimpleNamespace(parse=self._parse))
        self._f = findings
        self.calls = []

    def _parse(self, **kw):
        self.calls.append(kw)
        return SimpleNamespace(stop_reason="end_turn", parsed_output=LlmFindings(findings=self._f))


def test_llm_flags_capped_and_never_block():
    c = ALL["CLEAN"]()
    fake = FakeClient([finding("drug_chart[2].name", "Pan")])
    fl = audit(c, use_llm=True, llm_client=fake)
    llm = [f for f in fl if f.source == "LLM"]
    assert llm and all(f.severity != Severity.BLOCK for f in llm)
    sent = fake.calls[0]["messages"][0]["content"]
    assert "PATIENT A" not in sent and "U-0001" not in sent
    assert fake.calls[0]["model"] == "claude-opus-5-5"


def test_llm_failure_is_informational():
    class Boom:
        beta = SimpleNamespace(messages=SimpleNamespace(parse=lambda **kw: (_ for _ in ()).throw(RuntimeError())))
    fl = audit(ALL["CLEAN"](), use_llm=True, llm_client=Boom())
    assert any(f.rule_id == "R15" and f.severity == Severity.INFO for f in fl)

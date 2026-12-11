# Discharge Desk: discharge safety & claim audit (pilot v0.1)

The goal is to get the discharge summary ready sooner after the decision to discharge, so the bed frees up earlier. Every summary is checked for safety errors and claim-killing gaps before anyone signs it.
The first pilot unit is **OBG**. The surgery summary is kept as a second test case.

**Live demo:** https://osmosis0415-a11y.github.io/DISCHARGEDESK/ (served from `main` by GitHub Pages; the root redirects to `pwa/`). Open it on a phone and use "Add to Home Screen" to install it.
The demo runs entirely in the browser with made-up (de-identified) patients. Don't enter real patient data in it.

## Two ways it runs

| | GitHub Pages demo | Hospital server (pilot) |
|---|---|---|
| Where data lives | That phone's browser storage only | Encrypted server (India region) |
| Audit rules | `pwa/js/engine.js`, an exact port that CI checks against the Python flags | `dsa/rules.py` (reference) |
| Lab PDF | Read in the browser with pdf.js, exact values | `pdftotext`, exact values |
| Word output | Generated in the browser (`docx` library) | python-docx |
| Photo / voice AI | Gemini through the ward's own proxy (`proxy/`), off until set up under ⚙ AI drafting | Claude, with grounding checks |
| Shared between JR and SR phones | No: each phone has its own copy | Yes |

The app detects which mode it's in automatically. Served by `uvicorn dsa.api:app` it uses the server. On github.io it runs locally.

## How the ward uses it

| Step | Who | Where | What happens |
|---|---|---|---|
| 0 | SR/JR | Phone · **Pending discharges** | They tap "discharge today", which starts the timer. The board shows every pending discharge with elapsed time, status and open flags. |
| 1 | JR | Phone · **Capture** | The JR dictates the history, exam and course, then photographs the lab screen and drug chart or uploads the lab PDF. Lab PDFs are read exactly; photo values must be confirmed. |
| 2 | JR | Phone · **Tables** | The JR compares each extracted value with its source. Yellow means confirm and red means unreadable, so type it. Nothing is guessed. Then the JR sends the case to the SR. |
| 3 | SR | Phone · **SR flags** | Red-flag cards are at the top. The SR resolves each one with a typed note: Corrected, Rationale documented, or Override (SR only). The SR is the **last digital reviewer**. |
| 4 | Consultant | **Paper** | The consultant gets a printed copy of the summary plus a **Review & sign-off sheet** listing every flag and how it was resolved, and signs on paper. The JR or SR records the signature in the app. Mobile approval is optional. |
| 5 | JR | Phone · **Sign-off** | The JR downloads the clean .docx for BackBone upload and taps "patient has left" to mark the bed free. |
| 6 | Billing | Phone or desk · **Billing** | Billing sees any open claim gaps and the charge list (CSV or print), and matches it against the final bill. |

**Screen design (built for night shifts):** night colours by default (slate, teal), with a Day colours switch for bright wards. Lab values, doses, timers and bed numbers are in a monospace font so digits line up. On a desktop or tablet (1100 px and wider) the capture screen has three panes: the patient queue, the summary editor, and the case's labs and medicines with buttons that insert abnormal labs into the course or discharge medicines into the advice. Only values someone has checked are inserted. Drafts save on their own. Type `/` in any summary box for a template (`/lscs`, `/nvd`, `/vitals`, `/redflags`…, in `pwa/js/macros.js`). `Tab` jumps to the next `[blank]`, and a case can't go to checks while any blank is left. That way a template never puts in findings nobody observed.

**Measured:** time from the discharge decision to JR submit, summary ready, consultant signed, and bed vacated (`engine.turnaround`). The board turns red after 120 min. That target is an assumption and should be set with the ward.

## Checks (`dsa/rules.py`)

| ID | Check | Found in the shared samples |
|---|---|---|
| R01 | Death filed as a discharge, or "Received by" on a death summary | Section 4 |
| R02 | Death record: cause-of-death chain, time, CPR note, family counselling, ICU transfer times | Section 4 |
| R03 | Mandatory fields, including PM-JAY ID/package and TPA pre-auth | |
| R04 | Date integrity: DOD < DOA, time of death ≠ DOD, **all labs older than the admission** | OBG: June labs on an Oct stay |
| R05 | Treatment days longer than the stay, or drug dated outside the stay | Surgery: Sunitinib to 7/12 on a 6/11 discharge; "X 6 DAYS" on a 3-day stay |
| R06 | Dose above ceiling, plus copy-paste detection | Surgery: **Atenolol 1.2 GM** (12×) |
| R07 | Same drug with different doses across sections | Surgery: Sunitinib 1-0-0 vs 2-0-1 |
| R08 | Drug–lab: renal (CKD-EPI 2021 eGFR) and haematological holds | Surgery: metformin at creatinine 3.2. **OBG: Olaparib with Hb 7.9 / WBC 2.99** |
| R09 | "Investigations normal" while results are abnormal | Surgery |
| R10 | Unaddressed critical lab (Hb < 7, WBC > 20k with no antibiotic, K, Na, platelets, glucose, INR, creatinine ≥ 3) | Section 4: Hb 6.9 / WBC 33.31 |
| R11 | PM-JAY/TPA: oral-only stay with no documented inpatient criteria (likely "OPD-manageable" rejection) | Surgery: 14 days of Sunitinib. **OBG: 4 days of Olaparib** |
| R12 | Header department ≠ signature department | Surgery vs Radiation Oncology |
| R13 | Placeholders, **sentences cut mid-word**, copy-pasted sections, duplicate drug rows | **OBG: "…S/", "…adjuvant chemothe", course = complaints** |
| R14 | Unreadable or unconfirmed values block sign-off | **OBG: Olaparib/Ultracet with no strength written** |
| OB1 | Rh-negative mother after delivery or abortion: anti-D, ICT or husband's group documented | |
| OB2 | Obstetric score (G/P/L/A) consistent | |
| OB3 | Delivery record: time, GA, baby sex, weight, APGAR, LSCS indication, third stage | |
| OB4 | OBG sections present: menstrual history, obstetric history, PS/PV, blood group | |
| C01 | PM-JAY/TPA/CGHS claim query gaps (WARN): final diagnosis unconfirmed ("?", "r/o", "under evaluation"), procedure without a date, no investigations at all, ICU stay with no step-down time, imaging with no report | E: undated I&D, no work-up. G: "? dengue shock syndrome", ICU with no return time, chest X-ray with no report |
| R15 | Claude cross-check (optional). Its evidence must point to real values in the record, it can only warn, and identifiers are removed before sending | |

BLOCK flags stop the SR from completing review. WARN flags must be acknowledged. A flag's resolution is kept when the audit re-runs on unchanged data.

## Claim & billing (`dsa/charges.py`)

The **Billing** screen shows two things before the claim goes in:

- **Claim gaps:** every open CLAIM-category flag (R03 payer fields, R04 old labs, R05 treatment days, R11 inpatient necessity, OB3 delivery record, C01 query gaps). These are what an insurer's auditor would query, so fixing them before submission means fewer queries and cuts.
- **Charge list:** what the record shows was done, for billing to match against the final bill: ward and ICU days, procedures (the delivery record adds the date, or adds a missed LSCS), investigations by panel and date, imaging, inpatient drugs and infusions with doses charted, and billable items the course text mentions but no section lists (transfusion, oxygen, anaesthesia, catheter, ICU care, imaging...). Mentions quote the sentence they came from and skip negated ("no intubation") and past-history ("h/o", "s/p", "years back") sentences. It never invents an item, a quantity or a price.

Download it as CSV (opens in Excel) or print it from the phone. The server also serves it at `GET /api/cases/{id}/charges` (JSON with the claim gaps, or `?format=csv`) for an HMS or billing import. `pwa/js/charges.js` is an exact port, checked by the parity test.

## Anti-fabrication guardrails

These are enforced in code and tested:
- Unclear values are stored as `null` with the verbatim `raw_text`. A null can't be "confirmed"; someone has to type it.
- A photo-extracted number is kept only if that exact number appears in the text read from the photo (`extract.grounded_number`).
- A voice-derived section is kept only if its quote is actually in the transcript. Nothing is added that wasn't dictated.
- The engine and generator never write clinical text. Suggested actions are shown to the doctor and never inserted into the summary.
- AI findings can't block a case or clear one.
- Templates hold no ready-made values. Every observed finding is a `[blank]`, and a case with blanks left can't go to checks.

## Word output (`dsa/docx_gen.py`)

The layout follows the OBG file: department header, a 3×3 table (name, IP/UHID, ward; age, unit, DOA; sex/husband, UHID, DOD), then admitting unit chief, consultants, diagnoses, complaints, menstrual and obstetric history, past/personal/family history, examination, PS/PV, PR, investigations (blood group plus lab tables by date), treatment, delivery details, course, advice, follow-up, condition, emergency contact, duty PGs and the signature lines. Death summaries switch automatically: cause-of-death I(a)(b)(c)/II, CPR, counselling, body handed over, and no "issued to".

**Zero blank pages:** the output has a single section with no trailing empty paragraphs, and the signature block is kept together. Tests render each document through LibreOffice and count blank pages. Run on the real OBG file, the stripper takes it from 3 pages (1 blank) to 2.

The final copy is refused until SR review is complete. Drafts carry a red "DRAFT – NOT FOR UPLOAD" header. `render_hospital_template()` renders the hospital's own .docx with Jinja tags (docxtpl) if the hospital prefers to keep editing its own Word template.

## Run

```bash
pip install -r requirements.txt          # plus LibreOffice for the blank-page test
python -m pytest -q                      # 59 Python tests
python scripts/export_js_data.py         # after changing formulary/fixtures: regenerate pwa/js/data.js
npm install && npm test                  # JS engine parity + lab PDF + Word/no-blank-page tests
DSA_DEMO=1 uvicorn dsa.api:app --port 8000   # open http://localhost:8000 on a phone/browser
ant auth login   # or set ANTHROPIC_API_KEY – only needed for photo extraction, transcript structuring and R15
```
Without AI set up, everything deterministic still works. Photo and voice endpoints return a clear "type it manually" message.

## AI drafting (Gemini)

The AI writes drafts only. It never signs, submits or clears a flag. The browser checks what comes back before it touches the case:

- **Dictation → transcript** (Kannada, Hindi, English or mixed). The text stays in an editable box for the JR to correct.
- **Transcript or rough notes → sections.** A section is kept only if:
  - its supporting quote is really in the input, and
  - it adds no number that isn't in the input.

  Sections the JR has already typed are never overwritten.
- **Lab or drug-chart photo → rows.** A number is kept only if it literally appears in the characters the AI read. Anything else is left blank for the JR to type.
- Every AI value is marked "needs confirmation", so R14 blocks until a person checks it. Every AI step is written to the audit trail.
- Before anything is sent:
  - the name, UHID, IP number and phone numbers are removed in the browser (and again on the server)
  - the top strip of photos, where the patient name usually is, is blacked out
- The Gemini key lives only on the proxy server (Cloud Run, Mumbai). See [`proxy/README.md`](proxy/README.md) for deployment, the paid-tier and data-residency notes, and Vertex AI.

## Assumptions to confirm before the shadow pilot

1. **Dose ceilings and drug–lab thresholds** (`dsa/formulary.py`) are from standard adult references. The pharmacology or OBG HOD should sign them off.
2. **Speech-to-text and AI drafting** use Gemini through `proxy/`. Real patient data needs a paid Gemini project and hospital (DPDP/ethics) approval. Data residency in India needs the Vertex AI option. Kannada accuracy must be checked against the JR's own corrections during the shadow pilot.
3. **Login** is a pilot stub (X-User/X-Role headers). Live use needs phone OTP and roles.
4. **Storage** is JSON files. Live use needs encrypted Postgres and object storage in Mumbai, with audio and photos auto-purged after 30 days.
5. The **120-minute** decision-to-summary-ready target.
6. **Consultant handwritten changes:** the JR edits the draft, and the case goes back through SR review before a new print.
7. The sample hospital is in Karnataka, not North India, so dictation must handle Kannada-English as well as Hindi.

## Layout

```
dsa/schema.py      strict Pydantic schema (case.schema.json is the exported JSON Schema)
dsa/rules.py       R01–R14 + OB1–OB4 + C01
dsa/llm_check.py   R15 Claude cross-check (claude-opus-5-5, structured output, evidence-validated)
dsa/extract.py     photo → labs / drug chart, transcript → sections (Claude), with grounding checks
dsa/labpdf.py      exact parser for the central lab's PDF text layer
dsa/engine.py      audit run, flag resolution, workflow gates, turnaround
dsa/charges.py     charge-capture list for billing (+ CSV)
dsa/docx_gen.py    summary / death summary / print pack, blank-page verifier
dsa/api.py         FastAPI backend
pwa/               phone app (no build step); pwa/js/ai.js = Gemini drafting client + grounding checks
proxy/             Gemini key-holding proxy for Cloud Run (zero dependencies)
tests/             59 tests; fixtures are de-identified copies of the shared samples (G is made up)
```
Real patient files are **not** included. The fixtures replace names, IDs, phone numbers, doctors and dates, and keep the clinical errors.

"""Pilot formulary: adult dose ceilings and renal thresholds for common ward drugs.

ASSUMPTION: values are conservative adult ceilings from standard references
(BNF / NFI / product labels). They MUST be reviewed and signed off by the
pilot hospital's pharmacology or medicine HOD before live use. A drug missing
from this table is not "safe"; it simply isn't ceiling-checked (an INFO flag says so).

max_single_mg / max_daily_mg are per dose / per 24 h, adult, oral or IV as noted.
renal: (egfr_contraindicated_below, egfr_caution_below) in mL/min/1.73m2.
"""
from __future__ import annotations

FORMULARY: dict[str, dict] = {
    # cardio
    "atenolol": {"max_single_mg": 100, "max_daily_mg": 200, "renal": (None, 35)},
    "metoprolol": {"max_single_mg": 200, "max_daily_mg": 400},
    "amlodipine": {"max_single_mg": 10, "max_daily_mg": 10},
    "telmisartan": {"max_single_mg": 80, "max_daily_mg": 80},
    "losartan": {"max_single_mg": 100, "max_daily_mg": 100},
    "enalapril": {"max_single_mg": 20, "max_daily_mg": 40},
    "ramipril": {"max_single_mg": 10, "max_daily_mg": 10},
    "furosemide": {"max_single_mg": 250, "max_daily_mg": 1000},
    "spironolactone": {"max_single_mg": 100, "max_daily_mg": 400, "renal": (30, 45)},
    "digoxin": {"max_single_mg": 0.5, "max_daily_mg": 0.5, "renal": (None, 50)},
    "aspirin": {"max_single_mg": 325, "max_daily_mg": 4000},
    "clopidogrel": {"max_single_mg": 600, "max_daily_mg": 600},
    "atorvastatin": {"max_single_mg": 80, "max_daily_mg": 80},
    "enoxaparin": {"max_single_mg": 150, "max_daily_mg": 300, "renal": (None, 30)},
    # diabetes
    "metformin": {"max_single_mg": 1000, "max_daily_mg": 2550, "renal": (30, 45)},
    "glimepiride": {"max_single_mg": 8, "max_daily_mg": 8, "renal": (None, 30)},
    "sitagliptin": {"max_single_mg": 100, "max_daily_mg": 100, "renal": (None, 45)},
    # analgesia
    "paracetamol": {"max_single_mg": 1000, "max_daily_mg": 4000},
    "diclofenac": {"max_single_mg": 75, "max_daily_mg": 150, "renal": (30, 60)},
    "ibuprofen": {"max_single_mg": 800, "max_daily_mg": 2400, "renal": (30, 60)},
    "ketorolac": {"max_single_mg": 30, "max_daily_mg": 120, "renal": (30, 60)},
    "tramadol": {"max_single_mg": 100, "max_daily_mg": 400, "renal": (None, 30)},
    # anti-infectives
    "amoxicillin-clavulanate": {"max_single_mg": 1200, "max_daily_mg": 3600, "renal": (None, 30)},
    "ceftriaxone": {"max_single_mg": 2000, "max_daily_mg": 4000},
    "piperacillin-tazobactam": {"max_single_mg": 4500, "max_daily_mg": 18000, "renal": (None, 40)},
    "meropenem": {"max_single_mg": 2000, "max_daily_mg": 6000, "renal": (None, 50)},
    "amikacin": {"max_single_mg": 1500, "max_daily_mg": 1500, "renal": (None, 60)},
    "gentamicin": {"max_single_mg": 560, "max_daily_mg": 560, "renal": (None, 60)},
    "vancomycin": {"max_single_mg": 2000, "max_daily_mg": 4000, "renal": (None, 50)},
    "metronidazole": {"max_single_mg": 500, "max_daily_mg": 1500},
    "azithromycin": {"max_single_mg": 500, "max_daily_mg": 500},
    "levofloxacin": {"max_single_mg": 750, "max_daily_mg": 750, "renal": (None, 50)},
    "ciprofloxacin": {"max_single_mg": 750, "max_daily_mg": 1500, "renal": (None, 30)},
    # GI / misc
    "pantoprazole": {"max_single_mg": 80, "max_daily_mg": 240},
    "ondansetron": {"max_single_mg": 8, "max_daily_mg": 24},
    "domperidone": {"max_single_mg": 10, "max_daily_mg": 30},
    "ranitidine": {"max_single_mg": 150, "max_daily_mg": 300},
    "dexamethasone": {"max_single_mg": 20, "max_daily_mg": 40},
    "hydrocortisone": {"max_single_mg": 200, "max_daily_mg": 400},
    "prednisolone": {"max_single_mg": 60, "max_daily_mg": 80},
    "levetiracetam": {"max_single_mg": 1500, "max_daily_mg": 3000, "renal": (None, 50)},
    "phenytoin": {"max_single_mg": 1500, "max_daily_mg": 1500},
    "potassium chloride": {"max_single_mg": 1500, "max_daily_mg": 6000, "renal": (15, 30)},
    # oncology (oral, OPD-manageable unless complications)
    "sunitinib": {"max_single_mg": 50, "max_daily_mg": 50},
    "capecitabine": {"max_single_mg": 2500, "max_daily_mg": 5000, "renal": (30, 50)},
    "imatinib": {"max_single_mg": 400, "max_daily_mg": 800},
    "temozolomide": {"max_single_mg": 400, "max_daily_mg": 400},
    "olaparib": {"max_single_mg": 300, "max_daily_mg": 600, "renal": (None, 51)},
    "niraparib": {"max_single_mg": 300, "max_daily_mg": 300},
    "letrozole": {"max_single_mg": 2.5, "max_daily_mg": 2.5},
    "tamoxifen": {"max_single_mg": 20, "max_daily_mg": 40},
    # OBG ward
    "tramadol-paracetamol": {"max_single_mg": 75, "max_daily_mg": 300},  # tramadol component
    "methylergometrine": {"max_single_mg": 0.2, "max_daily_mg": 1.0},
    "misoprostol": {"max_single_mg": 1.0, "max_daily_mg": 1.6},
    "magnesium sulphate": {"max_single_mg": 5000, "max_daily_mg": 40000},
    "labetalol": {"max_single_mg": 800, "max_daily_mg": 2400},
    "nifedipine": {"max_single_mg": 20, "max_daily_mg": 120},
    "ferrous sulphate": {"max_single_mg": 200, "max_daily_mg": 600},
    "iron sucrose": {"max_single_mg": 200, "max_daily_mg": 200},
    "ferric carboxymaltose": {"max_single_mg": 1000, "max_daily_mg": 1000},
    "tranexamic acid": {"max_single_mg": 1000, "max_daily_mg": 4000, "renal": (None, 30)},
    "cefuroxime": {"max_single_mg": 1500, "max_daily_mg": 4500},
    "cefixime": {"max_single_mg": 400, "max_daily_mg": 400},
}

# Brand / shorthand -> generic. Extend from the pilot hospital's pharmacy list.
ALIASES: dict[str, str] = {
    "augmentin": "amoxicillin-clavulanate",
    "amoxyclav": "amoxicillin-clavulanate",
    "co-amoxiclav": "amoxicillin-clavulanate",
    "piptaz": "piperacillin-tazobactam",
    "pip-taz": "piperacillin-tazobactam",
    "tazact": "piperacillin-tazobactam",
    "pcm": "paracetamol",
    "dolo": "paracetamol",
    "crocin": "paracetamol",
    "pan": "pantoprazole",
    "pantop": "pantoprazole",
    "emeset": "ondansetron",
    "lasix": "furosemide",
    "frusemide": "furosemide",
    "aten": "atenolol",
    "tenormin": "atenolol",
    "glycomet": "metformin",
    "monocef": "ceftriaxone",
    "sutent": "sunitinib",
    "xeloda": "capecitabine",
    "levipil": "levetiracetam",
    "eptoin": "phenytoin",
    "ecosprin": "aspirin",
    "clexane": "enoxaparin",
    "kcl": "potassium chloride",
    "voveran": "diclofenac",
    "olanib": "olaparib",
    "lynparza": "olaparib",
    "rantac": "ranitidine",
    "aciloc": "ranitidine",
    "ultracet": "tramadol-paracetamol",
    "methergin": "methylergometrine",
    "orofer": "iron sucrose",
    "ferinject": "ferric carboxymaltose",
    "pause": "tranexamic acid",
    "isryl m2": "glimepiride",  # glimepiride 2 mg + metformin; metformin component checked separately
}

# Haematological / other drug-lab holds (product-label thresholds). ASSUMPTION: confirm with pilot HOD.
# (generic, lab test, comparator, threshold, severity, reason)
DRUG_LAB = [
    ("olaparib", "HB", "<", 8.0, "BLOCK", "PARP inhibitor: interrupt if Hb < 8 g/dL"),
    ("olaparib", "PLT", "<", 50.0, "BLOCK", "PARP inhibitor: interrupt if platelets < 50k"),
    ("olaparib", "TLC", "<", 3.0, "WARN", "PARP inhibitor with leucopenia: check ANC (interrupt if ANC < 1.0)"),
    ("niraparib", "PLT", "<", 100.0, "BLOCK", "Niraparib: interrupt if platelets < 100k"),
    ("capecitabine", "TLC", "<", 3.0, "WARN", "Capecitabine with leucopenia: check ANC"),
    ("sunitinib", "PLT", "<", 75.0, "WARN", "Sunitinib with thrombocytopenia"),
    ("enoxaparin", "PLT", "<", 100.0, "WARN", "LMWH with thrombocytopenia: rule out HIT / bleeding risk"),
    ("methylergometrine", "SBP", ">", 140.0, "BLOCK", "Methylergometrine is contraindicated in hypertension"),
]

# Drugs given only orally that, alone, rarely justify inpatient admission.
ORAL_OPD_MANAGEABLE = {"sunitinib", "capecitabine", "imatinib", "temozolomide", "metformin", "olaparib",
                       "niraparib", "letrozole", "tamoxifen",
                       "amlodipine", "telmisartan", "atorvastatin", "glimepiride"}

ANTIBIOTICS = {"amoxicillin-clavulanate", "ceftriaxone", "piperacillin-tazobactam", "meropenem",
               "amikacin", "gentamicin", "vancomycin", "metronidazole", "azithromycin",
               "levofloxacin", "ciprofloxacin", "cefoperazone-sulbactam", "linezolid",
               "doxycycline", "colistin", "cefixime", "cefuroxime", "clindamycin"}

PARENTERAL_FORMS = {"INJ", "IVF", "INFUSION", "IV"}


def normalise_generic(name: str | None) -> str | None:
    if not name:
        return None
    n = name.strip().lower().replace(".", "")
    for prefix in ("tab ", "cap ", "inj ", "syp ", "susp ", "tablet ", "injection "):
        if n.startswith(prefix):
            n = n[len(prefix):]
    n = n.strip()
    if n in FORMULARY or n in ALIASES:
        return ALIASES.get(n, n)
    first = n.split()[0] if n.split() else n
    hit = ALIASES.get(n) or ALIASES.get(first) or (first if first in FORMULARY else None)
    if hit:
        return hit
    # Misspellings (e.g. "atenelol") must not silently bypass the dose-ceiling check.
    import difflib
    close = difflib.get_close_matches(first, list(FORMULARY) + list(ALIASES), n=1, cutoff=0.85)
    if close:
        return ALIASES.get(close[0], close[0])
    return n

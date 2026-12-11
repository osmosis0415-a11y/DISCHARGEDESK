"""Zero-hallucination checks on extraction output (no network)."""
from dsa.extract import (CourseField, PhotoDrugChart, PhotoDrugRow, PhotoLabRow, PhotoLabSheet,
                         course_fields_to_model, drug_rows_to_orders, grounded_number, lab_rows_to_panels)


def test_number_must_appear_in_raw_text():
    assert grounded_number(3.2, "Creatinine 3.2 mg/dl") == 3.2
    assert grounded_number(3.2, "Creatinine 3.? mg/dl") is None
    assert grounded_number(33.31, "WBC 33.3l") is None


def test_photo_labs_need_confirmation_and_illegible_is_null():
    sheet = PhotoLabSheet(collected_on_raw=None, rows=[
        PhotoLabRow(test_label="Hb", test_code="HB", raw_text="Hb 6.9 g/dl", value=6.9, unit="g/dl", reference_range=None, legible=True),
        PhotoLabRow(test_label="Creat", test_code="CREAT", raw_text="Creat 3.? ", value=3.2, unit=None, reference_range=None, legible=False),
        PhotoLabRow(test_label="Urea", test_code="UREA", raw_text="Urea 56", value=65, unit=None, reference_range=None, legible=True),
    ])
    vals = {r.test: r for p in lab_rows_to_panels(sheet, "img1") for r in p.results}
    assert vals["HB"].value == 6.9
    assert vals["CREAT"].value is None          # model guessed 3.2 from an unclear digit -> dropped
    assert vals["UREA"].value is None           # transposed digits -> dropped
    assert all(r.provenance.needs_confirmation for r in vals.values())


def test_drug_chart_photo_rows():
    chart = PhotoDrugChart(rows=[PhotoDrugRow(raw_text="Inj Augmentin 1.2 gm IV BD", form="Inj", name="Augmentin",
                                              dose_value=1.2, dose_unit="g", route="IV", frequency_raw="BD",
                                              duration_raw=None, legible=True)])
    d = drug_rows_to_orders(chart, "img2")[0]
    assert d.generic == "amoxicillin-clavulanate" and d.doses_per_day == 2 and d.provenance.needs_confirmation


def test_transcript_fields_without_real_quote_are_dropped():
    tr = "patient ko 3 din se bukhar tha, ceftriaxone diya, ab afebrile hai, discharge kar rahe hain"
    fields = [
        CourseField(field="course_in_hospital", text="Fever x3 days, treated with IV ceftriaxone, now afebrile.",
                    supporting_quote="3 din se bukhar tha, ceftriaxone diya"),
        CourseField(field="examination", text="No pallor, icterus. BP 120/80.", supporting_quote="BP 120/80"),
    ]
    c = course_fields_to_model(fields, tr, "a1")
    assert c.course_in_hospital and c.examination is None
    assert c.provenance.needs_confirmation

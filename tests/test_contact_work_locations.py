"""Working-location precedence must not weaken contact identity or territory."""
import pathlib
import sys
import tempfile
import unittest

import pandas as pd

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))
from contact_work_locations import (clean_street, placement_key,
                                    select_candidates, source_record)
import export_geojson


ZIPS = {"11366": ["NY", 40.73, -73.79, 1],
        "63131": ["MO", 38.61, -90.45, 1]}


def roster_row(**changes):
    row = {
        "name": "Aaron Fayzulayev",
        "email": "aaron@example.com", "firm_crd": "250",
        "city": "Fresh Meadows", "state": "NY",
        "location_street": "181-22 Union Turnpike, Fresh Meadows, NY 11366",
        "location_zip": "11366", "location_lat": "40.727246",
        "location_lon": "-73.786826", "source_file": "edward_jones_new.csv",
    }
    row.update(changes)
    return row


def test_roster_published_office_replaces_hq_only_with_email_and_firm_agreement():
    contacts = {"7320366": {"e": "aaron@example.com", "t": "high", "src": "Edward Jones"}}
    rows, audit = select_candidates(contacts, pd.DataFrame([roster_row()]), [],
                                    {("7320366", "250")}, ZIPS)
    assert len(rows) == 1
    assert rows.iloc[0]["branch_state"] == "NY"
    assert rows.iloc[0]["branch_street1"] == "181-22 Union Turnpike"
    assert rows.iloc[0]["location_source"] == "firm_roster"
    assert not audit
    no_firm, _ = select_candidates(contacts, pd.DataFrame([roster_row()]), [],
                                    {("7320366", "999")}, ZIPS)
    assert no_firm.empty


def test_shared_email_and_ambiguous_roster_offices_never_set_territory():
    shared = {"1": {"e": "aaron@example.com", "t": "high"},
              "2": {"e": "aaron@example.com", "t": "high"}}
    rows, _ = select_candidates(shared, pd.DataFrame([roster_row()]), [],
                                {("1", "250"), ("2", "250")}, ZIPS)
    assert rows.empty
    review_duplicate = {"1": {"e": "aaron@example.com", "t": "high"},
                        "2": {"e": "aaron@example.com", "t": "review"}}
    rows, _ = select_candidates(review_duplicate,
                                pd.DataFrame([roster_row()]), [],
                                {("1", "250")}, ZIPS)
    assert rows.empty
    single = {"1": {"e": "aaron@example.com", "t": "high"}}
    rows, audit = select_candidates(
        single, pd.DataFrame([roster_row(),
                              roster_row(location_street="200 Other Street")]),
        [], {("1", "250")}, ZIPS)
    assert rows.empty
    assert audit[0]["result"] == "ambiguous_roster_offices"
    names = pd.DataFrame([roster_row(),
                          roster_row(name="Another Advisor")])
    rows, _ = select_candidates(single, names, [], {("1", "250")}, ZIPS)
    assert rows.empty


def test_act_fallback_requires_approved_id_and_exact_email():
    contacts = {"1": {"e": "aaron@example.com", "t": "confirmed",
                      "src": "CRM", "aid": "act-1", "fc": "250"}}
    act = [{"id": "act-1", "emailAddress": "aaron@example.com",
            "businessAddress": {"line1": "181-22 Union Turnpike",
                                "city": "Fresh Meadows", "state": "NY",
                                "postalCode": "11366", "latitude": 40.727246,
                                "longitude": -73.786826}}]
    rows, _ = select_candidates(contacts, pd.DataFrame(columns=["email", "firm_crd", "name"]),
                                act, {("1", "250")}, ZIPS)
    assert len(rows) == 1
    assert rows.iloc[0]["location_source"] == "ACT"
    act[0]["emailAddress"] = "someone-else@example.com"
    rows, _ = select_candidates(contacts, pd.DataFrame(columns=["email", "firm_crd", "name"]),
                                act, {("1", "250")}, ZIPS)
    assert rows.empty


def test_coordinate_contradicting_postal_area_is_not_used():
    row = source_record(roster_row(location_lat="38.61", location_lon="-90.45"),
                        "firm_roster", ZIPS)
    assert row is not None
    assert pd.isna(row["lat"])
    assert clean_street("181-22 Union Turnpike, Fresh Meadows, NY 11366",
                        "Fresh Meadows", "NY", "11366") == "181-22 Union Turnpike"
    assert placement_key("181-22 Union Turnpike", "Fresh Meadows", "11366") == (
        "181-22 UNION TURNPIKE|FRESH MEADOWS|11366")


def test_export_prefers_roster_row_when_sec_branch_has_same_address_key():
    with tempfile.TemporaryDirectory() as directory:
        old = export_geojson.INTERIM
        export_geojson.INTERIM = pathlib.Path(directory)
        try:
            pd.DataFrame([{"advisor_crd": "1", "firm_crd": "250",
                           "addr_key": "100 MAIN ST|NEW YORK|10001",
                           "uncertain": False, "home_label": "",
                           "location_type": "office"}]).to_parquet(
                pathlib.Path(directory) / "advisor_placement.parquet")
            rows = pd.DataFrame([
                {"advisor_crd": "1", "firm_crd": "250",
                 "branch_street1": "100 MAIN ST", "branch_street2": "Floor 5",
                 "branch_city": "NEW YORK", "branch_postal": "10001",
                 "location_source": ""},
                {"advisor_crd": "1", "firm_crd": "250",
                 "branch_street1": "100 MAIN ST", "branch_street2": "",
                 "branch_city": "NEW YORK", "branch_postal": "10001",
                 "location_source": "firm_roster"},
            ])
            result = export_geojson.apply_placement(rows)
            assert len(result) == 1
            assert result.iloc[0]["location_source"] == "firm_roster"
            assert result.iloc[0]["branch_street2"] == ""
        finally:
            export_geojson.INTERIM = old


class ContactWorkLocationTests(unittest.TestCase):
    def test_act_address_follows_approved_person_without_contact_firm(self):
        contacts = {"1": {"e": "aaron@example.com", "t": "confirmed", "aid": "act-1"}}
        act = [{"id": "act-1", "businessAddress": {
            "line1": "100 Main St", "line2": "Suite 310", "city": "Fresh Meadows",
            "state": "NY", "postalCode": "11366", "latitude": 40.73, "longitude": -73.79}}]
        firms = {("1", "250"), ("1", "251"), ("2", "252")}
        def choose(approved, **kwargs):
            return select_candidates(contacts, pd.DataFrame([roster_row()]), act, firms,
                                     ZIPS, {"1": approved}, **kwargs)[0]
        rows = choose("act-1")
        self.assertEqual(set(rows.firm_crd), {"250", "251"})
        self.assertTrue(rows.location_source.eq("ACT").all())
        self.assertTrue(rows.lat.isna().all())
        self.assertTrue(rows.branch_street2.eq("Suite 310").all())
        contacts["1"]["fc"] = "999"
        self.assertEqual(len(choose("act-1")), 2)
        self.assertEqual(choose("other").location_source.tolist(), ["firm_roster"])
        possible = choose("act-1", include_fallbacks=True)
        self.assertEqual(possible.dropna(subset=["lat", "lon"]).location_source.tolist(),
                         ["firm_roster"])
        act[0]["businessAddress"].update(line1="Offices at Main", line2="100 Main Street")
        switched = choose("act-1").iloc[0]
        self.assertEqual(switched.branch_street1, "100 Main Street")
        self.assertEqual(switched.branch_street2, "Offices at Main")
        act[0]["isActive"] = False
        self.assertEqual(choose("act-1").location_source.tolist(), ["firm_roster"])

    def test_same_building_reuses_street_point_without_changing_source(self):
        import contact_work_locations as work
        base = dict(branch_street1="1776 Peachtree St NW", branch_city="Atlanta",
                    branch_state="GA", branch_postal="30309", location_source="ACT",
                    lat=float("nan"), lon=float("nan"))
        origin = dict(base, branch_street1="1776 PEACHTREE STREET NW",
                      lat=33.802698, lon=-84.393018, geocode_precision="rooftop")
        rows = pd.DataFrame([base, dict(base, branch_street1="1776 Peachtree St NE"),
                             dict(base, branch_postal="30308"), dict(base, branch_state="AL")])
        found = work.existing_coordinates(rows, pd.DataFrame([origin]))
        self.assertEqual(found.lat.notna().tolist(), [True, False, False, False])
        self.assertEqual(found.iloc[0].location_source, "ACT")
        self.assertEqual(found.iloc[0].coordinate_origin, "sec_exact_address")
        multiple = pd.DataFrame([origin, dict(origin, lat=33.9)])
        self.assertTrue(work.existing_coordinates(pd.DataFrame([base]), multiple).lat.isna().all())

    def test_census_deduplicates_and_rejects_wrong_street(self):
        import contact_work_locations as work
        from unittest.mock import patch
        base = dict(branch_street1="1776 Peachtree St NW", branch_city="Atlanta",
                    branch_state="GA", branch_postal="30309-1234", advisor_crd="1452953",
                    lat=float("nan"), lon=float("nan"))
        rows = pd.DataFrame([base, dict(base, branch_street1="1776 Peachtree Street NW Ste 620S"),
                             dict(base, branch_street1="1776 Other St")])
        hit = dict(match="Match", matched="1776 PEACHTREE ST NW, ATLANTA, GA, 30309",
                   lonlat="-84.393,33.803")
        with tempfile.TemporaryDirectory() as folder, patch.object(
                work, "CACHE", pathlib.Path(folder) / "cache.csv"), patch.object(
                work, "_post_chunk", return_value=pd.DataFrame([dict(hit, id="0"), dict(hit, id="1")])) as post:
            work.free_geocode(rows)
            post.assert_not_called()
            resolved = work.free_geocode(rows, allow_network=True)
            post.assert_called_once_with([["0", "1776 PEACHTREE ST NW", "Atlanta", "GA", "30309"],
                                          ["1", "1776 OTHER ST", "Atlanta", "GA", "30309"]])
            self.assertEqual(resolved.lat.notna().tolist(), [True, True, False])

    def test_roster_precedence(self):
        test_roster_published_office_replaces_hq_only_with_email_and_firm_agreement()

    def test_ambiguous_email_and_offices(self):
        test_shared_email_and_ambiguous_roster_offices_never_set_territory()

    def test_act_identity(self):
        test_act_fallback_requires_approved_id_and_exact_email()

    def test_coordinate_guard(self):
        test_coordinate_contradicting_postal_area_is_not_used()

    def test_equal_address_export(self):
        test_export_prefers_roster_row_when_sec_branch_has_same_address_key()

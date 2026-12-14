"""Build source-backed working offices for approved contact identities.

This layer is separate from the SEC branch filing. Prefer a verified ACT! primary
business address for the approved person. SEC employment supplies the firm
pairs independently. The original filing remains intact.

Run after build_contacts.py and before placement.py:
    python src/contact_work_locations.py
"""
from __future__ import annotations

import collections
import argparse
import os
import glob
import json
import math
import pathlib
import re

import pandas as pd

from build_contacts import load_rosters, newest_act_pull
from geography_integrity import USPS_REGIONS, state_agrees
from geocode import _post_chunk, _coords, _returned_street
from geocode_google import fetch as google_fetch, judge as google_judge, components as google_components

ROOT = pathlib.Path(__file__).resolve().parents[1]
INTERIM = ROOT / "data" / "interim"
WEB = ROOT / "webapp" / "data"
OUT = INTERIM / "contact_work_branches.parquet"
AUDIT = ROOT / "data" / "output" / "contact_work_locations.csv"
CACHE = INTERIM / "contact_work_geocodes.csv"
GOOGLE_CACHE = INTERIM / "contact_work_google_cache.jsonl"
ZIP = re.compile(r"^\d{5}(?:-\d{4})?$")


def placement_key(street: object, city: object, postal: object) -> str:
    """The exact three-part key used by placement and both map exporters."""
    return (str(street or "").strip().upper() + "|"
            + str(city or "").strip().upper() + "|"
            + str(postal or "").strip()[:5])


def clean_street(raw: object, city: str, state: str, postal: str) -> str:
    value = " ".join(str(raw or "").split()).strip(" ,")
    # Edward Jones publishes a single full-address string. A pin's street
    # field must not repeat the city/state/ZIP already stored separately.
    tail = re.compile(
        rf",?\s*{re.escape(city)}\s*,\s*{re.escape(state)}\s+"
        rf"{re.escape(postal)}\s*$", re.I)
    return tail.sub("", value).strip(" ,")


def miles(a: float, b: float, c: float, d: float) -> float:
    r1, r2 = math.radians(a), math.radians(c)
    dr, dl = r2 - r1, math.radians(d - b)
    h = math.sin(dr / 2) ** 2 + math.cos(r1) * math.cos(r2) * math.sin(dl / 2) ** 2
    return 3959 * 2 * math.asin(min(1, math.sqrt(h)))


def source_record(row: dict, source: str, zips: dict) -> dict | None:
    city = str(row.get("city") or "").strip()
    state = str(row.get("state") or "").strip().upper()
    postal = str(row.get("location_zip") or "").strip()
    street = clean_street(row.get("location_street"), city, state, postal)
    if re.match(r"^(?:P\.?\s*O\.?|POST OFFICE)\s+BOX\b", street, re.I):
        return None
    if not (city and state in USPS_REGIONS and ZIP.fullmatch(postal) and street):
        return None
    zip5 = postal[:5]
    centroid = zips.get(zip5)
    if not centroid or centroid[0] != state:
        return None
    try:
        lat = float(row.get("location_lat") or "nan")
        lon = float(row.get("location_lon") or "nan")
    except (TypeError, ValueError):
        lat = lon = math.nan
    # A source coordinate may be an HQ or a parsing mistake. The ZIP
    # centroid is only a sanity check, never itself used as a map pin.
    if (not (math.isfinite(lat) and math.isfinite(lon))
            or miles(lat, lon, float(centroid[1]), float(centroid[2])) > 60):
        lat = lon = math.nan
    return {"branch_street1": street,
            "branch_street2": str(row.get("location_street2") or "").strip(), "branch_city": city,
            "branch_state": state, "branch_postal": postal,
            "lat": lat, "lon": lon, "location_source": source,
            "coordinate_origin": "published" if math.isfinite(lat) else ""}


def select_candidates(contacts: dict, rosters: pd.DataFrame, act: list,
                      employment: set, zips: dict, approved: dict | None = None, *,
                      include_fallbacks: bool = False) -> tuple[pd.DataFrame, list]:
    """Prefer approved ACT primary, then a unique roster email and firm."""
    by_email: dict[str, set[str]] = collections.defaultdict(set)
    for crd, c in contacts.items():
        email = str(c.get("e") or "").strip().lower()
        if email:
            by_email[email].add(str(crd))
    unique = {email: next(iter(ids)) for email, ids in by_email.items()
              if len(ids) == 1
              and contacts[next(iter(ids))].get("t") in ("confirmed", "high")}
    roster_names: dict[tuple[str, str], set[str]] = collections.defaultdict(set)
    for email, firm, name in rosters[["email", "firm_crd", "name"]].itertuples(
            index=False, name=None):
        address = str(email or "").strip().lower()
        if address:
            roster_names[(address, str(firm or ""))].add(
                str(name or "").strip().lower())
    candidates: dict[tuple[str, str], list[dict]] = collections.defaultdict(list)
    audit = []
    for row in rosters.to_dict("records"):
        email = str(row.get("email") or "").strip().lower()
        crd = unique.get(email)
        if not crd:
            continue
        firm = str(row.get("firm_crd") or "")
        if (crd, firm) not in employment or len(roster_names[(email, firm)]) > 1:
            continue
        location = source_record(row, "firm_roster", zips)
        if location:
            location.update(advisor_crd=crd, firm_crd=firm,
                            source_file=str(row.get("source_file") or ""))
            candidates[(crd, firm)].append(location)

    chosen = {}
    for pair, options in candidates.items():
        # One published office, possibly repeated on a team page, is safe.
        # Multiple different offices for the same person are not a default.
        locations = {(o["branch_street1"].upper(), o["branch_city"].upper(),
                      o["branch_state"], o["branch_postal"][:5]) for o in options}
        if len(locations) != 1:
            audit.append({"advisor_crd": pair[0], "firm_crd": pair[1],
                          "result": "ambiguous_roster_offices"})
            continue
        options.sort(key=lambda o: math.isfinite(o["lat"]), reverse=True)
        chosen[pair] = options[0]

    firms_by_person = collections.defaultdict(set)
    for person, firm in employment:
        firms_by_person[str(person)].add(str(firm))
    fallbacks = []
    act_counts = collections.Counter(str(row.get("id") or "").lower() for row in act)
    link_counts = collections.Counter(str(c.get("aid") or "").lower() for c in contacts.values())
    act_by_id = {str(row.get("id") or "").lower(): row for row in act}
    for crd, c in contacts.items():
        if c.get("t") != "confirmed":
            continue
        firms = firms_by_person.get(str(crd))
        if not firms:
            continue
        act_id = str(c.get("aid") or "").lower()
        if (not act_id or act_counts[act_id] != 1 or link_counts[act_id] != 1
                or (approved is not None and str(approved.get(str(crd), "")).lower() != act_id)):
            continue
        raw = act_by_id.get(act_id)
        if not raw or raw.get("isPrivate") or raw.get("isActive") is False or (approved is None and str(raw.get("emailAddress") or "").strip().lower() != str(c.get("e") or "").strip().lower()):
            continue
        address = raw.get("businessAddress") or {}
        # Some business addresses start with a building name or suite.
        # Preserve both lines, using the numbered street for matching.
        first, second = (str(address.get(k) or "").strip() for k in ("line1", "line2"))
        if (not re.match(r"^\d+\s", street_key(first))
                and re.match(r"^\d+\s+.*\b(?:ST|RD|AVE|BLVD|DR|LN|CT|PKWY|HWY|PL|CIR|TER|WAY|PIKE)\b",
                             street_key(second))):
            first, second = second, first
        location = source_record({
            "city": address.get("city"), "state": address.get("state"),
            "location_street": first,
            "location_street2": second,
            "location_zip": address.get("postalCode"),
            # ACT! supplies ZIP-level coordinates even on complete streets.
            # Resolve the primary street independently, preserving the suite.
        }, "ACT", zips)
        if location:
            for firm in sorted(firms):
                pair = (str(crd), firm)
                if include_fallbacks and pair in chosen:
                    fallbacks.append(chosen[pair])
                chosen[pair] = dict(location, advisor_crd=str(crd), firm_crd=firm,
                                    source_file="approved ACT JSON")
    return pd.DataFrame([*chosen.values(), *fallbacks]), audit


_STREET_WORDS = {
    "STREET": "ST", "ROAD": "RD", "AVENUE": "AVE", "BOULEVARD": "BLVD",
    "DRIVE": "DR", "LANE": "LN", "COURT": "CT", "PARKWAY": "PKWY",
    "PWKY": "PKWY", "PARKWY": "PKWY", "EXPRESSWAY": "EXPY",
    "HIGHWAY": "HWY", "PLACE": "PL", "CIRCLE": "CIR", "TERRACE": "TER",
    "NORTH": "N", "SOUTH": "S", "EAST": "E", "WEST": "W",
    "NORTHEAST": "NE", "NORTHWEST": "NW", "SOUTHEAST": "SE", "SOUTHWEST": "SW",
}


def street_key(value):
    line = str(value).upper().replace(".", "").replace(",", " ")
    line = re.sub(r"\s+(?:(?:SUITE|STE|FLOOR|FL|UNIT|APT)\s+|#\s*)[A-Z0-9-]+\s*$", "", line)
    line = re.sub(r"\s+\d+(?:ST|ND|RD|TH)\s+(?:FL|FLOOR)$", "", line)
    words = line.split()
    if words and words[0] == "ONE":
        words[0] = "1"
    return " ".join(_STREET_WORDS.get(word, word) for word in words)


def existing_coordinates(candidates: pd.DataFrame, branches: pd.DataFrame,
                         origin="sec_exact_address") -> pd.DataFrame:
    """Reuse a known point only when state, city, ZIP and street agree."""
    if branches.empty or not candidates["lat"].isna().any():
        return candidates
    key = ["branch_street1", "branch_city", "branch_state", "branch_postal"]
    def addr(frame):
        return (frame[key[0]].fillna("").map(street_key)
                + "|" + frame[key[1]].fillna("").astype(str).str.upper().str.strip()
                + "|" + frame[key[2]].fillna("").astype(str).str.upper().str.strip()
                + "|" + frame[key[3]].fillna("").astype(str).str[:5])
    source = branches.loc[branches["lat"].notna() & branches["lon"].notna(),
                          key + ["lat", "lon"] + (["geocode_precision"] if "geocode_precision" in branches else [])].copy()
    if "geocode_precision" in source:
        source = source[source.geocode_precision.isin(["rooftop", "approximate"])]
    source["_loc_key"] = addr(source)
    # Reject ambiguous buildings and city-only filings. Do not attach
    # a location to a different direction, house number or postal area.
    source = source[~source["_loc_key"].str.startswith("|")]
    if "geocode_precision" in source:
        # Prefer precise matches over interpolations of the same street.
        fine = source.geocode_precision.eq("rooftop")
        source = source[fine | ~source["_loc_key"].isin(source.loc[fine, "_loc_key"])]
    spans = source.groupby("_loc_key")[["lat", "lon"]].agg(["min", "max"])
    safe = ((spans["lat"]["max"] - spans["lat"]["min"] < .002)
            & (spans["lon"]["max"] - spans["lon"]["min"] < .002))
    coords = source.drop_duplicates("_loc_key").set_index("_loc_key")[["lat", "lon"]]
    coords = coords.loc[safe[safe].index]
    missing = candidates["lat"].isna()
    keys = addr(candidates.loc[missing])
    for col in ("lat", "lon"):
        candidates.loc[missing, col] = keys.map(coords[col]).to_numpy()
    resolved = missing & candidates["lat"].notna()
    candidates.loc[resolved, "coordinate_origin"] = origin
    return candidates


def free_geocode(candidates: pd.DataFrame, *, allow_network: bool = False) -> pd.DataFrame:
    """Census batch geocode, cached; reject cross-state/ZIP/house-number moves."""
    missing = candidates[candidates["lat"].isna()].copy()
    if missing.empty:
        return candidates
    fields = ["branch_street1", "branch_city", "branch_state", "branch_postal"]
    missing["_loc_key"] = (
        missing[fields[0]].str.upper().str.strip() + "|"
        + missing[fields[1]].str.upper().str.strip() + "|"
        + missing[fields[2]] + "|"
        + missing[fields[3]].str[:5])
    unique = missing.drop_duplicates("_loc_key").copy()
    cached = pd.read_csv(CACHE, dtype=str).fillna("") if CACHE.exists() else pd.DataFrame()
    known = set(cached["_loc_key"]) if len(cached) else set()
    todo = unique[~unique["_loc_key"].isin(known)].copy()
    todo["street_query"] = todo.branch_street1.map(street_key)
    todo = todo[todo.street_query.str.match(r"^\d+ [A-Z0-9]") &
                ~todo.street_query.str.contains(r"@|HTTPS?:|[\r\n]|\d{3}[- ]\d{3}[- ]\d{4}")]
    todo = todo[todo.branch_city.str.fullmatch(r"[A-Za-z .'-]+")].copy()
    todo["zip5"] = todo.branch_postal.str[:5]
    query = ["street_query", "branch_city", "branch_state", "zip5"]
    aliases = todo.groupby(query)["_loc_key"].agg(list).to_dict()
    todo = todo.drop_duplicates(query)
    fresh = []
    print(f"  free Census geocode: {len(todo):,} new addresses; {len(known):,} cached")
    if not allow_network:
        todo = todo.iloc[:0]
    for start in range(0, len(todo), 2000):
        chunk = todo.iloc[start:start + 2000]
        records = [[str(i), r.street_query, r.branch_city,
                    r.branch_state, r.branch_postal[:5]]
                   for i, r in enumerate(chunk.itertuples(index=False))]
        result = _post_chunk(records)
        lookup = dict(enumerate(chunk.to_dict("records")))
        for hit in result.to_dict("records"):
            original = lookup.get(int(hit["id"]))
            if original is None:
                continue
            lat, lon = _coords(hit.get("lonlat", ""))
            number = re.match(r"^\s*(\d+)", original["street_query"])
            got_number, got_street, got_zip = _returned_street(str(hit.get("matched", "")))
            valid = (hit.get("match") == "Match"
                     and math.isfinite(lat) and math.isfinite(lon)
                     and state_agrees(hit.get("matched"), original["branch_state"])
                     and got_zip == original["branch_postal"][:5]
                     and number and number.group(1) == got_number
                     and original["street_query"] == street_key(got_number + " " + got_street))
            for key in aliases[tuple(original[field] for field in query)]:
                fresh.append({"_loc_key": key, "lat": lat if valid else "",
                              "lon": lon if valid else ""})
        # Leave absent responses retryable. Only cache explicit responses.
        if result.empty:
            continue
        checkpoint = pd.concat([cached, pd.DataFrame(fresh)], ignore_index=True)
        checkpoint.to_csv(CACHE, index=False)
        print(f"    Census batch {start // 2000 + 1}: "
              f"{sum(bool(r['lat']) for r in fresh):,} resolved so far")
    if len(cached):
        all_cache = pd.concat([cached, pd.DataFrame(fresh)], ignore_index=True)
        all_cache = all_cache.drop_duplicates("_loc_key", keep="last")
        if fresh:
            all_cache.to_csv(CACHE, index=False)
    else:
        all_cache = pd.DataFrame(fresh)
    if len(all_cache):
        geo = all_cache.set_index("_loc_key")
        keys = missing["_loc_key"]
        for col in ("lat", "lon"):
            values = pd.to_numeric(keys.map(geo[col]), errors="coerce")
            candidates.loc[missing.index, col] = values.to_numpy()
        resolved = missing.index[candidates.loc[missing.index, "lat"].notna()]
        candidates.loc[resolved, "coordinate_origin"] = "census"
    return candidates


def google_geocode(candidates: pd.DataFrame, *, max_calls: int) -> pd.DataFrame:
    """Bounded last resort; retain only unflagged street-level Google results."""
    missing = candidates[candidates["lat"].isna()].copy()
    if missing.empty:
        return candidates
    def identity(row):
        return "|".join((row["branch_street1"].upper().strip(),
                         row["branch_city"].upper().strip(),
                         row["branch_state"], row["branch_postal"][:5]))
    missing["_loc_key"] = missing.apply(identity, axis=1)
    unique = missing.drop_duplicates("_loc_key")
    cache = {}
    if GOOGLE_CACHE.exists():
        for line in GOOGLE_CACHE.read_text(encoding="utf-8").splitlines():
            record = json.loads(line)
            cache[record["key"]] = record
    todo = unique[~unique["_loc_key"].isin(cache)]
    key = os.environ.get("GOOGLE_MAPS_API_KEY", "").strip()
    if max_calls and len(todo) and not key:
        print("  Google key absent; only cached results will be used")
        max_calls = 0
    print(f"  Google fallback: {len(todo):,} new addresses, "
          f"{len(cache):,} cached, cap {max_calls:,} calls")
    GOOGLE_CACHE.parent.mkdir(parents=True, exist_ok=True)
    for row in todo.head(max_calls).to_dict("records"):
        query = (f"{row['branch_street1']}, {row['branch_city']}, "
                 f"{row['branch_state']} {row['branch_postal']}")
        body = google_fetch(query, key)
        record = {"key": row["_loc_key"], "status": body.get("status"),
                  "results": body.get("results", [])[:1]}
        with GOOGLE_CACHE.open("a", encoding="utf-8") as output:
            output.write(json.dumps(record, separators=(",", ":")) + "\n")
        cache[row["_loc_key"]] = record
    resolved = {}
    for row in unique.to_dict("records"):
        record = cache.get(row["_loc_key"])
        if not record:
            continue
        body = {"status": record["status"], "results": record["results"]}
        filed = {"street": row["branch_street1"], "city": row["branch_city"],
                 "state": row["branch_state"], "zip": row["branch_postal"][:5]}
        lat, lon, _, name, _, check = google_judge(filed, body)
        result = body["results"][0] if body["results"] else {}
        got_zip = google_components(result).get("postal_code", "")[:5]
        if (lat is not None and not check
                and state_agrees(name, filed["state"])
                and got_zip == filed["zip"]):
            resolved[row["_loc_key"]] = (lat, lon)
    for index, row in missing.iterrows():
        point = resolved.get(row["_loc_key"])
        if point:
            candidates.at[index, "lat"], candidates.at[index, "lon"] = point
            candidates.at[index, "coordinate_origin"] = "google"
    print(f"    Google accepted {len(resolved):,} distinct exact-address results")
    return candidates


def main(*, census: bool = False, google_max_calls: int = 0) -> None:
    contacts = json.loads((WEB / "contacts.json").read_text(encoding="utf-8"))["advisors"]
    zips = json.loads((WEB / "geo_index.json").read_text(encoding="utf-8"))["zips"]
    employment = pd.read_parquet(ROOT / "data/output/advisor_employments.parquet",
                                 columns=["advisor_crd", "firm_crd"])
    pairs = set(zip(employment["advisor_crd"].astype(str),
                    employment["firm_crd"].astype(str)))
    act_path = newest_act_pull()
    act = json.loads(act_path.read_text(encoding="utf-8")) if act_path else []
    from build_act_lookup import approved_pairs
    from contact_provenance import sha256_file
    approved, manifest = approved_pairs()
    if not act_path or sha256_file(act_path) != manifest["actSource"]["sha256"]:
        raise RuntimeError("ACT locations require the snapshot pinned to the identity ledger")
    candidates, audit = select_candidates(contacts, load_rosters(), act, pairs, zips, approved,
                                           include_fallbacks=True)
    if candidates.empty:
        raise RuntimeError("no approved source-backed working locations")
    # Any SEC filing can corroborate an exact street. Only the advisor's
    # own current employer can supply the scoring and firm metadata.
    frames = []
    for path in sorted(glob.glob(str(INTERIM / "branch_geocoded_*.parquet"))):
        frame = pd.read_parquet(path)
        frames.append(frame)
    branches = pd.concat(frames, ignore_index=True)
    branches["advisor_crd"] = branches["advisor_crd"].astype(str)
    branches["firm_crd"] = branches["firm_crd"].astype(str)
    candidates = existing_coordinates(candidates, branches)
    # Reuse corroborated office points even if a different advisor supplied
    # the coordinates. Preserve the source address, including its suite.
    candidates = free_geocode(candidates)
    candidates = google_geocode(candidates, max_calls=0)
    candidates = existing_coordinates(candidates, candidates, "known_office")
    # No need to look up or flag a backup office for a resolved primary.
    pair = ["advisor_crd", "firm_crd"]
    primary = candidates.location_source.eq("ACT") & candidates.lat.notna()
    resolved = pd.MultiIndex.from_frame(candidates.loc[primary, pair])
    candidates = candidates[primary | ~pd.MultiIndex.from_frame(candidates[pair]).isin(resolved)].copy()
    if census:
        candidates = free_geocode(candidates, allow_network=True)
        candidates = existing_coordinates(candidates, candidates, "known_office")
    if google_max_calls:
        candidates = google_geocode(candidates, max_calls=google_max_calls)
    # Ungeocoded addresses remain in the audit; they cannot silently inherit
    # the old SEC pin or a ZIP/city centroid as a fake street location.
    missing = candidates[candidates["lat"].isna()]
    for row in missing.itertuples():
        audit.append({"advisor_crd": row.advisor_crd, "firm_crd": row.firm_crd,
                      "result": "needs_free_geocode", "source": row.location_source,
                      "state": row.branch_state, "city": row.branch_city,
                      "street": row.branch_street1, "zip": row.branch_postal})
    candidates = candidates[candidates["lat"].notna() & candidates["lon"].notna()].copy()
    # Approved ACT candidates precede their roster backups. Only fall back
    # after trying to locate the primary, never to a city or ZIP centroid.
    candidates = candidates.drop_duplicates(["advisor_crd", "firm_crd"])
    templates = branches.drop_duplicates(["advisor_crd", "firm_crd"])
    selected = templates.merge(candidates, on=["advisor_crd", "firm_crd"],
                               how="inner", suffixes=("", "_work"))
    for col in ("branch_street1", "branch_street2", "branch_city", "branch_state",
                "branch_postal", "lat", "lon"):
        selected[col] = selected.pop(col + "_work")
    selected["branch_street2"] = selected["branch_street2"].fillna("")
    selected["location_source"] = selected["location_source"].astype(str)
    selected["matched"] = (selected["location_source"] + ": "
                           + selected["branch_street1"] + ", "
                           + selected["branch_city"] + ", "
                           + selected["branch_state"] + " "
                           + selected["branch_postal"])
    selected["geocode_precision"] = selected["coordinate_origin"].map(
        {"published": "source_published",
         "sec_exact_address": "approximate", "known_office": "approximate",
         "census": "approximate", "google": "approximate"})
    selected["geocode_source"] = selected["coordinate_origin"]
    selected["addr_key"] = [
        placement_key(street, city, postal)
        for street, city, postal in zip(
            selected["branch_street1"], selected["branch_city"],
            selected["branch_postal"])]
    selected.to_parquet(OUT, index=False)
    AUDIT.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(audit, columns=["advisor_crd", "firm_crd", "result",
                                  "source", "state", "city", "street", "zip"]).to_csv(AUDIT, index=False)
    print(f"working locations: {len(selected):,} source-backed pins "
          f"({selected['location_source'].value_counts().to_dict()}); "
          f"{len(missing):,} need geocoding; audit {AUDIT}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--census", action="store_true",
                        help="Send unresolved roster/ACT street addresses to the public Census geocoder")
    parser.add_argument("--google-max-calls", type=int, default=0,
                        help="Maximum Google calls for remaining addresses; requires GOOGLE_MAPS_API_KEY")
    args = parser.parse_args()
    main(census=args.census, google_max_calls=args.google_max_calls)

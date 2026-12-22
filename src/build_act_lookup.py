"""Approved identity and exact-email ACT activity routes for the API.

The contacts mapping remains approved-identity-only. activity_contacts is a
separate exact-email route for mirroring a call against the selected address or
a confirmed Outlook send. It never approves a CRD, name, asset, or recipient.
The legacy fuzzy crosswalk is not an input.
"""
from __future__ import annotations

import json
import pathlib
import sys
from collections import Counter

import pandas as pd

ROOT = pathlib.Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / "src"))

from contact_provenance import sha256_file
from identity_normalize import is_generic_email, normalize_email
from identity_schema import (IDENTITY_DIRNAME, LINKS_FILENAME,
                             MANIFEST_FILENAME, content_hash)

IDENTITY = ROOT / "data" / IDENTITY_DIRNAME
OUT = ROOT / "api" / "shared" / "act_contacts.json"


def approved_pairs() -> tuple[dict[str, str], dict]:
    manifest_path = IDENTITY / MANIFEST_FILENAME
    links_path = IDENTITY / LINKS_FILENAME
    if not manifest_path.exists() or not links_path.exists():
        raise SystemExit("Identity ledger is missing; run src/build_identity_ledger.py")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    core = {k: v for k, v in manifest.items()
            if k not in {"generatedUtc", "contentHash"}}
    if manifest.get("contentHash") != content_hash(core):
        raise SystemExit("Identity manifest contentHash is invalid")
    link_meta = (manifest.get("outputs") or {}).get(LINKS_FILENAME) or {}
    if link_meta.get("sha256") != sha256_file(links_path):
        raise SystemExit("Identity links do not match the manifest")

    links = pd.read_parquet(links_path).fillna("")
    if len(links) != int(link_meta.get("rows") or -1):
        raise SystemExit("Identity links row count does not match the manifest")
    approved = links[(links["identity_status"] == "approved")
                     & links["can_sync_act"].astype(bool)].copy()
    approved["advisor_crd"] = approved["advisor_crd"].astype(str).str.strip()
    approved["source_record_id"] = approved["source_record_id"].astype(str).str.strip()
    approved = approved[
        approved["advisor_crd"].str.fullmatch(r"\d{3,12}", na=False)
        & approved["source_record_id"].ne("")]

    crd_counts = Counter(approved["advisor_crd"])
    guid_counts = Counter(approved["source_record_id"])
    safe = approved[
        approved["advisor_crd"].map(crd_counts).eq(1)
        & approved["source_record_id"].map(guid_counts).eq(1)]
    mapping = dict(sorted(zip(safe["advisor_crd"], safe["source_record_id"])))
    return mapping, manifest


def source_rows(manifest):
    fact = manifest.get('actSource') or {}
    source = ROOT / 'data' / 'raw' / pathlib.Path(str(fact.get('file', ''))).name
    if not source.is_file() or sha256_file(source) != fact.get('sha256'):
        raise SystemExit('ACT source does not match identity manifest')
    rows = json.loads(source.read_text(encoding='utf-8'))
    if not isinstance(rows, list) or len(rows) != int(fact.get('rows') or -1):
        raise SystemExit('ACT source row count does not match identity manifest')
    return rows


def activity_pairs(manifest: dict, approved: dict[str, str], rows=None, contacts=None) -> dict[str, dict[str, str]]:
    """Unique recipient-email routes for ACT activity, not CRD identity authority."""
    if rows is None:
        rows = source_rows(manifest)
    if contacts is None:
        contacts = json.loads((ROOT / 'webapp/data/contacts.json').read_text(encoding='utf-8')).get('advisors') or {}

    def personal(value: object) -> str:
        email = normalize_email(value)
        return email if email and not is_generic_email(email) else ''

    act_by_email: dict[str, list[str]] = {}
    for row in rows:
        email = personal(row.get('emailAddress'))
        act_id = str(row.get('id') or '').strip()
        if email and act_id:
            act_by_email.setdefault(email, []).append(act_id)
    map_by_email: dict[str, list[str]] = {}
    for crd, row in contacts.items():
        email = personal((row or {}).get('e'))
        if email:
            map_by_email.setdefault(email, []).append(str(crd))

    result = {}
    for email, crds in map_by_email.items():
        ids = act_by_email.get(email, [])
        if len(crds) != 1 or len(ids) != 1:
            continue
        crd, act_id = crds[0], ids[0]
        if approved.get(crd, act_id) != act_id:
            continue
        result[crd] = {'id': act_id, 'email': email}
    return dict(sorted(result.items()))


def crm_activity_routes(directory, rows, advisors):
    from collections import defaultdict
    from act_address_review import crm_contact_key
    from identity_normalize import is_generic_email, normalize_email

    visible = {record["contactKey"]: record for record in directory["contacts"]}
    ids = {}
    owners = defaultdict(set)
    for row in rows:
        act_id = str(row.get("id") or "").lower().strip()
        if not act_id:
            continue
        key = crm_contact_key(act_id)
        if key in visible:
            ids[key] = act_id
        for field in ("emailAddress", "altEmailAddress", "personalEmailAddress"):
            address = normalize_email(row.get(field))
            if address:
                owners[address].add(key)
    mapped = {normalize_email(row.get("e")) for row in advisors.values()}
    addresses = {}
    for key, record in visible.items():
        address = normalize_email(record.get("email"))
        if (address and owners[address] == {key} and address not in mapped
                and not is_generic_email(address)):
            addresses[address] = key
    return ids, addresses


def asset_email_hashes(assets, contacts, directory, groups=None):
    """Bind the daily allowance exemption to the published person AND address."""
    import hashlib
    crm = {row["contactKey"]: row for row in directory["contacts"]}
    output = {}
    for group, people, key in (("advisors", contacts, "e"), ("act_contacts", crm, "email")):
        for crd, book in assets.get(group, {}).items():
            if sum(float(book.get(k) or 0) for k in ("acv", "lcv", "mf", "midcap")) <= 0:
                continue
            address = normalize_email(people.get(crd, {}).get(key))
            if address:
                output[crd] = hashlib.sha256(address.encode()).hexdigest()
    # A shared firm, address or name is insufficient. Require reciprocal
    # membership in an explicit group, and never inherit eligibility transitively.
    for group_id, group in (groups or {}).items():
        members = {str(m[0]) for m in group.get("m", []) if m}
        members = {i for i in members if (contacts.get(i, {}).get("pk") or
                   contacts.get(i, {}).get("tm")) == group_id}
        if not any(sum(float(assets.get("advisors", {}).get(i, {}).get(k) or 0)
                       for k in ("acv", "lcv", "mf", "midcap")) > 0 for i in members):
            continue
        for i in members:
            address = normalize_email(contacts[i].get("e"))
            if address:
                output[i] = hashlib.sha256(address.encode()).hexdigest()
    return output


def team_directory(contacts, groups, mapping=None, rows=()):
    import base64, gzip
    result = {}
    departments = {str(row.get("id")).lower(): str(row["department"]).strip()
                   for row in rows if row.get("department") and not row.get("isPrivate")
                   and not row.get("isUser") and row.get("isActive") is not False}
    for crd, contact in contacts.items():
        firm = str(contact.get("fc") or "").strip()
        if not firm:
            continue
        key = contact.get("pk") or contact.get("tm") or ""
        name = (groups.get(key) or {}).get("n") or contact.get("tn") or ""
        act_name = departments.get(str((mapping or {}).get(crd, "")).lower())
        result[crd] = [firm, name, key]
        if act_name and act_name != name:
            result[crd].append(act_name)
    return base64.b64encode(gzip.compress(json.dumps(result, separators=(",", ":")).encode(),
                                        mtime=0)).decode("ascii")


def commentary_holdings(assets, contacts, groups):
    # Do not infer ACV from mutual fund ownership or ACT! Interest.
    out = {}
    for source in ("advisors", "act_contacts"):
        for key, book in assets.get(source, {}).items():
            own = [k for k in ("acv", "lcv") if float(book.get(k) or 0) > 0]
            if own:
                out[key] = {"individual": own}
    for group_id, group in groups.items():
        members = {str(m[0]) for m in group.get("m", []) if m}
        members = {i for i in members if (contacts.get(i, {}).get("pk") or
                   contacts.get(i, {}).get("tm")) == group_id}
        team = sorted({s for i in members for s in out.get(i, {}).get("individual", [])})
        if team:
            for i in members:
                if i not in out:
                    out[i] = {"team": team}
    return out


def main() -> None:
    mapping, manifest = approved_pairs()
    from act_address_review import build_address_reviews, build_contact_create_profiles, build_crm_directory
    from build_contacts import load_rosters, owner_by_contact_id
    rows = source_rows(manifest)
    web = ROOT / 'webapp/data'
    book = json.loads((web / 'contacts.json').read_text(encoding='utf-8'))
    contacts = book['advisors']
    groups = {**(book.get('teams') or {}), **(book.get('practices') or {})}
    employment = pd.read_parquet(ROOT / 'data/output/advisor_employments.parquet',
                                 columns=['advisor_crd', 'firm_crd']).fillna('')
    pairs = set(zip(employment['advisor_crd'].astype(str), employment['firm_crd'].astype(str)))
    roster_rows = load_rosters().to_dict('records')
    reviews = build_address_reviews(mapping, contacts, rows, roster_rows, pairs)
    create_profiles = build_contact_create_profiles(mapping, contacts, roster_rows, pairs)
    directory = build_crm_directory(mapping, rows,
                                    json.loads((web / 'geo_index.json').read_text(encoding='utf-8'))['zips'],
                                    contacts)
    activity = activity_pairs(manifest, mapping, rows, contacts)
    crm_ids, crm_emails = crm_activity_routes(directory, rows, contacts)
    act_source = (manifest.get("actSource") or {}).get("file", "")
    pinned = ROOT / "data" / "raw" / pathlib.Path(act_source).name
    owners = {str(key).lower(): value for key, value in owner_by_contact_id(pinned).items()}
    for contact in directory["contacts"]:
        owner = owners.get(crm_ids.get(contact["contactKey"], ""))
        if owner:
            contact["owner"] = owner
    payload = {
        "note": ("contacts holds CRD-approved identity routes. activity_contacts "
                 "holds separate one-to-one exact-email routes for mirroring "
                 "actual app activity only; it grants no SEC identity authority."),
        "built_utc": manifest.get("generatedUtc", ""),
        "identity_manifest_hash": manifest.get("contentHash", ""),
        "act_source": (manifest.get("actSource") or {}).get("file", ""),
        "act_source_sha256": (manifest.get("actSource") or {}).get("sha256", ""),
        "contacts": mapping,
    }
    assets = json.loads((web / "act_assets.json").read_text(encoding="utf-8"))
    # Only an approved ACT! identity or the ACT! record itself can carry roles.
    role_ids = {str(v).lower(): k for k, v in {**mapping, **crm_ids}.items()}
    roles = {}
    interests = {}
    for row in rows:
        key = role_ids.get(str(row.get("id") or "").lower())
        if not key or row.get("isUser") or row.get("isPrivate") or row.get("isActive") is False:
            continue
        custom = row.get("customFields") or {}
        selected = {v.strip().lower() for v in str(custom.get("product_interest") or "").split(";")}
        strategies = [code for name, code in (("all", "acv"), ("large", "lcv")) if name in selected]
        if strategies:
            interests[key] = strategies
        tags = [tag for tag, field in (("key", "key_contact"), ("dd", "analyst"))
                if custom.get(field) is True]
        if tags:
            roles[key] = {"tags": tags, "name": row.get("fullName") or ""}
    import act_quality
    from collections import defaultdict
    team_names = defaultdict(set)
    for row in rows:
        if not row.get("isPrivate") and not row.get("isUser") and row.get("department") and row.get("company"):
            team_names[row["company"].strip().lower()].add(row["department"].strip())
    # Small private index separate from the approved email registry. No addresses or emails.
    payload["team_directory"] = team_directory(contacts, groups, mapping, rows)
    payload["team_choices"] = {firm: sorted(names) for firm, names in team_names.items()}
    payload["quality"] = act_quality.reconciliation(rows, owners, assets)
    payload["quality_roster_matches"] = {}
    payload["quality_candidates"] = act_quality.candidates(
        json.loads((web / "advisor_index.json").read_bytes()), contacts, roster_rows, pairs, payload["quality_roster_matches"])
    payload["act_roles"] = roles
    payload["product_interests"] = interests
    payload["commentary_holdings"] = commentary_holdings(assets, contacts, groups)
    payload["asset_email_hashes"] = asset_email_hashes(assets, contacts, directory, groups)
    payload.update(address_review=reviews, crm_directory=directory, activity_contacts=activity,
                   contact_create_profiles=create_profiles, crm_contact_ids=crm_ids,
                   crm_contact_emails=crm_emails)
    payload['contact_source_sha256'] = sha256_file(
        ROOT / 'webapp' / 'data' / 'contacts.json')
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(payload, separators=(",", ":"), sort_keys=True),
                   encoding="utf-8")
    print(f'[*] wrote {OUT}: {len(mapping):,} approved Act routes')


if __name__ == "__main__":
    main()

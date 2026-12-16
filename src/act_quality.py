"""Private ACT! attribution and independent roster evidence for admin review."""
import base64
import gzip
import json
from collections import defaultdict
from act_address_review import crm_contact_key, from_roster, usable, text


def pack(obj):
    blob = json.dumps(obj, separators=(',', ':'), ensure_ascii=False).encode()
    return base64.b64encode(gzip.compress(blob, compresslevel=3, mtime=0)).decode()


def reconciliation(rows, owners, assets):
    from act_book import build, slots
    from build_act_assets import account_vector
    accounts = build(rows)[0]
    people, holders = {}, defaultdict(set)
    for row in rows:
        aid = str(row.get('id') or '').lower()
        if not aid:
            continue
        fields = row.get('customFields') or {}
        key = crm_contact_key(aid)
        for code, *_ in slots(fields):
            if code:
                holders[code].add(key)
        if row.get('isPrivate') or row.get('isUser'):
            continue
        addr = row.get('businessAddress') or {}
        people[key] = [aid, text(row.get('fullName')), text(row.get('company')),
                       owners.get(aid, ''), text(fields.get('crd')), text(row.get('emailAddress')),
                       text(addr.get('city')), text(addr.get('state')), row.get('isActive') is False]
    # Reuse the exact broker-code order chosen during publication. No raw
    # account identifiers enter the public map. Exceptions stay in the private admin lookup.
    from build_act_assets import load_economic_links, approved_link_map
    _, _, links, manifest = load_economic_links()
    if manifest['contentHash'] != assets['economic_manifest_hash']:
        raise ValueError('The ACT! economic ledger changed during the build')
    mapped = {crm_contact_key(str(aid).lower()) for aid, (crd, _) in
              approved_link_map(links.to_dict('records')).items() if crd in assets['advisors']}
    mapped.update(assets['act_contacts'])
    codes = sorted(code for code in accounts if holders[code] & mapped)
    if len(codes) != len(assets['accounts']):
        raise ValueError('Rebuild ACT! asset placement before preparing coverage')
    offsets = {code: i for i, code in enumerate(codes)}
    linked = {i for r in assets['advisors'].values() for i in r['ix']}
    records = []
    for code, acc in sorted(accounts.items()):
        i = offsets.get(code)
        records.append([account_vector(acc)[:4], assets['accounts'][i][:4] if i is not None else [],
                        i in linked, sorted(holders[code])])
    for i, product in enumerate(("acv", "lcv", "mf", "midcap")):
        for column, key in ((0, "source_totals"), (1, "totals")):
            total = sum(record[column][i] for record in records if record[column])
            if abs(total - assets[key][product]) > .01:
                raise ValueError(f"ACT! coverage mismatch for {key} {product}")
    from act_book import account_value_conflicts
    discrepancies = []
    for issue in account_value_conflicts(rows):
        copies = []
        for entry in issue["copies"]:
            key = crm_contact_key(entry["contact_id"].lower())
            copies.append(dict(key=key if key in people else "",
                               amounts=[int(round(entry[k] * 100)) for k in ("value", "allcap", "largecap")]))
        discrepancies.append(dict(code=issue["account_code"], copies=copies))
    return pack(dict(people=people, accounts=records, discrepancies=discrepancies,
                     source=assets['source'], asOf=assets['as_of']))


def candidates(index, contacts, roster, employment, roster_matches=None):
    # Keep the independent directory separate from ACT!-enriched contact fields.
    from re import sub
    from collections import Counter
    from identity_normalize import normalize_email, is_generic_email
    claims = Counter(normalize_email(row.get('e')) for row in contacts.values())
    def digits(r):
        return sub(r"\D", "", text(r.get("phone")))[-10:]
    lines = defaultdict(set)
    by_name = defaultdict(list)
    stated = defaultdict(list)
    by_email = defaultdict(list)
    for r in roster:
        name = ' '.join(text(r.get('name')).lower().split())
        if text(r.get("given_crd")):
            stated[text(r["given_crd"])].append(r)
        email = text(r.get("email")).lower()
        lines[digits(r)].add(email or name)
        if email:
            by_email[(text(r.get("firm_crd")), email)].append(r)
        if name:
            by_name[(text(r.get('firm_crd')), name)].append(r)
    out = {}
    for a in index['advisors']:
        crd, name, firm, state, city = a[:5]
        crd = str(crd)
        if crd in out:
            continue
        contact = contacts.get(crd, {})
        fc = text(contact.get('fc'))
        item = [name, index['firms'][firm], index['cities'][city] if city is not None and city >= 0 else '', state]
        options = by_name.get((fc, ' '.join(name.lower().split())), [])
        options = [r for r in options if not text(r.get("given_crd")) or text(r["given_crd"]) == crd]
        explicit = [r for r in stated.get(crd, ()) if (crd, text(r.get("firm_crd"))) in employment]
        email_rows = by_email.get((fc, text(contact.get("e")).lower()), [])
        email = normalize_email(contact.get("e"))
        one_person = (email and not is_generic_email(email) and claims[email] == 1 and
                      contact.get("t") in ("confirmed", "high") and
                      all(text(r.get("given_crd")) in ("", crd) for r in email_rows))
        agreeing = []
        for email_row in email_rows:
            names = set(sub("[^a-z ]", " ", text(email_row.get("name")).lower()).split())
            tokens = sub("[^a-z ]", " ", name.lower()).split()
            if (len(tokens) >= 2 and tokens[0] in names and tokens[-1] in names
                    and text(email_row.get("given_crd")) in ("", crd)):
                agreeing.append(email_row)
        if one_person and email_rows:
            # Offer independent evidence for review even when the nickname,
            # surname or office changed. Never grant an identity here.
            agreeing = email_rows
        if agreeing and len(agreeing) == len(email_rows):
            options = [agreeing[0]]
        if len(explicit) == 1:
            options = explicit
            fc = text(options[0].get("firm_crd"))
        if len(options) == 1 and (crd, fc) in employment:
            r = options[0]
            evidence = agreeing if r in agreeing and len(agreeing) == len(email_rows) else [r]
            offices = [from_roster(row) for row in evidence if usable(from_roster(row))]
            address = offices[0] if offices and all(o == offices[0] for o in offices) else {}
            # Prefer a documented individual line over a shared switchboard.
            r = next((row for row in evidence if text(row.get("phone_kind")) == "direct"
                      and len(lines[digits(row)]) == 1 and len(digits(row)) == 10), r)
            direct = ((text(r.get("phone_kind")).lower() == "direct" or
                       (contact.get("wk") == "direct" and
                        sub(r"\D", "", text(contact.get("w")))[-10:] == digits(r))) and
                      len(digits(r)) == 10 and len(lines[digits(r)]) == 1)
            details = dict(direct=direct, emailAddress=text(r.get('email')), businessPhone=digits(r) if len(digits(r)) == 10 else "",
                           department=text(r.get('team')), jobTitle=text(r.get('title')),
                           businessAddress=address if usable(address) else None,
                           source=', '.join(sorted({text(row.get('source_file')) for row in evidence})))
            item.append({k: v for k, v in details.items() if v})
        out[crd] = item
    if roster_matches is not None:
        # Compare against the source mailbox even if the published map uses
        # a different ACT! override. Repeated profile/branch rows count once.
        owners = defaultdict(set)
        for crd, item in out.items():
            if len(item) > 4:
                addr = normalize_email(item[4].get("emailAddress"))
                if addr and not is_generic_email(addr):
                    owners[addr].add(crd)
        firms = defaultdict(set)
        for (firm, addr), group in by_email.items():
            if addr in owners:
                firms[addr].add(firm)
                owners[addr].update(text(r.get("given_crd")) for r in group if text(r.get("given_crd")))
        roster_matches.update({addr: next(iter(ids)) for addr, ids in owners.items()
                               if len(ids) == 1 and len(firms[addr]) == 1})
    return pack(out)

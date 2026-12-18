(function (root) {
  "use strict";
  const products = [
    ["ACV", "All-Cap Value", "acv"], ["LCV", "Large-Cap Value", "lcv"],
    ["EICIX", "EIC Value Fund — Institutional Class", "mf"], ["MCV", "Mid-Cap Value", "midcap"],
  ];
  const discussionProducts = [...products, ["ETF", "Exchange-traded fund"]];
  const results = {
    connected: "Connected", voicemail: "Voicemail", "no-answer": "No answer",
    callback: "Call back requested", "wrong-number": "Wrong number",
    "do-not-call": "Do not call", received: "Call received",
  };
  const icons = {
    call: '<path d="M5 4h4l2 5-2 2c1 3 2 4 5 5l2-2 4 2v4C9 22 2 12 5 4z"/>',
    meeting: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',
    email: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 7 8 6 8-6"/>',
    search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/>',
    other: '<path d="M6 4h12v16H6zM9 9h6m-6 4h6"/>',
  };
  const escape = value => String(value ?? "").replace(/[&<>"']/g,
    char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const icon = kind => '<svg viewBox="0 0 24 24" aria-hidden="true">' + (icons[kind] || icons.other) + '</svg>';
  const controllers = new WeakMap();
  const drafts = new Map();
  const recent = new Map();
  let nextForm = 0;
  let staff;
  let colleagueRequest;
  const colleagueActivity = new Map();
  const teammateActivity = new Map();
  const teammatePending = new Set();
  let positionOpenPicker;
  let defaults = {};
  const dateText = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
  const clockText = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  const dateOnlyText = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  const olderDateText = new Intl.DateTimeFormat("en-US", { month:"short", day:"numeric", year:"numeric", timeZone:"UTC" });
  const months = new Intl.DateTimeFormat(undefined, { month: "long" });
  const monthsWithYear = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
  const historyTabs = [["all","All"],["call","Calls"],["meeting","Meetings"],["email","Emails"]];
  const searchKey = value => String(value || "").normalize("NFD").replace(/\p{M}/gu, "")
    .toLowerCase().trim();
  const staffKey = value => searchKey(value).replace(/^(?:mr|mrs|ms|miss|dr|prof)\.?\s+/i, "");
  function plainText(s) {
    const raw = String(s || "");
    // Most rows are already plain -- our own notes, and Act! subjects. Skip
    // the parser entirely rather than paying for it on every row.
    if (!/[<&]/.test(raw)) return raw.trim();
    let doc;
    try {
      doc = new DOMParser().parseFromString(raw, "text/html");
    } catch { return raw.trim(); }
    // These carry text that is NOT content. A pasted Outlook signature brings
    // a <style> block with it, and textContent would happily return the CSS.
    doc.querySelectorAll("style, script, head, title").forEach((n) => n.remove());
    // `break` as well as `br`: Act! emits a non-standard <break> tag, which
    // textContent would silently close up, joining two lines into one.
    //
    // UNWRAPPED, NOT REPLACED, and the difference is not cosmetic. `<br>` is a
    // void element with no children, so replacing it is harmless. `<break>` is
    // not a real tag, so the parser treats it as an ordinary open element and
    // nests EVERYTHING AFTER IT inside it -- and replaceWith() then deletes
    // the node together with its children. That silently ate the rest of a
    // note: "Assistant is Dana." vanished with the tag that preceded it, and
    // the output looked entirely clean while missing a line.
    doc.querySelectorAll("br, break").forEach((n) => {
      n.before("\n");
      while (n.firstChild) n.parentNode.insertBefore(n.firstChild, n);
      n.remove();
    });
    doc.querySelectorAll("p, div, li, tr, blockquote, h1, h2, h3, h4, h5, h6")
      .forEach((n) => n.append("\n"));
    return (doc.body.textContent || "")
      .replace(/ /g, " ")        // &nbsp; is a space, not a glyph
      .replace(/[ \t]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\n{3,}/g, "\n\n")     // keep a paragraph break, drop the rest
      .trim();
  }

  const matchKey = person => person.kind + ":" + String(person.id).toLowerCase();

  function shortName(fullName, usedName) {
    const shown = String(fullName || "").trim();
    const alias = shown.match(/\(([^()]+)\)/)?.[1]?.trim().split(/\s+/)[0];
    const parts = shown.replace(/\([^()]*\)/g, "").trim().split(/\s+/);
    if (parts.length > 2 && /^(?:jr|sr|ii|iii|iv|v)\.?$/i.test(parts.at(-1))) parts.pop();
    if (parts.length < 2 || shown.includes("@")) return shown;
    const given = usedName || alias || parts.slice(0, -1).find(part => /^\p{L}{2}/u.test(part)) || parts[0];
    const last = Array.from(parts.at(-1))[0];
    return given + " " + last.toUpperCase() + ".";
  }

  function attendeeChip(fullName, removeKey, usedName) {
    const label = escape(shortName(fullName, usedName));
    const title = escape(fullName);
    return removeKey ? `<button type="button" data-ca-remove="${escape(removeKey)}" class="ca-chip"
      title="${title}" aria-label="Remove ${title}">${highlight}${label}<span aria-hidden="true">×</span></button>`
      : `<span class="ca-chip" title="${title}">${highlight}${label}</span>`;
  }
  const staticSlot = '<section class="ca" data-contact-activity aria-label="Contact activity"></section>';
  const highlight = '<span class="ca-check" aria-hidden="true">✓</span>';

  async function request(url, options) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || "Activity could not be loaded.");
    return data;
  }

  let materialRequest;
  const materialNames = new Map();
  function materialTag(name) {
    const title = name.toUpperCase().replace(/\bEIC\b/g,"").replace(/ALL[- ]CAP VALUE/g,"ACV")
      .replace(/LARGE[- ]CAP VALUE/g,"LCV").replace(/MID[- ]CAP VALUE/g,"MCV")
      .replace(/\bAND\b/g,"&");
    const words = title.match(/[A-Z0-9]+|&/g) || [];
    const strategy = ["ACV","LCV","MCV","EICIX","ETF"].includes(words[0]) ? words.shift() : "";
    const short = words.length === 1 ? words[0] : words.map(w => w[0]).join("");
    return [strategy,short].filter(Boolean).join("-").slice(0,20);
  }
  function localDay(offset = 0) {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    return new Date(date.getTime() - date.getTimezoneOffset()*60000).toISOString().slice(0,10);
  }
  const lookbackDays = 14;
  const weekdayDate = new Intl.DateTimeFormat("en-US", {weekday:"short",month:"short",day:"numeric",timeZone:"UTC"});
  function activityDayControl(selected) {
    const days = Array.from({length:lookbackDays + 1}, (_,i) => localDay(-i));
    const stale = selected && !days.includes(selected);
    return `<label class="ca-inline"><span class="ca-label">Date</span>
      <select required data-ca-day>
        ${stale ? '<option value="" selected disabled>Choose a date</option>' : ""}
        ${days.map((day,i) => {
          const date = new Date(day);
          const label = i < 2 ? (i ? "Yesterday" : "Today") + " &middot; " + dateOnlyText.format(date) : weekdayDate.format(date);
          return `<option value="${day}"${day === selected ? " selected" : ""}>${label}</option>`;
        }).join("")}
      </select>
    </label>`;
  }
  function loadStaff() {
    if (!staff) staff = request("/api/log?staff=1").then(data => {
      if (!Array.isArray(data.people)) staff = null;
      return data;
    }).catch(error => { staff = null; throw error; });
    return staff;
  }

  function rememberColleagues(entries) {
    for (const [id, at] of entries) {
      if (id && at && (!colleagueActivity.has(id) || at > colleagueActivity.get(id)))
        colleagueActivity.set(id, at);
    }
  }

  function loadColleagueActivity() {
    if (!colleagueRequest) colleagueRequest = request("/api/log?attendee_recents=1&colleagues=1")
      .then(data => rememberColleagues(data.colleagues || []))
      .catch(() => { colleagueRequest = null; });
    return colleagueRequest;
  }

  async function loadTeammateActivity(team, onUpdate) {
    const keys = [...new Set(team.map(person => String(person.id)))].filter(key => key
      && !teammatePending.has(key) && (!teammateActivity.has(key) || Date.now() - teammateActivity.get(key).checkedAt > 120000));
    for (const key of keys) teammatePending.add(key);
    try {
      for (let i = 0; i < keys.length; i += 12) {
        const batch = keys.slice(i, i + 12);
        const params = new URLSearchParams({ attendee_recents:"1", teammates:batch.join(",") });
        const data = await request("/api/log?" + params).catch(() => null);
        if (!data) continue;
        const latest = new Map(data.teammates || []);
        for (const key of batch) {
          if (teammateActivity.size >= 240) teammateActivity.delete(teammateActivity.keys().next().value);
          teammateActivity.set(key, { at:latest.get(key) || "", checkedAt:Date.now() });
        }
        onUpdate();
      }
    } finally {
      for (const key of keys) teammatePending.delete(key);
    }
  }

  function ago(value) {
    const at = new Date(value);
    if (!Number.isFinite(at.getTime())) return "";
    const localDay = date => new Date(date.getFullYear(),date.getMonth(),date.getDate());
    const days = Math.round((localDay(new Date()) - localDay(at)) / 86400000);
    if (days === 0) return "today";
    if (days === 1) return "yesterday";
    return dateText.format(at);
  }

  function nameBy(user) {
    const value = String(user || "");
    return value.endsWith("@eicatlanta.com") ? value.slice(0, -15) : value;
  }

  function callOutcome(label) {
    const value = plainText(label).replace(/^call\b[\s·:-]*/i, "");
    switch (value.toLowerCase().replace(/-/g, " ")) {
      case "connected": case "completed": return "Connected";
      case "vm": case "left message": case "voicemail": return "Voicemail";
      case "attempted": case "no answer": case "no ans.": return "No answer";
      default: return value;
    }
  }

  function syncChip(row, compact = false) {
    if (!["needs-review", "pending"].includes(row.status)) return "";
    const label = row.status === "needs-review" ? "Needs attention" : compact ? "Pending" : "ACT! sync pending";
    return row.status === "needs-review" && !compact
      ? `<button type="button" class="ca-sync-chip" data-status="needs-review" data-ca-sync-detail aria-expanded="false">${label}</button>`
      : `<span class="ca-sync-chip" data-status="${row.status}">${label}</span>`;
  }

  function syncDetail(row, compact = false) {
    if (row.status === "written") return '<p class="ca-row-meta">Synced to ACT!</p>';
    if (row.status !== "needs-review") return "";
    return `<div class="ca-sync-detail"${compact ? "" : " hidden"}><p>${escape(row.syncReason || "Check the activity in ACT!.")}</p>
      ${row.canRetrySync ? `<button type="button" class="ca-text" data-ca-sync-retry="${escape(row.id.slice(9))}">Retry ACT! sync</button>` : ""}
    </div>`;
  }

  function renderRows(rows, full, personName, expandedNotes, freshId, fieldKey) {
    return rows.map(row => {
      const date = new Date(row.at);
      const when = Number.isFinite(date.getTime()) ? row.occurredOn
        ? dateOnlyText.format(new Date(row.occurredOn + "T12:00:00Z"))
        : dateText.format(date) : "";
      const by = row.source === "ACT!" ? plainText(row.by) : row.by;
      const label = row.source === "ACT!" ? plainText(row.label) : row.label;
      const fresh = row.id === freshId;
      const author = personName(by);
      const meta = fresh ? ["Just now", shortName(author)].filter(Boolean).join(" · ")
        : [when, author].filter(Boolean).join(" · ");
      const exactTime = Number.isFinite(date.getTime()) && !row.occurredOn ? clockText.format(date) : "";
      const detail = [when, exactTime, personName(by)].filter(Boolean).join(" · ");
      const captured = row.kind === "email" && String(row.source || "").startsWith("Outlook");
      let type = label;
      if (row.kind === "meeting") type = "Meeting";
      if (row.kind === "email") type = row.exchange ? "Email exchange" : "Email";
      if (row.kind === "call") {
        const result = callOutcome(label);
        type = result ? "Call · " + result : "Call";
      }
      const tags = [...(row.products || []), ...(row.materials || []), row.legacyTag, row.phoneReview && "Number reported: " + row.phoneReview].filter(Boolean);
      const rawNote = row.source === "ACT!" ? plainText(row.note) : String(row.note || "");
      const subject = (row.source === "ACT!" ? plainText(row.subject) : String(row.subject || ""))
        || (captured ? rawNote : "");
      const note = row.noteBody !== undefined ? plainText(row.noteBody) : captured ? "" : rawNote;
      const expanded = expandedNotes.has(row.id);
      const attendeeNames = (row.attendees || []).map(person =>
        person.kind === "internal_user" ? personName(person.name) : person.name);
      const fieldAttendees = fieldKey ? (row.attendees || []).filter(person =>
        person.id !== fieldKey && personName(person.name) !== author).map(person => shortName(personName(person.name))) : [];
      const fieldTags = [...(row.products || []),
        fieldAttendees.length ? "with " + fieldAttendees.join(", ") : row.contactLabel && "with " + row.contactLabel].filter(Boolean);
      return `<li class="ca-row${fresh ? " ca-row-fresh" : ""}" data-activity-kind="${escape(row.kind)}" data-ca-entry="${escape(row.id)}">
        <span class="ca-row-icon">${icon(row.kind)}</span>
        <div class="ca-row-content">
          <div class="ca-row-line"><span class="ca-row-type" title="${escape(label)}"><strong>${escape(type)}</strong>${captured
            ? '<span class="ca-captured"> · auto-captured</span>' : ""}</span>
            <span class="ca-row-date" title="${escape(detail)}">${escape(meta)}</span></div>
          ${syncChip(row)}${syncDetail(row)}
          ${subject ? `<p class="ca-row-subject">${escape(subject)}</p>` : ""}
          ${note ? `<p class="ca-row-note${expanded ? " ca-note-expanded" : ""}">${escape(note)}</p>
            <button type="button" class="ca-note-toggle" data-ca-note-toggle aria-expanded="${expanded}"${expanded ? "" : " hidden"}>
              ${expanded ? "Less" : "More"}</button>` : ""}
          ${fieldKey && fieldTags.length ? `<p class="ca-row-meta">${escape(fieldTags.join(" · "))}</p>` : ""}
          ${full && !fieldKey ? `<div class="ca-row-meta">${escape([row.source, ...tags,
            attendeeNames.join(", ")].filter(Boolean).join(" · "))}</div>` : ""}
          ${row.messageId ? `<button type="button" class="ca-text ca-view" data-ca-message="${escape(row.messageId)}"
            aria-label="${row.canReply ? "Open email and reply" : "Open email"}">${row.canReply ? "Reply" : "View"}</button>` : ""}
        </div>
      </li>`;
    }).join("");
  }

  function compactRow(row, personName, freshId, opened, desktop) {
    const day = row.occurredOn || String(row.at || "").slice(0, 10);
    const date = new Date(day + "T12:00:00Z");
    const when = Number.isFinite(date.getTime())
      ? (date.getUTCFullYear() === new Date().getFullYear() ? dateOnlyText : olderDateText).format(date) : "";
    const inbound = row.direction === "inbound" || /^(?:e-?mail|call) received/i.test(row.label);
    const outbound = row.direction === "outbound" || /^(?:e-?mail sent|call made)/i.test(row.label)
      || (row.kind === "call" && row.source === "Map" && !inbound);
    const kind = row.exchange ? "Email exchange" : (inbound ? "Inbound " : outbound ? "Outbound " : "")
      + (row.kind === "meeting" ? "Meeting" : inbound || outbound ? row.kind : row.kind === "call" ? "Call" : "Email");
    const result = row.kind === "call" ? callOutcome(row.label) : "";
    const subject = plainText(row.subject);
    const note = plainText(row.noteBody ?? row.note);
    const meta = [personName(row.by), ...(row.products || []),
      ...(row.attendees || []).map(person => personName(person.name))].filter(Boolean).join(" · ");
    return `<li class="ca-compact-item${row.id === freshId ? ' ca-row-fresh' : ''}">
      <details data-ca-compact-entry="${escape(row.id)}"${opened ? " open" : ""}>
        <summary class="${inbound ? 'ca-inbound' : ''}">${icon(row.kind)}<strong>${kind}${desktop && result ? ` <span class="ca-desk-result">· ${escape(result)}</span>` : ""}</strong>
          <time>${escape(desktop ? [when,personName(row.by)].filter(Boolean).join(" · ") : when)}</time>
          ${(!desktop && result) || syncChip(row,true) ? `<span class="ca-preview-meta">${!desktop && result ? `<span class="ca-compact-result">${escape(result)}</span>` : ""} ${syncChip(row,true)}</span>` : ""}
          ${subject || note ? `<span class="ca-compact-note">${escape(subject || note)}</span>` : ""}</summary>
        <div class="ca-compact-detail">
          ${result ? `<strong>${escape(result)}</strong>` : ""}
          ${syncDetail(row, true)}
          ${subject && subject !== note ? `<strong>${escape(subject)}</strong>` : ""}
          ${note ? `<p>${escape(note)}</p>` : ""}
          ${meta ? `<p class="ca-row-meta">${escape(meta)}</p>` : ""}
          ${row.messageId ? `<button type="button" class="ca-text" data-ca-message="${escape(row.messageId)}">Open email</button>` : ""}
        </div>
      </details>
    </li>`;
  }

  function fitNoteLinks(container) {
    for (const button of container.querySelectorAll("[data-ca-note-toggle]")) {
      const note = button.previousElementSibling;
      button.hidden = button.getAttribute("aria-expanded") !== "true" && note.scrollHeight <= note.clientHeight + 1;
    }
  }

  const notesSizer = new ResizeObserver(entries => {
    for (const { target } of entries) {
      if (target.isConnected) fitNoteLinks(target);
      else notesSizer.unobserve(target);
    }
  });

  function hint(label, message, className = "", accessibleName = message) {
    return `<details class="ca-hint ${className}">
      <summary title="${escape(message)}" aria-label="${escape(accessibleName)}">${label}</summary>
      <span class="ca-hint-text">${escape(message)}</span></details>`;
  }

  function inlineAssets(rows, amount) {
    const columns = [...rows].reverse();
    const strategies = products.filter(([, , key]) => columns.some(row => row.book[key] > 0));
    if (!strategies.length) return "";
    const line = (label, key, total) => `<tr${total ? ' class="ca-sum"' : ""}>
      <th scope="row">${label}</th>${columns.map(({book, detail, total:sum}) => {
        const value = key ? book[key] : sum;
        if (!(value > 0)) return '<td class="ca-assets-empty">—</td>';
        return `<td>${total ? `<button type="button" class="ca-assets-total-hint" data-card-icon-label
          aria-label="${amount(value)} · ${escape(detail)}" title="${escape(detail)}">${amount(value)}</button>` : amount(value)}</td>`;
      }).join("")}</tr>`;
    return `<table class="ca-assets ca-assets-inline" aria-label="EIC assets">
      <thead><tr><th scope="col">EIC Assets</th>${columns.map(row =>
        `<th scope="col">${row.label === "TEAM" ? "Team" : "Individual"}${row.warning || ""}</th>`).join("")}</tr></thead>
      <tbody>${strategies.map(([code,name,key]) => line(
        `<abbr tabindex="0" data-card-icon-label aria-label="${escape(name)}" title="${escape(name)}">${code}</abbr>`,
        key, strategies.length === 1)).join("")}
        ${strategies.length > 1 ? line("Total", null, true) : ""}</tbody></table>`;
  }

  function assets(rows, money, compact = false) {
    if (!rows.length) return "";
    const amount = value => value > 0 ? escape(money(value)) : "&mdash;";
    if (compact) return inlineAssets(rows, amount);
    const field = document.body.classList.contains("field-app");
    return `<table class="ca-assets${field ? " ca-assets-field" : ""}" aria-label="EIC assets">
      <thead><tr><th scope="col">${field ? "Assets" : '<span class="ca-sr">Scope</span>'}</th>
        <th scope="col" class="ca-assets-total-col">Total</th>
        ${products.map(([code, name]) => `<th scope="col" title="${escape(name)}">
          <abbr title="${escape(name)}">${code}</abbr></th>`).join("")}</tr></thead>
      <tbody>${rows.map(({ label, book, total, detail, warning = "" }) => {
        const scope = escape(field ? label[0] + label.slice(1).toLowerCase() : label) + warning;
        const value = hint(amount(total), detail, "ca-asset-total");
        return `<tr><th scope="row">${scope}</th><td class="ca-assets-total-col">${value}</td>
        ${products.map(([, , field]) => `<td>${amount(book[field])}</td>`).join("")}</tr>`;
      }).join("")}</tbody>
    </table>`;
  }

  function mount(host, options) {
    if (!host || !options?.crd) return;
    const config = { ...defaults, ...options };
    const reviewOwner = config.reviewOwner || config.ownerEmail?.(config.owner);
    const crd = String(config.crd);
    const field = document.body.classList.contains("field-app");
    const inline = !!config.inline;
    host.classList.toggle("ca-field", field);
    host.classList.toggle("ca-inline-activity", !!inline);
    let staffData;
    const me = () => staffData?.self?.id ? staffData.self : config.me?.() || {};
    function personName(value) {
      const key = staffKey(value);
      const person = staffData?.people?.find(item =>
        [item.id, item.name, ...(item.aliases || [])].some(alias => staffKey(alias) === key));
      return person?.name || nameBy(value);
    }
    const selfName = () => personName(me().name || me().id) || "You";
    const card = { kind: "contact", id: crd, name: config.name || crd, email: config.email || "" };
    let state = config.historyOnly ? null : drafts.get(crd) || null;
    let data;
    let fullData;
    let filter = "all";
    let historyExpanded = false;
    let inlineRows = [];
    let historyQuery = "";
    let saving = false;
    let savedPreview;
    let savedTimer;
    let openedFrom;
    let loading = 0;
    let searchToken = 0;
    let searchTimer;
    let choices = [];
    const expandedGroups = new Set();
    let otherContacts = [];
    let contactSearchPending = false;
    let contactSearchUnavailable = false;
    let team = config.team || [];
    const formId = "ca-form-" + ++nextForm;
    const panel = host.closest(".firm-overview-body, #sheetInner, .act-dialog-body") || host;
    host.innerHTML = `<div class="ca-heading"><h3>Activity</h3><span data-ca-last${inline ? " hidden" : ""}></span></div>
      <div class="ca-actions" role="group" aria-label="Log activity">
        <button type="button" data-ca-open="meeting" aria-label="Log meeting" aria-pressed="false">${inline ? "+ " : icon("meeting")}Meeting</button>
        <button type="button" data-ca-open="call" aria-label="Log call" aria-pressed="false">${inline ? "+ " : icon("call")}Call</button>
        <button type="button" data-ca-open="email" aria-label="Log email" aria-pressed="false">${inline ? "+ " : icon("email")}Email</button>
        <span class="ca-action-divider" aria-hidden="true"></span>
        <span class="ca-action-divider" aria-hidden="true"></span>
      </div>
      <div data-ca-form></div><p class="ca-status" role="status" hidden></p>
      ${field || inline ? `<div class="ca-history-tabs" role="group" aria-label="Filter activity">
        ${historyTabs.map(([kind,label]) => `<button type="button" data-ca-filter="${kind}"
          aria-pressed="${kind === "all"}">${label}</button>`).join("")}
      </div><div class="ca-history-search" hidden>${icon("search")}
        <input type="search" data-ca-history-search aria-label="Search notes" placeholder="Search notes" autocomplete="off">
      </div>` : ""}
      <div data-ca-recent> ${inline ? '<div class="ca-skeleton" role="status" aria-label="Loading activity"></div>' : '<p class="ca-empty">Loading activity…</p>'}</div>
      ${field || inline ? `<button type="button" class="ca-show-history" data-ca-show-history aria-expanded="false" hidden></button>`
        : `<details class="ca-full"><summary>Full history <span aria-hidden="true">→</span></summary>
        <div class="ca-filters" role="group" aria-label="Filter activity">
          ${["All", "Calls", "Meetings", "Emails"].map((label, i) =>
            `<button type="button" data-ca-filter="${["all", "call", "meeting", "email"][i]}"
             aria-pressed="${String(!i)}">${label}</button>`).join("")}
        </div>
        <div data-ca-history></div>
      </details>`}
      <dialog class="ca-picker" aria-label="Add attendees">
        <div class="ca-picker-heading"><h4>Add attendees</h4>
          <button type="button" class="ca-picker-done" data-ca-done>Done</button>
        </div>
        <input type="search" data-ca-search aria-label="Search people" placeholder="Search people" autocomplete="off" autofocus>
        <div class="ca-picker-results" data-ca-choices></div>
        <p class="ca-picker-status" data-ca-picker-status role="status" hidden></p>
      </dialog>`;
    const footer = document.createElement("div");
    footer.className = "ca-footer";
    footer.hidden = true;
    footer.innerHTML = `<span class="ca-footer-status" data-ca-footer-status aria-hidden="true"></span>
      <button type="button" class="ca-cancel">Cancel</button>
      <button type="submit" class="ca-save" form="${formId}"></button>`;
    const region = host.querySelector("[data-ca-form]");
    if (inline) {
      const actions = host.querySelector(".ca-actions");
      for (const button of actions.querySelectorAll("button")) button.setAttribute("aria-label", "Log " + button.dataset.caOpen);
      if (config.historyOnly) actions.remove();
      else host.querySelector(".ca-heading").append(actions);
    }
    const picker = host.querySelector(".ca-picker");
    const sheet = field ? document.createElement("dialog") : null;
    if (sheet) {
      sheet.className = "ca-sheet";
      sheet.setAttribute("aria-labelledby", formId + "-title");
      sheet.innerHTML = '<span class="ca-sheet-handle" aria-hidden="true"></span>'
        + '<p class="ca-sheet-status" role="status" hidden></p>';
      region.before(sheet);
      sheet.append(region, sheet.querySelector(".ca-sheet-status"), footer, picker);
    } else panel.append(footer);
    const saveButton = footer.querySelector(".ca-save");
    const footerStatus = footer.querySelector("[data-ca-footer-status]");
    const cancelButton = footer.querySelector(".ca-cancel");
    const search = picker.querySelector("[data-ca-search]");
    const slot = picker.querySelector("[data-ca-choices]");
    const pickerStatus = picker.querySelector("[data-ca-picker-status]");
    const feed = host.querySelector("[data-ca-recent]");
    const history = host.querySelector("[data-ca-history]");
    const last = host.querySelector("[data-ca-last]");
    const full = host.querySelector(".ca-full");
    const searchHistory = host.querySelector("[data-ca-history-search]");
    const showHistory = host.querySelector("[data-ca-show-history]");
    const status = host.querySelector(".ca-status");
    const sheetStatus = sheet?.querySelector(".ca-sheet-status");
    const activeRequests = new Set();
    const expandedNotes = new Set();
    if (!inline) notesSizer.observe(feed);
    if (history) notesSizer.observe(history);

    function showStatus(message, isError = false) {
      status.hidden = !message || !!sheet?.open;
      status.classList.remove("ca-confirmation");
      if (sheetStatus) {
        sheetStatus.hidden = !message;
        sheetStatus.textContent = message;
        sheetStatus.classList.toggle("ca-error", isError);
      }
      status.textContent = message;
      status.classList.toggle("ca-error", isError);
      footerStatus.textContent = message;
      footer.classList.toggle("ca-footer-error", isError);
    }

    function begin(kind, dial, connected = false) {
      if (!state || state.kind !== kind || dial || connected) {
        const shared = state?.mode === "form" && !dial && kind!=="email" && state.kind!=="email" ? state : null;
        state = { id: crypto.randomUUID(), kind, mode: !connected && (dial || (field && kind === "call")) ? "prompt" : "form",
          result: connected ? "connected" : "", products: shared?.products || new Set(), attendees: shared?.attendees || new Map(),
          follow:shared?.follow || "", followDay:shared?.followDay || "", materials:shared?.materials || new Set(), day:shared?.day || "", note: shared?.note || "", dialedAt: dial?.at,
          phone: dial?.phone || config.phone || "", source: dial ? "dialer_prompt" : "manual",
          omittedDefaults: shared?.omittedDefaults || new Set(), more: false };
        if (kind !== "call") state.phone = "";
        drafts.set(crd, state);
      } else if (!field) {
        state.mode = "form";
      }
      openedFrom = sheet ? document.activeElement : null;
      showStatus("");
      renderForm();
      focusSheetTitle();
    }

    function focusSheetTitle() {
      if (sheet?.open) document.getElementById(formId + "-title")?.focus({ preventScroll:true });
    }

    function canDismiss() {
      return !(state?.note?.trim() || state?.materials?.size || state?.products?.size ||
        state?.attendees?.size || state?.follow) || confirm("Discard the unsaved activity?");
    }
    function closeForm() {
      drafts.delete(crd);
      state = null;
      if (picker.open) picker.close();
      if (sheet?.open) sheet.close();
      renderForm();
      const opener = openedFrom;
      openedFrom = null;
      if (sheet && opener?.isConnected) queueMicrotask(() => opener.focus({ preventScroll:true }));
    }

    function selectedResult(key) {
      const on = state.result === key;
      return `<button type="button" data-ca-result="${key}" aria-pressed="${on}">
        ${on ? highlight : ""}${results[key]}</button>`;
    }

    function resultControls() {
      const lower = state.more ? `<div class="ca-results-more">
        ${["callback","wrong-number","received","do-not-call"].map(key =>
          `<button type="button" data-ca-result="${key}" class="${key === "do-not-call" ? "ca-danger" : ""}">
            ${escape(results[key])}</button>`).join("")}
      </div>` : "";
      if (sheet) return `<div class="ca-result-grid" role="group" aria-label="Call result">
        ${["connected","voicemail","no-answer"].map(selectedResult).join("")}
      </div>
      <div class="ca-prompt-actions">
        <button type="button" class="ca-text" data-ca-cancel>Not now</button>
        <button type="button" class="ca-text" data-ca-more aria-expanded="${state.more}">
          More options <span aria-hidden="true">▾</span></button>
      </div>${lower}`;
      return `<div class="ca-result-grid" role="group" aria-label="Call result">
        ${["connected","voicemail","no-answer"].map(selectedResult).join("")}
        <button type="button" data-ca-more aria-expanded="${state.more}"
          class="${state.result && !["connected","voicemail","no-answer"].includes(state.result) ? "ca-selected" : ""}">
          ${state.result && !["connected","voicemail","no-answer"].includes(state.result)
            ? highlight + escape(results[state.result]) : "More ▾"}</button>
      </div>
      ${lower}`;
    }

    function fieldHeading(prompt) {
      const kind = state.kind;
      const title = kind==="email" ? "Log email exchange" : prompt ? "How did the call go?" : kind === "meeting" ? "Log meeting"
        : "Call · " + results[state.result];
      const dialTime = state.dialedAt ? "Dialed " + clockText.format(state.dialedAt) : "";
      return `<header class="ca-sheet-heading">
        <span class="ca-sheet-kind">${icon(kind)}</span>
        <div><h4 id="${formId}-title" tabindex="-1">${escape(title)}</h4>
        <p>${escape(card.name)}${dialTime
          ? ` · <span class="ca-dial-time">${escape(dialTime)}</span>` : ""}</p></div>
        ${!prompt && kind === "call" && !config.saveConnected ? '<button type="button" class="ca-text" data-ca-change>Change</button>' : ""}
      </header>`;
    }

    function defaultAttendees() {
      const omitted = state.omittedDefaults;
      return [
        omitted.has("contact") ? "" : attendeeChip(card.name, sheet ? "contact" : "", config.usedName),
        omitted.has("self") ? "" : attendeeChip(selfName(), sheet ? "self" : ""),
      ].join("");
    }

    function renderForm() {
      summary();
      host.querySelectorAll("[data-ca-open]").forEach(button => {
        button.setAttribute("aria-pressed", String(button.dataset.caOpen === state?.kind));
        button.disabled = saving;
      });
      footer.hidden = state?.mode !== "form";
      if (!state) { region.replaceChildren(); return; }
      const scroll = region.dataset.mode === state.mode ? region.scrollTop : 0;
      region.dataset.mode = state.mode;
      const showSheet = () => {
        region.scrollTop = scroll;
        if (sheet && !sheet.open && host.isConnected) sheet.showModal();
        if (saving) region.querySelectorAll("button, textarea, input").forEach(el => { el.disabled = true; });
      };
      saveButton.textContent = saving ? "Saving…" : state.kind==="email" ? "Log to ACT!" : "Save " + state.kind;
      saveButton.disabled = saving || (state.kind==="email" && !state.note.trim()) || (state.kind === "call" && !state.result);
      cancelButton.disabled = saving;
      if (state.mode === "prompt") {
        region.innerHTML = sheet ? `<div class="ca-form ca-sheet-prompt">
          ${fieldHeading(true)}
          ${resultControls()}
          <p class="ca-quick-hint">Voicemail and No answer save with one tap.</p>
        </div>` : `<div class="ca-form">
          <div class="ca-prompt-head"><strong>How did the call go?</strong><span>Dialed ${escape(clockText.format(state.dialedAt))}</span></div>
          ${resultControls()}
          <button type="button" class="ca-text" data-ca-cancel>Didn’t call — dismiss</button>
        </div>`;
        showSheet();
        return;
      }
      const selected = [...state.attendees.values()];
      const exchange = state.kind === "email";
      const placeholder = state.kind === "meeting" ? "Note on meeting" : "Note on call";
      region.innerHTML = `<form class="ca-form${exchange ? " ca-exchange" : ""}" id="${formId}">
        ${sheet ? fieldHeading(false)
          : state.kind === "call" ? `<div class="ca-group">${resultControls()}</div>` : ""}
        <div class="ca-inline"><span class="ca-label">Products</span>
          <div class="ca-product-grid" role="group" aria-label="Products">
          ${discussionProducts.map(([code, fullName]) => {
            const name = code === "EICIX" ? "EIC Value Fund" : fullName;
            return `<button type="button" data-ca-product="${code}"
              title="${escape(name)}" aria-label="${escape(name)} (${code})" aria-pressed="${state.products.has(code)}">
              ${state.products.has(code) ? highlight : ""}${code}</button>`;
          }).join("")}
          </div>
        </div>
        <div class="ca-log-fields">
          <label class="ca-inline"><span class="ca-label">Materials</span>
            <select data-ca-material aria-label="Add material"><option value="">+ Add material</option></select>
          </label>
          ${state.materials.size ? `<div class="ca-materials">${[...state.materials].map(tag => {
            const name=escape(materialNames.get(tag) || tag);
            return `<button type="button" data-remove-material="${escape(tag)}" aria-label="Remove ${name}"><span>${name}</span><span aria-hidden="true">&times;</span></button>`;
          }).join("")}</div>` : ""}
          ${config.saveConnected ? "" : activityDayControl(state.day)}
          ${exchange || state.result==="do-not-call" ? "" : `<label class="ca-inline"><span class="ca-label">Follow-up</span>
            <select data-ca-follow>${[["","None"],["0","Today"],["1","Tomorrow"],["7","In one week"],["14","In two weeks"],["30","In 30 days"],["date","Choose date"]].map(([v,t])=>`<option value="${v}" ${v===state.follow?"selected":""}>${t}</option>`).join("")}</select>
          </label>
          ${state.follow==="date" ? `<label class="ca-inline"><span class="ca-label">Remind on</span>
            <input type="date" aria-label="Reminder date" data-follow-day value="${state.followDay || localDay()}" min="${localDay()}" max="${localDay(365)}">
          </label>` : ""}`}
        </div>
        ${exchange ? `<textarea class="ca-note" rows="3" required maxlength="4000" data-ca-note aria-label="Email exchange summary" placeholder="What did you discuss?">${escape(state.note)}</textarea>
          <small>ACT! result &middot; E-mail Sent. This only saves a note.</small>` : `<div class="ca-inline"><span class="ca-label">Attendees</span>
          <div class="ca-attendees">
            <span data-ca-defaults>${defaultAttendees()}</span>
            ${selected.map(person => attendeeChip(person.name, matchKey(person), person.usedName)).join("")}
            <button type="button" class="ca-add" data-ca-picker aria-haspopup="dialog"
              aria-expanded="${picker.open}">+ Add</button>
          </div>
        </div>
        ${sheet ? '<div class="ca-voice"><div class="ca-note-box">' : ""}
        <textarea class="ca-note" rows="2" maxlength="4000" data-ca-note aria-label="${placeholder}"
          placeholder="${placeholder}"${sheet ? ` aria-describedby="${formId}-dictate"` : ""}>${escape(state.note)}</textarea>
        ${sheet ? `</div><p class="ca-dictate-hint" id="${formId}-dictate">To dictate, tap the note and use the microphone on your keyboard.</p></div>` : ""}`}
      </form>`;
      showSheet();
      const pickerEl = region.querySelector("[data-ca-material]");
      if (pickerEl) {
        pickerEl.disabled = saving || state.materials.size >= 12;
        materialRequest ||= request("/api/log?discussionMaterials=1");
        materialRequest.then(({names}) => {
          if (!pickerEl.isConnected || !state) return;
          const used = new Set();
          for (const name of names) {
            const base = materialTag(name);
            if (!base) continue;
            let tag = base, i = 1;
            while (used.has(tag)) tag = base.slice(0,15) + "-" + ++i;
            used.add(tag);
            materialNames.set(tag,name);
            if (!state.materials.has(tag)) pickerEl.add(new Option(name, tag));
          }
          if (pickerEl.options.length===1 || state.materials.size>=12) {
            pickerEl.disabled=true;
            pickerEl.options[0].text = !used.size ? "No materials available" : state.materials.size>=12 ? "12 materials selected" : "All materials selected";
          }
        }).catch(() => { materialRequest = null; pickerEl.options[0].text = "Materials unavailable"; });
        pickerEl.onchange = () => {
          if (pickerEl.value) state.materials.add(pickerEl.value);
          renderForm();
        };
        for (const button of region.querySelectorAll("[data-remove-material]"))
          button.onclick = () => { state.materials.delete(button.dataset.removeMaterial); renderForm(); };
      }
      const follow = region.querySelector("[data-ca-follow]");
      if (follow) follow.onchange=()=>{ state.follow=follow.value; renderForm(); };
      const date = region.querySelector("[data-follow-day]");
      if (date) date.onchange=()=>{state.followDay=date.value;};
      const day = region.querySelector("[data-ca-day]");
      if (day) day.onchange = () => { state.day = day.value; };
      if (sheet && state.note) sizeNote(region.querySelector("[data-ca-note]"));
    }

    function sizeNote(note) {
      note.style.height = "auto";
      note.style.height = Math.max(48, Math.min(note.scrollHeight + 2, 220)) + "px";
    }

    function positionPicker() {
      if (!picker.open || !host.isConnected) return;
      const anchor = region.querySelector("[data-ca-picker]");
      if (!anchor) return;
      const bounds = anchor.getBoundingClientRect();
      const view = root.visualViewport;
      const top = (view?.offsetTop || 0) + 8;
      const left = (view?.offsetLeft || 0) + 8;
      const width = (view?.width || root.innerWidth) - 16;
      const height = (view?.height || root.innerHeight) - 16;
      const below = top + height - bounds.bottom - 6;
      const above = bounds.top - top - 6;
      const belowAnchor = below >= 340 || below >= above;
      picker.style.width = Math.min(300, width) + "px";
      picker.style.maxHeight = Math.min(360, height, Math.max(275, belowAnchor ? below : above)) + "px";
      const box = picker.getBoundingClientRect();
      const y = belowAnchor ? bounds.bottom + 6 : bounds.top - box.height - 6;
      picker.style.left = Math.max(left, Math.min(bounds.left, left + width - box.width)) + "px";
      picker.style.top = Math.max(top, Math.min(y, top + height - box.height)) + "px";
    }

    function renderChoices() {
      if (!picker.open || !state) return;
      const terms = searchKey(search.value).split(/\s+/).filter(Boolean);
      const account = searchKey(me().id);
      const excluded = new Set(state.attendees.keys());
      const addBack = [];
      if (state.omittedDefaults.has("contact")) addBack.push(card);
      else excluded.add(matchKey(card));
      if (state.omittedDefaults.has("self") && account)
        addBack.push({ kind:"internal_user", id:account, name:selfName() });
      else excluded.add("internal_user:" + account);
      const directoryMatches = new Set(otherContacts.map(matchKey));
      const previous = picker.contains(document.activeElement) ? document.activeElement.dataset : {};
      const activeKey = choices[Number(previous.caChoice)] && matchKey(choices[Number(previous.caChoice)]);
      const activeIndex = Number(previous.caChoice);
      const groups = [
        ["Teammates", team, person => teammateActivity.get(String(person.id))?.at || ""],
        ["EIC colleagues", staffData?.people || [], person => colleagueActivity.get(searchKey(person.id)) || ""],
        ["Add back", addBack],
        ["Other contacts", otherContacts],
      ];
      choices = [];
      slot.innerHTML = groups.map(([label, people, activity]) => {
        const matches = [];
        for (const person of people) {
          const key = matchKey(person);
          if (!person.id || excluded.has(key) || (person.kind === "internal_user"
            && account && (person.aliases || []).some(alias => searchKey(alias) === account))) continue;
          excluded.add(key);
          const haystack = searchKey([person.name, person.id, person.email, ...(person.aliases || [])].join(" "));
          if (directoryMatches.has(key) || terms.every(term => haystack.includes(term))) matches.push(person);
        }
        if (!matches.length) return "";
        if (activity) matches.sort((a, b) => activity(b).localeCompare(activity(a)) || a.name.localeCompare(b.name));
        const expanded = expandedGroups.has(label);
        const priority = ["allen white","andrew bruner","bo ladyman","ian zabor","tom knapp"];
        const preferred = field && label === "EIC colleagues" && !terms.length;
        const visible = expanded ? matches : preferred
          ? priority.map(name => matches.find(p => staffKey(p.name) === name)).filter(Boolean)
          : matches.slice(0, 8);
        const rows = visible.map(person => {
          const index = choices.push(person) - 1;
          return `<button type="button" data-ca-choice="${index}">
            <span>${escape(person.name)}</span>${person.subtitle ? `<small>${escape(person.subtitle)}</small>` : ""}</button>`;
        }).join("");
        const showAll = activity && !expanded && matches.length > visible.length
          ? `<button type="button" class="ca-show-all" data-ca-show="${label}">${preferred ? "Show more" : "Show all"} (${matches.length - (preferred ? visible.length : 0)})</button>` : "";
        return `<section class="ca-picker-group"><h5>${label}</h5>${rows}${showAll}</section>`;
      }).join("");
      if (activeKey) {
        const index = choices.findIndex(person => matchKey(person) === activeKey);
        const next = index >= 0 ? index : Math.min(activeIndex, choices.length - 1);
        (slot.querySelector(`[data-ca-choice="${next}"]`) || search).focus({ preventScroll:index >= 0 });
      } else if (previous.caShow) {
        slot.querySelector(`[data-ca-show="${previous.caShow}"]`)?.focus({ preventScroll:true });
      }
      const message = contactSearchPending ? "Searching contacts…"
        : contactSearchUnavailable ? "Other contacts are temporarily unavailable."
        : staffData && !Array.isArray(staffData.people) ? "EIC colleagues are temporarily unavailable."
        : choices.length ? ""
        : terms.length ? "No matching attendees." : "Search people to find an attendee.";
      pickerStatus.hidden = !message;
      pickerStatus.textContent = message;
      positionPicker();
    }

    async function findPeople(query, token) {
      const params = new URLSearchParams({ mode: "person", search: query });
      const responses = await Promise.allSettled([
        Promise.resolve().then(() => config.search?.(query) || []),
        request("/api/contact-address?" + params).then(value => value.contacts.map(person => ({
          kind: "contact", id: person.contactKey, name: person.name, email: person.email,
          subtitle: person.title || person.firm || person.company || "", usedName: person.greeting || "",
        }))),
      ]);
      if (!picker.open || token !== searchToken || !host.isConnected) return;
      otherContacts = responses.flatMap(response => response.status === "fulfilled" ? response.value : []);
      contactSearchPending = false;
      contactSearchUnavailable = responses.every(response => response.status === "rejected");
      renderChoices();
    }

    function openPicker(anchor) {
      search.value = "";
      otherContacts = [];
      expandedGroups.clear();
      contactSearchPending = false;
      contactSearchUnavailable = false;
      picker.showModal();
      positionOpenPicker = positionPicker;
      anchor.setAttribute("aria-expanded", "true");
      renderChoices();
      search.focus();
      loadColleagueActivity().then(renderChoices);
      loadTeammateActivity(team, renderChoices);
      if (!Array.isArray(staffData?.people)) loadStaff().then(payload => {
        staffData = payload;
        renderChoices();
      }).catch(() => {
        staffData = { people:null };
        renderChoices();
      });
    }

    function fieldHistory(rows) {
      const tabs = host.querySelectorAll("[data-ca-filter]");
      const counts = new Map(historyTabs.map(([kind]) => [kind, 0]));
      counts.set("all", rows.length);
      for (const item of rows) counts.set(item.kind, (counts.get(item.kind) || 0) + 1);
      tabs.forEach((button, i) => {
        const [kind,label] = historyTabs[i];
        button.textContent = label + (data ? " " + counts.get(kind) : "");
        button.setAttribute("aria-pressed", String(kind === filter));
      });
      searchHistory.parentElement.hidden = !historyExpanded;
      const scope = filter === "all" ? rows : rows.filter(row => row.kind === filter);
      const query = searchKey(historyQuery);
      const matching = !query ? scope : scope.filter(row => searchKey(
        [plainText(row.noteBody || row.note),plainText(row.subject),row.label].filter(Boolean).join(" ")
      ).includes(query));
      const limited = !historyExpanded && filter === "all";
      const recentRows = limited ? matching.filter(row => row.kind !== "other").slice(0, 3) : matching;
      showHistory.hidden = !historyExpanded && (filter !== "all" || scope.length <= recentRows.length);
      showHistory.textContent = historyExpanded ? "Show less ▴" : "Show all " + counts.get("all") + " ▾";
      showHistory.setAttribute("aria-expanded",String(historyExpanded));
      const list = slice => '<ul class="ca-rows">' + renderRows(slice, historyExpanded, personName,
        expandedNotes, savedPreview?.id, crd) + '</ul>';
      let content = "";
      if (historyExpanded && recentRows.length) {
        const groups = new Map();
        for (const item of recentRows) {
          const date = new Date(item.occurredOn ? item.occurredOn + "T12:00:00" : item.at);
          const month = Number.isFinite(date.getTime())
            ? (date.getFullYear() === new Date().getFullYear() ? months : monthsWithYear).format(date)
            : "";
          if (!groups.has(month)) groups.set(month, []);
          groups.get(month).push(item);
        }
        content = [...groups].map(([month,group]) => (month ? '<h4 class="ca-history-month">' + escape(month) + '</h4>' : "")
          + list(group)).join("");
      } else if (recentRows.length) content = list(recentRows);
      else content = '<p class="ca-empty">' + (query ? "No matching notes." : filter === "all"
        ? "No recent activity recorded." : "No " + historyTabs.find(([kind]) => kind === filter)[1].toLowerCase() + " recorded.") + '</p>';
      if (!historyExpanded && filter !== "all" && recentRows.length) {
        const plural = historyTabs.find(([kind]) => kind === filter)[1].toLowerCase();
        const label = recentRows.length === 1 ? plural.slice(0, -1) : plural;
        content += `<p class="ca-history-end">Showing ${recentRows.length} ${label}</p>`;
      }
      if (data?.partial) content += '<p class="ca-empty">Some history is unavailable.</p>';
      if (filter === "email" && config.followUp && scope.length)
        content += '<button type="button" class="ca-text" data-ca-follow>Send a follow-up</button>';
      feed.innerHTML = content;
      fitNoteLinks(feed);
    }

    function inlineHistory(rows) {
      const counts = { all:rows.length, call:0, meeting:0, email:0 };
      for (const row of rows) counts[row.kind]++;
      for (const button of host.querySelectorAll("[data-ca-filter]")) {
        const kind = button.dataset.caFilter;
        button.textContent = historyTabs.find(([key]) => key === kind)[1] + " " + counts[kind];
        button.setAttribute("aria-pressed", String(kind === filter));
      }
      inlineRows = filter === "all" ? rows : rows.filter(row => row.kind === filter);
      rows = inlineRows;
      showHistory.hidden = rows.length <= 3;
      const opened = new Set([...feed.querySelectorAll("details[open]")].map(entry => entry.dataset.caCompactEntry));
      const showEveryRow = historyExpanded && rows.length <= 10;
      showHistory.textContent = showEveryRow ? "Show less ▴" : "View all " + rows.length + " activities ›";
      showHistory.setAttribute("aria-expanded", String(showEveryRow));
      if (!rows.length) {
        feed.innerHTML = `<p class="ca-empty">${data?.partial ? "Activity history is incomplete." : "No activity yet"}</p>`;
        return;
      }
      const visible = rows.slice(0, showEveryRow ? rows.length : 3);
      feed.innerHTML = '<ul class="ca-compact-rows">' + visible.map(row =>
        compactRow(row,personName,savedPreview?.id,opened.has(String(row.id)),!field)).join("") + '</ul>';
    }

    function openInlineHistory(rows) {
      const popup = document.createElement("dialog");
      popup.className = "ca-inline-history";
      popup.setAttribute("aria-label", "Activity history for " + card.name);
      popup.innerHTML = `<div class="ca-heading"><h3>${escape(card.name)} · Activity history</h3>
        <button type="button" class="ca-text" data-ca-close-history>Done</button></div>
        <ul class="ca-rows">${renderRows(rows,true,personName,expandedNotes)}</ul>`;
      host.append(popup);
      const search = document.createElement("input");
      search.type="search";
      search.placeholder="Search history";
      search.setAttribute("aria-label","Search history");
      popup.querySelector("ul").before(search);
      search.oninput=()=>{
        const term=search.value.toLowerCase().trim();
        for (const item of popup.querySelectorAll("ul > li")) item.hidden=!item.textContent.toLowerCase().includes(term);
      };
      popup.querySelector("[data-ca-close-history]").onclick = () => popup.close();
      popup.addEventListener("close", () => { popup.remove(); showHistory.focus({ preventScroll:true }); }, { once:true });
      popup.showModal();
      fitNoteLinks(popup);
    }

    function summary() {
      if (!data && !savedPreview) return;
      const rows = data?.rows || [];
      const visible = savedPreview ? [savedPreview, ...rows.filter(row => row.id !== savedPreview.id)]
        .sort((a,b) => Date.parse(b.at) - Date.parse(a.at)) : rows;
      const latest = savedPreview ? visible[0] : {at:data.last, occurredOn:data.lastDay};
      last.textContent = latest?.at ? "Last touch " +
        ago(latest.occurredOn ? latest.occurredOn + "T00:00:00" : latest.at) : "";
      if (inline) {
        if (!field && !config.historyOnly) {
          const interaction=visible.find(row=>!row.automated && (
            row.kind==="meeting" || row.kind==="call" && callOutcome(row.label)==="Connected" ||
            row.kind==="email" && (row.direction==="inbound" || /^e-?mail received/i.test(row.label))));
          const at=interaction && new Date(interaction.occurredOn ? interaction.occurredOn+"T12:00:00" : interaction.at);
          last.hidden=!at || !Number.isFinite(at.getTime());
          if (!last.hidden){
            const days=Math.max(0,Math.round((new Date().setHours(0,0,0,0)-new Date(at).setHours(0,0,0,0))/86400000));
            last.textContent="Last interaction · "+(days===0?"today":days===1?"yesterday":days+" days ago");
            last.title=at.toLocaleDateString()+" · Inbound email, connected call or meeting";
          }
        }
        config.onTimeline?.(visible);
        inlineHistory(field ? visible.filter(row => !row.automated && row.kind !== "other") : visible); return; }
      if (field) { fieldHistory(visible.filter(row => !row.automated)); return; }
      const preview = visible.slice(0, 3);
      feed.innerHTML = preview.length ? '<ul class="ca-rows">' + renderRows(preview, false, personName, expandedNotes, savedPreview?.id) + '</ul>'
        : '<p class="ca-empty">' + (data?.partial ? "Some history is unavailable." : "No recent activity recorded.") + '</p>';
      fitNoteLinks(feed);
      if (data?.partial && rows.length)
        feed.insertAdjacentHTML("beforeend", '<p class="ca-empty">Some history is unavailable.</p>');
    }

    function renderHistory() {
      if (!fullData) { history.innerHTML = '<p class="ca-empty">Loading history…</p>'; return; }
      const rows = fullData.rows.filter(row => filter === "all" || row.kind === filter);
      history.innerHTML = (fullData.partial ? '<p class="ca-empty">Some history is unavailable.</p>' : "")
        + (rows.length ? '<ul class="ca-rows">' + renderRows(rows, true, personName, expandedNotes) + '</ul>'
          : '<p class="ca-empty">No matching activity recorded.</p>')
        + (filter === "email" && config.followUp ? '<button type="button" class="ca-text" data-ca-follow>Send a follow-up</button>' : "");
      fitNoteLinks(history);
    }

    async function load(fullHistory = false, force = false) {
      const complete = fullHistory || field || inline;
      const requestKey = crd + (complete ? ":full" : ":recent");
      if (!force && activeRequests.has(requestKey)) return;
      const generation = loading;
      const saved = recent.get(requestKey);
      activeRequests.add(requestKey);
      try {
        const payload = !force && saved && Date.now() - saved.at < 12000 ? saved.data
          : await request("/api/log?timeline=1&crd=" + encodeURIComponent(crd) + (complete ? "&full=1" : ""));
        if (!host.isConnected || generation !== loading) return;
        if (!Array.isArray(payload.rows)) throw new Error("Activity is unavailable.");
        if (recent.size >= 60) recent.delete(recent.keys().next().value);
        recent.set(requestKey, { at: Date.now(), data: payload });
        if (fullHistory && !field && !inline) { fullData = payload; renderHistory(); }
        else { data = payload; summary(); }
      } catch {
        if (!host.isConnected || generation !== loading) return;
        if (fullHistory && !field && !inline) history.innerHTML = '<p class="ca-empty">History unavailable. <button type="button" class="ca-text" data-ca-retry="full">Retry</button></p>';
        else feed.innerHTML = '<p class="ca-empty">Activity unavailable. <button type="button" class="ca-text" data-ca-retry="recent">Retry</button></p>';
      } finally {
        activeRequests.delete(requestKey);
      }
    }

    async function save(confirmedDoNotCall = false) {
      if (saving || !state || (state.kind === "call" && !state.result)) return;
      const chosen = state;
      if(chosen.kind==="email" && !chosen.note.trim())return;
      // Recheck at save in case the sheet stayed open across midnight.
      const dateControl = region.querySelector("[data-ca-day]");
      if (dateControl) chosen.day = dateControl.value;
      if ((dateControl || chosen.day) && (!/^\d{4}-\d{2}-\d{2}$/.test(chosen.day) ||
          chosen.day < localDay(-lookbackDays) || chosen.day > localDay())) {
        renderForm();
        showStatus("Choose today or a date within the past 14 days.", true);
        return;
      }
      if (chosen.result === "wrong-number" && chosen.phone.replace(/\D/g, "").length < 5) {
        showStatus("There’s no phone number on this activity to flag.", true); return;
      }
      saving = true;
      renderForm();
      region.querySelectorAll("button").forEach(button => { button.disabled = true; });
      showStatus("Saving " + chosen.kind + "…");
      try {
        const remindAt = chosen.follow && chosen.result!=="do-not-call" ?
          new Date((chosen.follow==="date" ? chosen.followDay || localDay() : localDay(Number(chosen.follow)))+"T00:00:00").toISOString() : "";
        if (config.saveConnected) {
          await config.saveConnected({remindAt,
            id:chosen.id, note:[chosen.note, chosen.materials.size ? "Materials discussed: " + [...chosen.materials].join(", ") : ""].filter(Boolean).join("\n"), products:[...chosen.products],
            attendees:[
              ...(!chosen.omittedDefaults.has("contact") ? [card.name] : []),
              ...(!chosen.omittedDefaults.has("self") ? [selfName()] : []),
              ...[...chosen.attendees.values()].map(person => person.name),
            ].filter(Boolean),
          });
          closeForm();
          return;
        }
        const result = await request("/api/log", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ op: "contact_activity", remindAt, id: chosen.id, crd, name: card.name,
            email: card.email, activityType: chosen.kind, result: chosen.result,
            phone: chosen.phone, materials:[...chosen.materials],
            ...(chosen.day && chosen.day !== localDay() ? {occurredOn:chosen.day,
              timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone} : {}),
            products: [...chosen.products], attendees: [...chosen.attendees.values()], note: chosen.note,
            ...(sheet && chosen.omittedDefaults.size ? { omitDefaultAttendees:[...chosen.omittedDefaults] } : {}),
            source: chosen.source, reviewOwner, confirmedDoNotCall }),
        });
        if (remindAt) root.dispatchEvent(new Event("reminders-changed"));
        if (result.dnc && root.Dial) {
          root.Dial.state.dnc.set(crd, result.dnc);
          const cardHost = host.closest(".contact-panel, #sheetInner, .act-dialog-body, .advisor-rows > li");
          cardHost?.querySelectorAll('[data-act-queue], [data-queue], [data-queue-toggle]')
            .forEach(button => { button.disabled = true; });
          cardHost?.querySelectorAll('[data-call], [data-contact="work"], [data-contact="cell"], [data-act-call]')
            .forEach(link => { link.removeAttribute("href"); link.setAttribute("aria-disabled", "true"); });
          root.Dial.dropSuppressed().catch(() => {}).finally(() => config.didSuppress?.());
        }
        const attendees = [...chosen.attendees.values()];
        rememberColleagues(attendees.filter(person => person.kind === "internal_user")
          .map(person => [searchKey(person.id), result.activity.at]));
        for (const person of [card, ...attendees]) {
          if (person.kind === "contact" && result.activity.at) {
            const at = teammateActivity.get(person.id)?.at || "";
            if (result.activity.at > at)
              teammateActivity.set(person.id, { at:result.activity.at, checkedAt:Date.now() });
          }
        }
        closeForm();
        const statusMap = {
          written: "Saved to ACT! history.", off: "Saved in Advisor Map.", "no-contact": "Saved in Advisor Map. ACT! link unavailable.",
          partial: "Saved. ACT! history synced for linked attendees.", pending: "ACT! sync pending.",
        };
        const syncMessage = statusMap[result.activity.syncStatus] || "Saved in Advisor Map. ACT! history needs review.";
        if (sheet) {
          const activity = result.activity;
          if (filter !== "all" && filter !== chosen.kind) filter = "all";
          if (historyQuery && searchHistory) searchHistory.value = historyQuery = "";
          if (inline) historyExpanded = false;
          const name = chosen.omittedDefaults.has("contact") ? "" : shortName(card.name, config.usedName);
          savedPreview = { id:"activity:" + activity.id, kind:chosen.kind, at:activity.at, occurredOn:activity.occurredOn, materials:[...chosen.materials], by:selfName(),
            exchange:chosen.kind==="email", label:chosen.kind === "call" ? results[chosen.result] : chosen.kind==="email"?"Email exchange":"Meeting", note:chosen.note,
            products:discussionProducts.filter(([code]) => chosen.products.has(code)).map(([code]) => code), attendees, contactLabel:name, source:"Map", status:activity.syncStatus };
          const logged = chosen.kind==="email"?"Email exchange logged":chosen.kind === "call" ? "Call logged" : "Meeting logged";
          showStatus(activity.syncStatus === "written" ? logged : logged + " · " + syncMessage);
          const check = document.createElement("span");
          check.setAttribute("aria-hidden", "true");
          check.className = "ca-confirmation-check";
          check.textContent = "✓";
          status.prepend(check);
          status.classList.add("ca-confirmation");
          summary();
          root.requestAnimationFrame(() => {
            if (host.isConnected) feed.querySelector(".ca-row-fresh")?.scrollIntoView({ block:"nearest" });
          });
          clearTimeout(savedTimer);
          savedTimer = setTimeout(() => {
            savedPreview = null;
            if (status.classList.contains("ca-confirmation")) showStatus("");
            if (host.isConnected) summary();
          }, 6000);
        } else {
          showStatus(syncMessage);
          status.scrollIntoView({ block:"nearest" });
        }
        recent.delete(crd + ":recent");
        recent.delete(crd + ":full");
        loading++;
        load(false, true);
        if (full?.open) load(true, true);
      } catch (error) {
        showStatus(error.message, true);
      } finally {
        saving = false;
        renderForm();
      }
    }

    function pick(person) {
      if (!person || !state) return;
      const key = matchKey(person);
      const preset = key === matchKey(card) ? "contact"
        : key === "internal_user:" + searchKey(me().id) ? "self" : null;
      if (preset) {
        state.omittedDefaults.delete(preset);
        renderForm();
        renderChoices();
        return;
      }
      if (state.attendees.has(key)) return;
      if (state.attendees.size >= 23) {
        pickerStatus.hidden = false;
        pickerStatus.textContent = "Choose up to 24 attendees.";
        return;
      }
      state.attendees.set(key, person);
      renderForm();
      renderChoices();
    }

    host.addEventListener("click", event => {
      const button = event.target.closest("button");
      if (!button) return;
      const d = button.dataset;
      if (d.caMessage) { config.openMessage?.(crd, d.caMessage); return; }
      if ("caFollow" in d) { config.followUp?.(crd, card.name); return; }
      if (d.caFilter) {
        filter = d.caFilter;
        if (inline) historyExpanded = false;
        if (field || inline) summary();
        else {
          full.querySelectorAll("[data-ca-filter]").forEach(el => el.setAttribute("aria-pressed", String(el === button)));
          renderHistory();
        }
        return;
      }
      if ("caShowHistory" in d) {
        if (inline && inlineRows.length > 10) { openInlineHistory(inlineRows); return; }
        historyExpanded = !historyExpanded;
        if (!historyExpanded) {
          if (!inline) filter = "all";
          if (searchHistory) searchHistory.value = historyQuery = "";
        }
        summary();
        if (historyExpanded && searchHistory) searchHistory.scrollIntoView({ block:"nearest" });
        return;
      }
      if ("caSyncDetail" in d) {
        const detail = button.nextElementSibling;
        detail.hidden = !detail.hidden;
        button.setAttribute("aria-expanded", String(!detail.hidden));
        return;
      }
      if (d.caSyncRetry) {
        button.disabled = true;
        fetch("/api/log", { method:"POST", headers:{ "Content-Type":"application/json" },
          body:JSON.stringify({ op:"retry_act_activity", reviewId:d.caSyncRetry }) })
          .then(response => {
            if (!response.ok) throw new Error("ACT! sync could not be queued. Try again.");
            return load(true, true);
          }).catch(error => { button.disabled = false; alert(error.message); });
        return;
      }
      if (d.caRetry) { load(d.caRetry === "full", true); return; }
      if ("caNoteToggle" in d) {
        const key = button.closest("[data-ca-entry]").dataset.caEntry;
        const expanded = !expandedNotes.has(key);
        if (expanded) expandedNotes.add(key);
        else expandedNotes.delete(key);
        for (const row of host.querySelectorAll("[data-ca-entry]")) {
          if (row.dataset.caEntry !== key) continue;
          row.querySelector(".ca-row-note")?.classList.toggle("ca-note-expanded", expanded);
          const toggle = row.querySelector("[data-ca-note-toggle]");
          toggle?.setAttribute("aria-expanded", String(expanded));
          if (toggle) toggle.textContent = expanded ? "Less" : "More";
        }
        fitNoteLinks(feed);
        if (history) fitNoteLinks(history);
        const popup = button.closest(".ca-inline-history");
        if (popup) fitNoteLinks(popup);
        return;
      }
      if (saving) return;
      if (d.caOpen) {
        if (state && state.kind!==d.caOpen && [state.kind,d.caOpen].includes("email") && !canDismiss()) return;
        begin(d.caOpen); return;
      }
      if (!state) return;
      if ("caCancel" in d) { if(!canDismiss())return; closeForm(); showStatus(""); return; }
      if ("caChange" in d) {
        state.mode = "prompt";
        renderForm();
        focusSheetTitle();
        return;
      }
      if ("caMore" in d) {
        state.more = !state.more;
        renderForm();
        if (sheet) region.querySelector("[data-ca-more]")?.focus({ preventScroll:true });
        return;
      }
      if (d.caResult) {
        const disposition = d.caResult;
        if (disposition === "do-not-call") {
          const confirmed = config.confirmDnc ? config.confirmDnc(card) :
            root.confirm("Put " + card.name + " on the firm-wide Do not call list?");
          if (!confirmed) return;
        }
        state.result = disposition;
        state.more = false;
        if (["no-answer","voicemail","do-not-call"].includes(disposition)) {
          save(disposition === "do-not-call");
        } else {
          state.mode = "form";
          renderForm();
          focusSheetTitle();
        }
        return;
      }
      if (d.caProduct) {
        if (state.products.has(d.caProduct)) state.products.delete(d.caProduct);
        else state.products.add(d.caProduct);
        renderForm();
        region.querySelector('[data-ca-product="' + d.caProduct + '"]')?.focus();
      } else if (d.caRemove) {
        if (d.caRemove === "contact" || d.caRemove === "self") state.omittedDefaults.add(d.caRemove);
        else state.attendees.delete(d.caRemove);
        renderForm();
        if (sheet) region.querySelector("[data-ca-picker]")?.focus({ preventScroll:true });
      } else if ("caPicker" in d) {
        openPicker(button);
      }
    });

    cancelButton.addEventListener("click", () => {
      if (saving || !canDismiss()) return;
      const kind = state?.kind;
      closeForm();
      showStatus("");
      host.querySelector(`[data-ca-open="${kind}"]`)?.focus({ preventScroll:true });
    });
    sheet?.addEventListener("cancel", event => {
      if (event.target !== sheet) return;
      event.preventDefault();
      if (!saving && canDismiss()) { closeForm(); showStatus(""); }
    });
    picker.addEventListener("close", () => {
      if (positionOpenPicker === positionPicker) positionOpenPicker = null;
      searchToken++;
      clearTimeout(searchTimer);
      const anchor = region.querySelector("[data-ca-picker]");
      anchor?.setAttribute("aria-expanded", "false");
      anchor?.focus({ preventScroll:true });
    });
    picker.addEventListener("click", event => {
      const bounds = picker.getBoundingClientRect();
      const outside = event.target === picker && (event.clientX < bounds.left || event.clientX > bounds.right
        || event.clientY < bounds.top || event.clientY > bounds.bottom);
      if (outside || event.target.closest("[data-ca-done]")) picker.close();
      else {
        const choice = event.target.closest("[data-ca-choice]");
        const more = event.target.closest("[data-ca-show]");
        if (choice) pick(choices[Number(choice.dataset.caChoice)]);
        else if (more) {
          const section = more.closest(".ca-picker-group");
          const previousCount = section.querySelectorAll("[data-ca-choice]").length;
          const heading = more.dataset.caShow;
          expandedGroups.add(heading);
          renderChoices();
          const group = [...slot.querySelectorAll(".ca-picker-group")]
            .find(group => group.querySelector("h5")?.textContent === heading);
          group?.querySelectorAll("[data-ca-choice]")[previousCount]?.focus();
        }
      }
    });
    picker.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        picker.close();
        return;
      }
      const options = [...slot.querySelectorAll("[data-ca-choice], [data-ca-show]")];
      if (event.key === "Enter" && event.target === search) {
        event.preventDefault();
        slot.querySelector("[data-ca-choice]")?.click();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!options.length) return;
        const index = options.indexOf(event.target);
        if (event.key === "ArrowUp" && index === 0) search.focus();
        else options[index < 0 ? (event.key === "ArrowUp" ? options.length - 1 : 0)
          : Math.min(options.length - 1, index + (event.key === "ArrowDown" ? 1 : -1))].focus();
      }
    });
    search.addEventListener("input", () => {
      const query = search.value.trim().toLowerCase();
      const token = ++searchToken;
      clearTimeout(searchTimer);
      otherContacts = [];
      contactSearchPending = query.length >= 2;
      contactSearchUnavailable = false;
      renderChoices();
      if (contactSearchPending) searchTimer = setTimeout(() => findPeople(query, token), 200);
    });
    host.addEventListener("submit", event => { event.preventDefault(); save(); });
    host.addEventListener("input", event => {
      if (!state) return;
      const target = event.target;
      if (target.matches("[data-ca-note]")) {
        state.note = target.value;
        if(state.kind==="email")saveButton.disabled=saving || !state.note.trim();
        sizeNote(target);
      }
    });
    searchHistory?.addEventListener("input", () => { historyQuery = searchHistory.value; summary(); });
    full?.addEventListener("toggle", () => {
      if (full.open && !fullData) { renderHistory(); load(true); }
    });
    controllers.set(host, {
      openConnected: () => begin("call", null, true),
      dial(phone) {
        const dial = { phone, at: Date.now() };
        if (sheet) {
          // Give the tel: link its native activation before opening a modal.
          setTimeout(() => { if (host.isConnected) begin("call", dial); }, 0);
        } else {
          begin("call", dial);
          region.scrollIntoView({ block:"nearest" });
        }
      },
      team(next) {
        team = next;
        if (picker.open) loadTeammateActivity(team, renderChoices);
        renderChoices();
      },
      refresh(key) {
        if (crd !== String(key)) return;
        recent.delete(crd + ":recent"); recent.delete(crd + ":full");
        loading++;
        load(false, true);
        if (full?.open) load(true, true);
      },
    });
    renderForm();
    if (!config.saveConnected) load();
    loadStaff().then(payload => {
      if (!host.isConnected) return;
      staffData = payload;
      const defaultsSlot = region.querySelector("[data-ca-defaults]");
      if (defaultsSlot) defaultsSlot.innerHTML = defaultAttendees();
      renderChoices();
      summary();
      if (fullData) renderHistory();
    }).catch(() => {});
  }

  function lookup(parent) {
    const host = parent?.matches?.("[data-contact-activity]") ? parent
      : parent?.querySelector?.("[data-contact-activity]");
    return host && controllers.get(host);
  }

  function ownerEmail(owner, territory) {
    const value = String(owner || "").trim().toLowerCase();
    if (!value) return "";
    if (/^[^@\s]+@eicatlanta\.com$/.test(value)) return value;
    const national = Object.entries(territory?.national || {}).map(([c,rep]) => ({ ...rep,c }));
    return [...Object.values(territory?.states || {}), ...national].find(rep =>
      [rep.c, rep.n].some(key => String(key || "").toLowerCase() === value))?.e || "";
  }

  const viewport = root.visualViewport;
  if (viewport) {
    const syncViewport = () => {
      const css = document.documentElement.style;
      css.setProperty("--ca-viewport-height", viewport.height + "px");
      css.setProperty("--ca-keyboard", Math.max(0, root.innerHeight - viewport.height - viewport.offsetTop) + "px");
      positionOpenPicker?.();
    };
    viewport.addEventListener("resize", syncViewport);
    viewport.addEventListener("scroll", syncViewport);
    syncViewport();
  }

  let iconTip;
  let iconTarget;
  const iconSelector = "#firmOverviewName .flag-mark, .field-sheet-heading .flag-mark, [data-card-icon-label]";
  const hideIconTip = () => {
    if (iconTip) iconTip.hidden = true;
    iconTarget = null;
  };
  function showIconTip(target) {
    if (!target) return;
    const label = target.getAttribute("aria-label");
    if (!label) return;
    target.removeAttribute("title");
    if (!iconTip) {
      iconTip = document.createElement("span");
      iconTip.className = "ca-icon-tip";
      iconTip.setAttribute("aria-hidden", "true"); // The control already exposes the same text.
    }
    const layer = target.closest("dialog") || document.body;
    if (iconTip.parentNode !== layer) layer.append(iconTip);
    iconTarget = target;
    iconTip.textContent = label;
    iconTip.hidden = false;
    const anchor = target.getBoundingClientRect();
    const bounds = iconTip.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchor.left + (anchor.width - bounds.width) / 2,
      root.innerWidth - bounds.width - 8));
    const top = anchor.bottom + 6 + bounds.height <= root.innerHeight - 8
      ? anchor.bottom + 6 : Math.max(8, anchor.top - bounds.height - 6);
    iconTip.style.left = left + "px";
    iconTip.style.top = top + "px";
  }
  let assetTipTimer;
  document.addEventListener("pointerdown", event => {
    const asset = event.target.closest(".ca-assets-inline [data-card-icon-label]");
    if (event.pointerType === "touch" && asset)
      assetTipTimer = setTimeout(() => showIconTip(asset),500);
  });
  for (const name of ["pointerup","pointercancel","pointermove"])
    document.addEventListener(name, () => clearTimeout(assetTipTimer), { passive:true });
  document.addEventListener("pointerover", event => {
    if (iconTarget && !iconTarget.isConnected) hideIconTip();
    if (event.pointerType !== "touch") showIconTip(event.target.closest(iconSelector));
  });
  document.addEventListener("pointerout", event => {
    if (iconTarget?.contains(event.target) && !iconTarget.contains(event.relatedTarget)
        && !iconTarget.matches(":focus-visible")) hideIconTip();
  });
  document.addEventListener("focusin", event => showIconTip(event.target.closest(iconSelector)));
  document.addEventListener("focusout", event => { if (event.target === iconTarget) hideIconTip(); });
  document.addEventListener("click", event => {
    const target = event.target.closest(iconSelector);
    if (target) showIconTip(target);
    else hideIconTip();
  }, true);
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !iconTarget || !iconTarget.isConnected) return;
    hideIconTip();
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  root.addEventListener("scroll", hideIconTip, true);
  root.addEventListener("resize", () => { hideIconTip(); positionOpenPicker?.(); });

  root.ContactActivityView = { ownerEmail, callOutcome, loadStaff,
    slot: staticSlot, mount, assets, hint,
    dial: (parent, phone) => lookup(parent)?.dial(phone),
    openConnected: parent => lookup(parent)?.openConnected(),
    setTeam: (parent, team) => lookup(parent)?.team(team),
    refresh: (parent,key) => lookup(parent)?.refresh(key),
    setDefaults: config => { defaults = config; },
  };
})(window);

// Shared by the desktop map and Field. Summaries contain identifiers and dates only.
const Outreach = (() => {
  const periods = [30,60,90,180,365];
  const day = 86400000;
  // Compare local dates, even on 23- and 25-hour days. Outreach filters still use elapsed time.
  function interactionAge(time, now=Date.now()){
    const calendarDay=value=>{
      const date=new Date(value);
      return Date.UTC(date.getFullYear(),date.getMonth(),date.getDate())/day;
    };
    const days=Math.max(0,calendarDay(now)-calendarDay(time));
    if (!days) return "today";
    if (days===1) return "yesterday";
    return days<14 ? days+"d" : days<60 ? Math.floor(days/7)+"w" : Math.floor(days/30)+"mo";
  }
  const ranges = value => periods.map(n => `<option value="${n}"${value === n ? " selected" : ""}>Last ${n} days</option>`).join("");
  const names = {all:"All",call:"Not called",email:"Not emailed",both:"Not contacted",touch:"No interaction",meeting:"No meeting",reply:"No reply"};
  const personal = kind => ["touch","reply","meeting"].includes(kind);
  function dates(entries) {
    if (!Array.isArray(entries)) throw Error("History unavailable");
    const result = new Map();
    for (const [id,at] of entries) {
      const time = Date.parse(at);
      if (time > (result.get(String(id)) || 0)) result.set(String(id),time);
    }
    return result;
  }
  async function json(url) {
    const response = await fetch(url,{cache:"no-store"});
    if (!response.ok) throw Error("History unavailable");
    return response.json();
  }
  let pending;
  function relationships() {
    if (!pending) pending = json("/api/log?relationships=1")
      .then(data => ({meeting:dates(data.meetings),connected:dates(data.connected)}))
      .finally(() => { pending = null; });
    return pending;
  }
  function combine({meeting,connected},reply) {
    const touch = new Map();
    for (const source of [meeting,connected,reply])
      for (const [id,time] of source) if (time > (touch.get(id)||0)) touch.set(id,time);
    return {meeting,connected,reply,touch};
  }
  async function load(kind,scope) {
    const suffix = scope === "team" && !personal(kind) ? "&scope=team" : "";
    const email = () => json("/api/email?op=activity_filter_summary"+suffix);
    const call = () => json("/api/log?summary=1"+suffix);
    if (kind === "both") {
      const [c,e] = await Promise.all([call(),email()]);
      return dates([...c.entries,...e.entries]);
    }
    if (kind === "touch") {
      const [data,e] = await Promise.all([relationships(),email()]);
      return combine(data,dates(e.replyEntries)).touch;
    }
    if (kind === "meeting") return (await relationships()).meeting;
    if (kind === "reply") return dates((await email()).replyEntries);
    return dates((await (kind === "call" ? call() : email())).entries);
  }
  function recent(map,id,days,now = Date.now()) {
    return (map.get(String(id))||0) >= now-days*day;
  }
  const interactionNames={meeting:"Last meeting",reply:"Email reply"};
  function interactionControls(opts){
    return Object.entries(interactionNames).map(([key,label])=>{
      const rule=opts.interactions?.[key];
      return `<div class="activity-rule" data-interaction="${key}">
        <span>${label}</span><select aria-label="${label} condition">
          <option value="">Any</option><option value="within" ${rule?.mode==="within"?"selected":""}>Within</option>
          <option value="none" ${rule?.mode==="none"?"selected":""}>None in</option>
        </select><select aria-label="${label} period" ${rule?"":"disabled"}>${ranges(rule?.days||90)}</select></div>`;
    }).join("");
  }
  async function loadOutreachRules(options){
    const rules=Object.entries(options.interactions||{});
    if (options.interactions && !rules.length) throw Error("Missing interaction filters.");
    const loads=rules.map(async ([key,rule])=>{
      if (!Object.hasOwn(interactionNames,key) || !["within","none"].includes(rule.mode) ||
          ![30,60,90,180,365].includes(rule.days)) throw Error("Invalid interaction filters.");
      return {...rule,dates:await load(key,"me")};
    });
    if (options.kind!=="all") loads.push(load(options.kind,options.scope).then(dates=>({mode:"none",days:options.days,dates})));
    options.checks=await Promise.all(loads);
  }
  function matchesOutreach(filter,id) {
    if (!filter || (filter.kind==="all" && !filter.interactions)) return true;
    return !!filter.checks && filter.checks.every(c=>recent(c.dates,id,c.days,filter.now)===(c.mode==="within"));
  }
  return {names,ranges,personal,load,relationships,combine,recent,interactionAge,
    interactionNames,interactionControls,loadOutreachRules,matchesOutreach};
})();

(function (root) {
  "use strict";
  const products = [
    ["ACV", "All-Cap Value", "acv"], ["LCV", "Large-Cap Value", "lcv"],
    ["EICIX", "EIC Value Fund — Institutional Class", "mf"], ["MCV", "Mid-Cap Value", "midcap"],
  ];
  const results = {
    connected: "Connected", voicemail: "Voicemail", "no-answer": "No answer",
    callback: "Call back requested", "wrong-number": "Wrong number",
    "do-not-call": "Do not call", received: "Call received",
  };
  const icons = {
    call: '<path d="M5 4h4l2 5-2 2c1 3 2 4 5 5l2-2 4 2v4C9 22 2 12 5 4z"/>',
    meeting: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',
    email: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 7 8 6 8-6"/>',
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

  function renderRows(rows, full, personName, expandedNotes) {
    return rows.map(row => {
      const date = new Date(row.at);
      const when = Number.isFinite(date.getTime()) ? row.occurredOn
        ? dateOnlyText.format(new Date(row.occurredOn + "T12:00:00Z"))
        : dateText.format(date) : "";
      const by = row.source === "ACT!" ? plainText(row.by) : row.by;
      const label = row.source === "ACT!" ? plainText(row.label) : row.label;
      const meta = [when, personName(by)].filter(Boolean).join(" · ");
      const exactTime = Number.isFinite(date.getTime()) && !row.occurredOn ? clockText.format(date) : "";
      const detail = [when, exactTime, personName(by)].filter(Boolean).join(" · ");
      const captured = row.kind === "email" && String(row.source || "").startsWith("Outlook");
      let type = label;
      if (row.kind === "meeting") type = "Meeting";
      if (row.kind === "email") type = "Email";
      if (row.kind === "call") {
        const result = String(label || "").replace(/^call[\s·:-]*/i, "");
        type = result ? "Call · " + (result.toLowerCase() === "completed" ? "Connected" :
          result.charAt(0).toUpperCase() + result.slice(1)) : "Call";
      }
      const tags = [...(row.products || []), row.legacyTag, row.phoneReview && "Number reported: " + row.phoneReview].filter(Boolean);
      const rawNote = row.source === "ACT!" ? plainText(row.note) : String(row.note || "");
      const subject = (row.source === "ACT!" ? plainText(row.subject) : String(row.subject || ""))
        || (captured ? rawNote : "");
      const note = row.noteBody !== undefined ? plainText(row.noteBody) : captured ? "" : rawNote;
      const expanded = expandedNotes.has(row.id);
      const attendeeNames = (row.attendees || []).map(person =>
        person.kind === "internal_user" ? personName(person.name) : person.name);
      return `<li class="ca-row" data-activity-kind="${escape(row.kind)}" data-ca-entry="${escape(row.id)}">
        <span class="ca-row-icon">${icon(row.kind)}</span>
        <div class="ca-row-content">
          <div class="ca-row-line"><span class="ca-row-type" title="${escape(label)}"><strong>${escape(type)}</strong>${captured
            ? '<span class="ca-captured"> · auto-captured</span>' : ""}</span>
            <span class="ca-row-date" title="${escape(detail)}">${escape(meta)}</span></div>
          ${subject ? `<p class="ca-row-subject">${escape(subject)}</p>` : ""}
          ${note ? `<p class="ca-row-note${expanded ? " ca-note-expanded" : ""}">${escape(note)}</p>
            <button type="button" class="ca-note-toggle" data-ca-note-toggle aria-expanded="${expanded}"${expanded ? "" : " hidden"}>
              ${expanded ? "Less" : "More"}</button>` : ""}
          ${full ? `<div class="ca-row-meta">${escape([row.source, ...tags,
            attendeeNames.join(", ")].filter(Boolean).join(" · "))}</div>` : ""}
          ${row.messageId ? `<button type="button" class="ca-text ca-view" data-ca-message="${escape(row.messageId)}"
            aria-label="${row.canReply ? "Open email and reply" : "Open email"}">${row.canReply ? "Reply" : "View"}</button>` : ""}
        </div>
      </li>`;
    }).join("");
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

  function assets(rows, money) {
    if (!rows.length) return "";
    const amount = value => value > 0 ? escape(money(value)) : "&mdash;";
    return `<table class="ca-assets" aria-label="EIC assets">
      <thead><tr><th scope="col"><span class="ca-sr">Scope</span></th>
        <th scope="col" class="ca-assets-total-col">Total</th>
        ${products.map(([code, name]) => `<th scope="col" title="${escape(name)}">
          <abbr title="${escape(name)}">${code}</abbr></th>`).join("")}</tr></thead>
      <tbody>${rows.map(({ label, book, total, detail, warning = "" }) => `<tr>
        <th scope="row">${escape(label)}${warning}</th>
        <td class="ca-assets-total-col">${hint(amount(total), detail, "ca-asset-total")}</td>
        ${products.map(([, , field]) => `<td>${amount(book[field])}</td>`).join("")}</tr>`).join("")}</tbody>
    </table>`;
  }

  function mount(host, options) {
    if (!host || !options?.crd) return;
    const config = { ...defaults, ...options };
    const reviewOwner = config.reviewOwner || config.ownerEmail?.(config.owner);
    const crd = String(config.crd);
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
    let state = drafts.get(crd) || null;
    let data;
    let fullData;
    let filter = "all";
    let saving = false;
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
    host.innerHTML = `<div class="ca-heading"><h3>Activity</h3><span data-ca-last></span></div>
      <div class="ca-actions" role="group" aria-label="Log activity">
        <button type="button" data-ca-open="call" aria-pressed="false">${icon("call")} Log call</button>
        <button type="button" data-ca-open="meeting" aria-pressed="false">${icon("meeting")} Log meeting</button>
        <span class="ca-action-divider" aria-hidden="true"></span>
      </div>
      <div data-ca-form></div><p class="ca-status" role="status" hidden></p>
      <div data-ca-recent><p class="ca-empty">Loading activity…</p></div>
      <details class="ca-full"><summary>Full history <span aria-hidden="true">→</span></summary>
        <div class="ca-filters" role="group" aria-label="Filter activity">
          ${["All", "Calls", "Meetings", "Emails"].map((label, i) =>
            `<button type="button" data-ca-filter="${["all", "call", "meeting", "email"][i]}"
             aria-pressed="${String(!i)}">${label}</button>`).join("")}
        </div>
        <div data-ca-history></div>
      </details>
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
    panel.append(footer);
    const saveButton = footer.querySelector(".ca-save");
    const footerStatus = footer.querySelector("[data-ca-footer-status]");
    const cancelButton = footer.querySelector(".ca-cancel");
    const picker = host.querySelector(".ca-picker");
    const search = picker.querySelector("[data-ca-search]");
    const slot = picker.querySelector("[data-ca-choices]");
    const pickerStatus = picker.querySelector("[data-ca-picker-status]");
    const region = host.querySelector("[data-ca-form]");
    const feed = host.querySelector("[data-ca-recent]");
    const history = host.querySelector("[data-ca-history]");
    const last = host.querySelector("[data-ca-last]");
    const full = host.querySelector(".ca-full");
    const status = host.querySelector(".ca-status");
    const activeRequests = new Set();
    const expandedNotes = new Set();
    notesSizer.observe(feed);
    notesSizer.observe(history);

    function showStatus(message, isError = false) {
      status.hidden = !message;
      status.textContent = message;
      status.classList.toggle("ca-error", isError);
      footerStatus.textContent = message;
      footer.classList.toggle("ca-footer-error", isError);
    }

    function begin(kind, dial) {
      if (!state || state.kind !== kind || dial) {
        const shared = state?.mode === "form" && !dial ? state : null;
        state = { id: crypto.randomUUID(), kind, mode: dial ? "prompt" : "form",
          result: "", products: shared?.products || new Set(), attendees: shared?.attendees || new Map(),
          note: shared?.note || "", dialedAt: dial?.at,
          phone: dial?.phone || config.phone || "", source: dial ? "dialer_prompt" : "manual",
          more: false };
        if (kind === "meeting") state.phone = "";
        drafts.set(crd, state);
      } else {
        state.mode = "form";
      }
      showStatus("");
      renderForm();
    }

    function closeForm() {
      drafts.delete(crd);
      state = null;
      if (picker.open) picker.close();
      renderForm();
    }

    function selectedResult(key) {
      const on = state.result === key;
      return `<button type="button" data-ca-result="${key}" aria-pressed="${on}">
        ${on ? highlight : ""}${results[key]}</button>`;
    }

    function resultControls() {
      return `<div class="ca-result-grid" role="group" aria-label="Call result">
        ${["connected","voicemail","no-answer"].map(selectedResult).join("")}
        <button type="button" data-ca-more aria-expanded="${state.more}"
          class="${state.result && !["connected","voicemail","no-answer"].includes(state.result) ? "ca-selected" : ""}">
          ${state.result && !["connected","voicemail","no-answer"].includes(state.result)
            ? highlight + escape(results[state.result]) : "More ▾"}</button>
      </div>
      ${state.more ? `<div class="ca-results-more">
        ${["callback","wrong-number","received","do-not-call"].map(key =>
          `<button type="button" data-ca-result="${key}" class="${key === "do-not-call" ? "ca-danger" : ""}">
            ${escape(results[key])}</button>`).join("")}
      </div>` : ""}`;
    }

    function renderForm() {
      summary();
      host.querySelectorAll("[data-ca-open]").forEach(button => {
        button.setAttribute("aria-pressed", String(button.dataset.caOpen === state?.kind));
        button.disabled = saving;
      });
      footer.hidden = state?.mode !== "form";
      if (!state) { region.replaceChildren(); return; }
      saveButton.textContent = saving ? "Saving…" : "Save " + state.kind;
      saveButton.disabled = saving || (state.kind === "call" && !state.result);
      cancelButton.disabled = saving;
      if (state.mode === "prompt") {
        region.innerHTML = `<div class="ca-form">
          <div class="ca-prompt-head"><strong>How did the call go?</strong><span>Dialed ${escape(clockText.format(state.dialedAt))}</span></div>
          ${resultControls()}
          <button type="button" class="ca-text" data-ca-cancel>Didn’t call — dismiss</button>
        </div>`;
        return;
      }
      const selected = [...state.attendees.values()];
      const placeholder = state.kind === "meeting" ? "Note on meeting" : "Note on call";
      region.innerHTML = `<form class="ca-form" id="${formId}">
        ${state.kind === "call" ? `<div class="ca-group">${resultControls()}</div>` : ""}
        <div class="ca-inline"><span class="ca-label">Products</span>
          <div class="ca-product-grid" role="group" aria-label="Products">
          ${products.map(([code, fullName]) => {
            const name = code === "EICIX" ? "EIC Value Fund" : fullName;
            return `<button type="button" data-ca-product="${code}"
              title="${escape(name)}" aria-label="${escape(name)} (${code})" aria-pressed="${state.products.has(code)}">
              ${state.products.has(code) ? highlight : ""}${code}</button>`;
          }).join("")}
          </div>
        </div>
        <div class="ca-inline"><span class="ca-label">Attendees</span>
          <div class="ca-attendees">
            ${attendeeChip(card.name, "", config.usedName)}
            <span data-ca-self>${attendeeChip(selfName())}</span>
            ${selected.map(person => attendeeChip(person.name, matchKey(person), person.usedName)).join("")}
            <button type="button" class="ca-add" data-ca-picker aria-haspopup="dialog"
              aria-expanded="${picker.open}">+ Add</button>
          </div>
        </div>
        <textarea class="ca-note" rows="2" maxlength="4000" data-ca-note aria-label="${placeholder}"
          placeholder="${placeholder}">${escape(state.note)}</textarea>
      </form>`;
      if (saving) region.querySelectorAll("button, textarea, input").forEach(el => { el.disabled = true; });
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
      const belowAnchor = below >= 170 || below >= above;
      picker.style.width = Math.min(300, width) + "px";
      picker.style.maxHeight = Math.min(360, height, Math.max(170, belowAnchor ? below : above)) + "px";
      const box = picker.getBoundingClientRect();
      const y = belowAnchor ? bounds.bottom + 6 : bounds.top - box.height - 6;
      picker.style.left = Math.max(left, Math.min(bounds.left, left + width - box.width)) + "px";
      picker.style.top = Math.max(top, Math.min(y, top + height - box.height)) + "px";
    }

    function renderChoices() {
      if (!picker.open || !state) return;
      const terms = searchKey(search.value).split(/\s+/).filter(Boolean);
      const account = searchKey(me().id);
      const excluded = new Set([matchKey(card), "internal_user:" + account, ...state.attendees.keys()]);
      const directoryMatches = new Set(otherContacts.map(matchKey));
      const previous = picker.contains(document.activeElement) ? document.activeElement.dataset : {};
      const activeKey = choices[Number(previous.caChoice)] && matchKey(choices[Number(previous.caChoice)]);
      const activeIndex = Number(previous.caChoice);
      const groups = [
        ["Teammates", team, person => teammateActivity.get(String(person.id))?.at || ""],
        ["EIC colleagues", staffData?.people || [], person => colleagueActivity.get(searchKey(person.id)) || ""],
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
        const visible = expanded ? matches : matches.slice(0, 8);
        const rows = visible.map(person => {
          const index = choices.push(person) - 1;
          return `<button type="button" data-ca-choice="${index}">
            <span>${escape(person.name)}</span>${person.subtitle ? `<small>${escape(person.subtitle)}</small>` : ""}</button>`;
        }).join("");
        const showAll = activity && !expanded && matches.length > 8
          ? `<button type="button" class="ca-show-all" data-ca-show="${label}">Show all (${matches.length})</button>` : "";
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

    function summary() {
      if (!data) return;
      last.textContent = data.last ? "Last touch " + ago(data.lastDay ? data.lastDay + "T00:00:00" : data.last) : "";
      const preview = data.rows.slice(0, 3);
      feed.innerHTML = preview.length ? '<ul class="ca-rows">' + renderRows(preview, false, personName, expandedNotes) + '</ul>'
        : '<p class="ca-empty">' + (data.partial ? "Some history is unavailable." : "No recent activity recorded.") + '</p>';
      fitNoteLinks(feed);
      if (data.partial && data.rows.length)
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
      const requestKey = crd + (fullHistory ? ":full" : ":recent");
      if (!force && activeRequests.has(requestKey)) return;
      const generation = loading;
      const saved = recent.get(requestKey);
      activeRequests.add(requestKey);
      try {
        const payload = !force && saved && Date.now() - saved.at < 12000 ? saved.data
          : await request("/api/log?timeline=1&crd=" + encodeURIComponent(crd) + (fullHistory ? "&full=1" : ""));
        if (!host.isConnected || generation !== loading) return;
        if (!Array.isArray(payload.rows)) throw new Error("Activity is unavailable.");
        if (recent.size >= 60) recent.delete(recent.keys().next().value);
        recent.set(requestKey, { at: Date.now(), data: payload });
        if (fullHistory) { fullData = payload; renderHistory(); }
        else { data = payload; summary(); }
      } catch {
        if (!host.isConnected || generation !== loading) return;
        if (fullHistory) history.innerHTML = '<p class="ca-empty">History unavailable. <button type="button" class="ca-text" data-ca-retry="full">Retry</button></p>';
        else feed.innerHTML = '<p class="ca-empty">Activity unavailable. <button type="button" class="ca-text" data-ca-retry="recent">Retry</button></p>';
      } finally {
        activeRequests.delete(requestKey);
      }
    }

    async function save(confirmedDoNotCall = false) {
      if (saving || !state || (state.kind === "call" && !state.result)) return;
      const chosen = state;
      if (chosen.result === "wrong-number" && chosen.phone.replace(/\D/g, "").length < 5) {
        showStatus("There’s no phone number on this activity to flag.", true); return;
      }
      saving = true;
      renderForm();
      region.querySelectorAll("button").forEach(button => { button.disabled = true; });
      showStatus("Saving " + chosen.kind + "…");
      try {
        const result = await request("/api/log", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ op: "contact_activity", id: chosen.id, crd, name: card.name,
            email: card.email, activityType: chosen.kind, result: chosen.result,
            phone: chosen.phone,
            products: [...chosen.products], attendees: [...chosen.attendees.values()], note: chosen.note,
            source: chosen.source, reviewOwner, confirmedDoNotCall }),
        });
        if (result.dnc && root.Dial) {
          root.Dial.state.dnc.set(crd, result.dnc);
          const cardHost = host.closest(".contact-panel, #sheetInner, .act-dialog-body");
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
          partial: "Saved. ACT! history synced for linked attendees.", pending: "Saved. ACT! confirmation is pending.",
        };
        showStatus(statusMap[result.activity.syncStatus] || "Saved in Advisor Map. ACT! history needs review.");
        status.scrollIntoView({ block:"nearest" });
        recent.delete(crd + ":recent");
        recent.delete(crd + ":full");
        loading++;
        load(false, true);
        if (full.open) load(true, true);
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
        full.querySelectorAll("[data-ca-filter]").forEach(el => el.setAttribute("aria-pressed", String(el === button)));
        renderHistory();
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
        fitNoteLinks(history);
        return;
      }
      if (saving) return;
      if (d.caOpen) { begin(d.caOpen); return; }
      if (!state) return;
      if ("caCancel" in d) { closeForm(); showStatus(""); return; }
      if ("caMore" in d) { state.more = !state.more; renderForm(); return; }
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
        }
        return;
      }
      if (d.caProduct) {
        if (state.products.has(d.caProduct)) state.products.delete(d.caProduct);
        else state.products.add(d.caProduct);
        renderForm();
        region.querySelector('[data-ca-product="' + d.caProduct + '"]')?.focus();
      } else if (d.caRemove) {
        state.attendees.delete(d.caRemove); renderForm();
      } else if ("caPicker" in d) {
        openPicker(button);
      }
    });

    cancelButton.addEventListener("click", () => {
      if (saving) return;
      const kind = state?.kind;
      closeForm();
      showStatus("");
      host.querySelector(`[data-ca-open="${kind}"]`)?.focus({ preventScroll:true });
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
        target.style.height = "auto";
        target.style.height = Math.max(48, Math.min(target.scrollHeight + 2, 220)) + "px";
      }
    });
    full.addEventListener("toggle", () => {
      if (full.open && !fullData) { renderHistory(); load(true); }
    });
    controllers.set(host, {
      dial(phone) {
        begin("call", { phone, at: Date.now() });
        region.scrollIntoView({ block:"nearest" });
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
        if (full.open) load(true, true);
      },
    });
    renderForm();
    load();
    loadStaff().then(payload => {
      if (!host.isConnected) return;
      staffData = payload;
      const self = region.querySelector("[data-ca-self]");
      if (self) self.innerHTML = attendeeChip(selfName());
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

  root.ContactActivityView = { ownerEmail,
    slot: staticSlot, mount, assets, hint,
    dial: (parent, phone) => lookup(parent)?.dial(phone),
    setTeam: (parent, team) => lookup(parent)?.team(team),
    refresh: (parent,key) => lookup(parent)?.refresh(key),
    setDefaults: config => { defaults = config; },
  };
})(window);

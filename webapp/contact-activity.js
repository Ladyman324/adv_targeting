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
  let staff;
  let defaults = {};
  const dateText = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
  const clockText = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  const dateOnlyText = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const MEETING_LOOKBACK_DAYS = 14;
  function localDay(time = Date.now(), offset = 0) {
    const date = new Date(time);
    date.setDate(date.getDate() + offset);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  }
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

  const matchKey = person => person.kind + ":" + person.id;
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

  function renderRows(rows, full = false, personName = nameBy) {
    return rows.map(row => {
      const date = new Date(row.at);
      const when = Number.isFinite(date.getTime()) ? row.occurredOn
        ? dateOnlyText.format(new Date(row.occurredOn + "T12:00:00Z"))
        : dateText.format(date) + " · " + clockText.format(date) : "";
      const by = row.source === "ACT!" ? plainText(row.by) : row.by;
      const label = row.source === "ACT!" ? plainText(row.label) : row.label;
      const meta = [when, personName(by)].filter(Boolean).join(" · ");
      let type = label;
      if (row.kind === "call" && !/^call/i.test(label)) type = "Call · " + label;
      if (row.kind === "email" && !row.automated && row.direction)
        type = row.direction === "inbound" ? "Email received" : "Email sent";
      const tags = [...(row.products || []), row.legacyTag, row.phoneReview && "Number reported: " + row.phoneReview,
        row.kind === "email" && row.source.startsWith("Outlook") && "Auto-captured"].filter(Boolean);
      const note = row.source === "ACT!" ? plainText(row.note) : String(row.note || "");
      const attendeeNames = (row.attendees || []).map(person =>
        person.kind === "internal_user" ? personName(person.name) : person.name);
      return `<li class="ca-row" data-activity-kind="${escape(row.kind)}">
        <span class="ca-row-icon">${icon(row.kind)}</span>
        <div class="ca-row-content">
          <div class="ca-row-line"><strong>${escape(type)}</strong><span>${escape(meta)}</span></div>
          ${note ? `<p${full ? "" : ' class="ca-preview-note"'} title="${escape(note)}">${escape(note)}</p>` : ""}
          ${full ? `<div class="ca-row-meta">${escape([row.source, ...tags,
            attendeeNames.join(", ")].filter(Boolean).join(" · "))}</div>` : ""}
        </div>
        ${row.messageId ? `<button type="button" class="ca-text ca-view" data-ca-message="${escape(row.messageId)}"
          aria-label="${row.canReply ? "Open email and reply" : "Open email"}">${row.canReply ? "Reply" : "View"}</button>` : ""}
      </li>`;
    }).join("");
  }

  function hint(label, message, className = "", accessibleName = message) {
    return `<details class="ca-hint ${className}">
      <summary title="${escape(message)}" aria-label="${escape(accessibleName)}">${label}</summary>
      <span class="ca-hint-text">${escape(message)}</span></details>`;
  }

  function assets(label, book, total, detail, money) {
    const amount = total > 0 ? escape(money(total)) : "&mdash;";
    const totalLabel = `<small>${escape(label)}</small><b>${amount}</b>`;
    return `<div class="ca-assets" aria-label="${escape(label)} EIC assets">
      ${hint(totalLabel, detail, "ca-asset-total")}
      ${products.map(([code, name, field]) =>
        `<div class="ca-asset" title="${escape(name)}"><small>${code}</small><b>${book[field] > 0
          ? escape(money(book[field])) : "&mdash;"}</b></div>`).join("")}</div>`;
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
    let team = config.team || [];
    host.innerHTML = `<div class="ca-heading"><h3>Activity</h3><span data-ca-last></span></div>
      <div class="ca-actions">
        <button type="button" data-ca-open="call" aria-pressed="false">${icon("call")} Log call</button>
        <button type="button" data-ca-open="meeting" aria-pressed="false">${icon("meeting")} Log meeting</button>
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
      </details>`;
    const region = host.querySelector("[data-ca-form]");
    const feed = host.querySelector("[data-ca-recent]");
    const history = host.querySelector("[data-ca-history]");
    const last = host.querySelector("[data-ca-last]");
    const full = host.querySelector(".ca-full");
    const status = host.querySelector(".ca-status");
    const activeRequests = new Set();

    function showStatus(message, isError = false) {
      status.hidden = !message;
      status.textContent = message;
      status.classList.toggle("ca-error", isError);
    }

    function begin(kind, dial) {
      if (!state || state.kind !== kind || dial) {
        const shared = state?.mode === "form" && !dial ? state : null;
        state = { id: crypto.randomUUID(), kind, mode: dial ? "prompt" : "form",
          result: "", products: shared?.products || new Set(), attendees: shared?.attendees || new Map(),
          note: shared?.note || "", day: shared?.day || localDay(dial?.at),
          exactTime: dial ? new Date(dial.at).toISOString() : "",
          phone: dial?.phone || config.phone || "", source: dial ? "dialer_prompt" : "manual",
          more: false, picker: "", query: "" };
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
      choices = [];
      renderForm();
    }

    function selectedResult(key) {
      const on = state.result === key;
      return `<button type="button" data-ca-result="${key}" aria-pressed="${on}">
        ${on ? highlight : ""}${results[key]}</button>`;
    }

    function resultControls() {
      return `<div class="ca-result-grid">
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
      if (!state) { region.replaceChildren(); return; }
      if (state.mode === "prompt") {
        region.innerHTML = `<div class="ca-form">
          <div class="ca-prompt-head"><strong>How did the call go?</strong><span>Dialed ${escape(clockText.format(new Date(state.exactTime)))}</span></div>
          ${resultControls()}
          <button type="button" class="ca-text" data-ca-cancel>Didn’t call — dismiss</button>
        </div>`;
        return;
      }
      const selected = [...state.attendees.values()];
      const teammateNames = team.filter(person => !state.attendees.has(matchKey(person)));
      const today = localDay();
      const oldest = state.kind === "meeting" ? localDay(Date.now(), -MEETING_LOOKBACK_DAYS) : "";
      region.innerHTML = `<form class="ca-form">
        ${state.kind === "call" ? `<div class="ca-group"><span class="ca-label">Result</span>${resultControls()}</div>` : ""}
        <div class="ca-group"><span class="ca-label">Products discussed</span>
          <div class="ca-product-grid" role="group" aria-label="Products discussed">
          ${products.map(([code,name]) => `<button type="button" data-ca-product="${code}"
            title="${escape(name)}" aria-label="${escape(name)} (${code})" aria-pressed="${state.products.has(code)}">
            ${state.products.has(code) ? highlight : ""}${code}</button>`).join("")}
          </div>
        </div>
        <div class="ca-group"><span class="ca-label">Who was there</span>
          <div class="ca-attendees">
            <span class="ca-chip">✓ ${escape(card.name)}</span>
            <span class="ca-chip" data-ca-self>✓ ${escape(selfName())}</span>
            ${selected.map(person => `<button type="button" data-ca-remove="${escape(matchKey(person))}" class="ca-chip"
              aria-label="Remove ${escape(person.name)}">${escape(person.name)} ×</button>`).join("")}
          </div>
          <div class="ca-attendee-actions">
            ${teammateNames.length ? `<button type="button" data-ca-picker="team"
              aria-expanded="${state.picker === "team"}">Add teammate</button>` : ""}
            <button type="button" data-ca-picker="colleague" aria-expanded="${state.picker === "colleague"}">Add colleague</button>
            <button type="button" data-ca-picker="contact" aria-expanded="${state.picker === "contact"}">Add contact</button>
          </div>
          ${state.picker === "team" && teammateNames.length ? `<div class="ca-attendee-options">${teammateNames.map(person =>
            `<button type="button" data-ca-teammate="${escape(person.id)}">+ ${escape(person.name)}</button>`).join("")}</div>` : ""}
          ${state.picker && state.picker !== "team" ? `<label class="ca-search-label">
              ${state.picker === "colleague" ? "Search EIC colleagues" : "Search advisors or ACT! contacts"}
              <input type="search" data-ca-search value="${escape(state.query)}" autocomplete="off"></label>
              <div class="ca-attendee-options" data-ca-choices></div>` : ""}
        </div>
        <label class="ca-group ca-note"><span class="ca-label">Note</span>
          <textarea rows="2" maxlength="4000" data-ca-note placeholder="${state.kind === "meeting"
            ? "Takeaways, objections, who to loop in" : "Add a note about the call"}">${escape(state.note)}</textarea>
        </label>
        <div class="ca-footer">
          <label class="ca-time"><span class="ca-sr">Activity date</span>
            <input type="date" data-ca-day value="${escape(state.day)}" max="${today}"
              ${oldest ? `min="${oldest}"` : ""} required></label>
          <button type="button" class="ca-text" data-ca-cancel>Cancel</button>
          <button type="submit" class="ca-save"${state.kind === "call" && !state.result ? " disabled" : ""}>
            Save ${state.kind}</button>
        </div>
      </form>`;
      if (state.picker) renderChoices();
      if (saving) region.querySelectorAll("button, textarea, input").forEach(el => { el.disabled = true; });
    }

    function renderChoices() {
      const slot = region.querySelector("[data-ca-choices]");
      if (!slot) return;
      slot.innerHTML = choices.map((person, i) => state.attendees.has(matchKey(person)) || person.id === crd ? ""
        : `<button type="button" data-ca-choice="${i}">+ ${escape(person.name)}</button>`).join("");
    }

    async function findPeople(query, token, picker) {
      const q = String(query || "").trim().toLowerCase();
      const terms = searchKey(q).split(/\s+/).filter(Boolean);
      if (picker === "contact" && q.length < 2) return;
      let matches;
      let unavailable = false;
      if (picker === "colleague") {
        const directory = await loadStaff().catch(() => null);
        unavailable = !Array.isArray(directory?.people);
        matches = (directory?.people || []).filter(person => {
          const haystack = searchKey([person.name, person.id, ...(person.aliases || [])].join(" "));
          return terms.every(term => haystack.includes(term));
        }).sort((a, b) => a.name.localeCompare(b.name));
      } else {
        const params = new URLSearchParams({ mode: "person", search: q });
        const responses = await Promise.allSettled([
          Promise.resolve().then(() => config.search?.(q) || []),
          request("/api/contact-address?" + params).then(value => value.contacts.map(person => ({
            kind: "contact", id: person.contactKey, name: person.name, email: person.email,
          }))),
        ]);
        unavailable = responses.every(response => response.status === "rejected");
        matches = responses.flatMap(response => response.status === "fulfilled" ? response.value : []);
      }
      if (state?.picker !== picker || token !== searchToken || !host.isConnected) return;
      const selectedIds = new Set([crd, searchKey(me().id)]);
      choices = [...new Map(matches.map(person => [matchKey(person), person])).values()]
        .filter(person => person.id && !selectedIds.has(searchKey(person.id)) && !state.attendees.has(matchKey(person)))
        .slice(0, picker === "colleague" ? 50 : 12);
      renderChoices();
      const slot = region.querySelector("[data-ca-choices]");
      if (!choices.length && slot) slot.textContent = unavailable
        ? (picker === "colleague" ? "Colleague directory unavailable." : "Contact search unavailable.")
        : "No matching attendees.";
    }

    function summary() {
      if (!data) return;
      last.textContent = data.last ? "Last touch " + ago(data.lastDay ? data.lastDay + "T00:00:00" : data.last) : "";
      const preview = state ? data.rows.slice(0, 1) : data.rows;
      feed.innerHTML = preview.length ? '<ul class="ca-rows">' + renderRows(preview, false, personName) + '</ul>'         : '<p class="ca-empty">' + (data.partial ? "Some history is unavailable." : "No recent activity recorded.") + '</p>';
      if (data.partial && data.rows.length)
        feed.insertAdjacentHTML("beforeend", '<p class="ca-empty">Some history is unavailable.</p>');
    }

    function renderHistory() {
      if (!fullData) { history.innerHTML = '<p class="ca-empty">Loading history…</p>'; return; }
      const rows = fullData.rows.filter(row => filter === "all" || row.kind === filter);
      history.innerHTML = (fullData.partial ? '<p class="ca-empty">Some history is unavailable.</p>' : "")
        + (rows.length ? '<ul class="ca-rows">' + renderRows(rows, true, personName) + '</ul>'
          : '<p class="ca-empty">No matching activity recorded.</p>')
        + (filter === "email" && config.followUp ? '<button type="button" class="ca-text" data-ca-follow>Send a follow-up</button>' : "");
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
      const dayInput = region.querySelector("[data-ca-day]");
      if (dayInput && !dayInput.reportValidity()) return;
      const occurrence = chosen.exactTime ? { occurredAt: chosen.exactTime } : { occurredOn: chosen.day, timeZone };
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
            ...occurrence, phone: chosen.phone,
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
        closeForm();
        const statusMap = {
          written: "Saved to ACT! history.", off: "Saved in Advisor Map.", "no-contact": "Saved in Advisor Map. ACT! link unavailable.",
          partial: "Saved. ACT! history synced for linked attendees.", pending: "Saved. ACT! confirmation is pending.",
        };
        showStatus(statusMap[result.activity.syncStatus] || "Saved in Advisor Map. ACT! history needs review.");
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
      if (!person) return;
      if (state.attendees.size >= 23) { showStatus("Choose up to 24 attendees.", true); return; }
      state.attendees.set(matchKey(person), person);
      renderForm();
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
      } else if (d.caPicker) {
        state.picker = state.picker === d.caPicker ? "" : d.caPicker;
        state.query = "";
        choices = [];
        const token = ++searchToken;
        clearTimeout(searchTimer);
        renderForm();
        region.querySelector("[data-ca-search]")?.focus();
        if (state.picker === "colleague") findPeople("", token, state.picker);
      } else if (d.caTeammate) {
        pick(team.find(person => person.id === d.caTeammate));
      } else if (d.caChoice !== undefined) pick(choices[Number(d.caChoice)]);
    });

    host.addEventListener("submit", event => { event.preventDefault(); save(); });
    host.addEventListener("keydown", event => {
      if (event.key === "Enter" && event.target.matches("[data-ca-search]")) event.preventDefault();
    });
    host.addEventListener("input", event => {
      if (!state) return;
      const target = event.target;
      if (target.matches("[data-ca-note]")) {
        state.note = target.value;
        target.style.height = "auto";
        target.style.height = Math.max(48, Math.min(target.scrollHeight + 2, 220)) + "px";
      } else if (target.matches("[data-ca-day]")) {
        state.day = target.value;
        state.exactTime = "";
      } else if (target.matches("[data-ca-search]")) {
        state.query = target.value.trim();
        const token = ++searchToken;
        choices = [];
        renderChoices();
        clearTimeout(searchTimer);
        const { query, picker } = state;
        searchTimer = setTimeout(() => findPeople(query, token, picker), 200);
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
        if (!state || saving) return;
        const focused = document.activeElement;
        const selector = focused?.matches("[data-ca-search]") ? "[data-ca-search]"
          : focused?.matches("[data-ca-note]") ? "[data-ca-note]" : "";
        const selection = selector ? [focused.selectionStart, focused.selectionEnd] : [];
        renderForm();
        const replacement = selector && region.querySelector(selector);
        if (replacement) {
          replacement.focus({ preventScroll: true });
          replacement.setSelectionRange(...selection);
        }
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
      if (self) self.textContent = "✓ " + selfName();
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

  root.ContactActivityView = { ownerEmail,
    slot: staticSlot, mount, assets, hint,
    dial: (parent, phone) => lookup(parent)?.dial(phone),
    setTeam: (parent, team) => lookup(parent)?.team(team),
    refresh: (parent,key) => lookup(parent)?.refresh(key),
    setDefaults: config => { defaults = config; },
  };
})(window);

(function (global) {
  "use strict";

  let catalog = null;
  let detail = null;
  let recipients = [];
  let sourceList = null;
  let materialReviewSnapshot = "";
  let savedListExclusions = [];
  let preparationReview = null;
  let preparationBusy = false;
  let preparationWriting = false;
  // Addresses the rep has excluded on the setup screen. A Set of lowercase
  // addresses rather than an index, so it survives the list being re-sorted or
  // re-grouped underneath it.
  let excluded = new Set();
  let openDomain = null;   // which domain group is drilled into, if any
  let cursor = 0;
  let pollTimer = null;
  let tickTimer = null;
  // Set when the rep explicitly asks to see a finished batch's messages, so the
  // completion panel does not immediately replace what they opened.
  let forceDetail = false;
  let reviewBusy = false;
  let reviewOpen = false;
  const reviewSelected = new Set();
  // Edits to a single message used to be lost by moving to the next recipient:
  // the override only existed once "Save override" was pressed, and nothing on
  // screen said so. Now the edit is the thing that matters and saving is
  // automatic -- on blur, and before any navigation that would discard it.
  let dirty = false;
  let saving = false;
  // Approval is the only browser-bound portion of a send. Once its 202 response
  // arrives, Azure owns the work and this window may close.
  let approvalPending = false;
  let approvalPreparing = false;
  let approvalSubmitting = false;
  let approvalIntent = null;
  let sendTiming = "now";
  let scheduleDate = "";
  let scheduleTime = "07:30";
  let continuationTime = "07:30";
  let deliveryPlan = null;
  let deliveryPlanKey = "";
  let deliveryPlanError = "";
  let deliveryPlanLoading = false;
  let deliveryPlanTimer = null;
  let deliveryPlanSequence = 0;
  let settingsInternalRecipients = null;
  global.addEventListener("beforeunload", (event) => {
    if (!approvalPending && !approvalPreparing && !approvalSubmitting && !hasUnfinishedEdits()) return;
    event.preventDefault();
    event.returnValue = "";
  });

  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
  const bytes = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;

  const EASTERN = "America/New_York";
  function easternParts(date) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: EASTERN, year: "numeric",
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
      hourCycle: "h23" }).formatToParts(date);
    return Object.fromEntries(parts.filter((p) => p.type !== "literal").map((p) => [p.type, p.value]));
  }
  function easternLocalToDate(day, time) {
    const match = `${day}T${time}`.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
    if (!match) return null;
    const wanted = match.slice(1).map(Number), anchor = Date.UTC(wanted[0], wanted[1] - 1,
      wanted[2], wanted[3], wanted[4]);
    const matches = [];
    for (let t = anchor - 12 * 3600000; t <= anchor + 12 * 3600000; t += 15 * 60000) {
      const p = easternParts(new Date(t));
      if (+p.year === wanted[0] && +p.month === wanted[1] && +p.day === wanted[2]
          && +p.hour === wanted[3] && +p.minute === wanted[4]) matches.push(new Date(t));
    }
    return matches.length === 1 ? matches[0] : null;
  }
  function easternLabel(date) {
    return new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, weekday: "long", year: "numeric",
      month: "long", day: "numeric", hour: "numeric", minute: "2-digit",
      timeZoneName: "short" }).format(date);
  }
  function ensureScheduleDefaults() {
    if (scheduleDate) return;
    const soon = new Date(Date.now() + 3600000);
    const p = easternParts(soon);
    scheduleDate = `${p.year}-${p.month}-${p.day}`;
    scheduleTime = `${p.hour}:${String(Math.ceil(+p.minute / 15) * 15 % 60).padStart(2, "0")}`;
    if (+p.minute > 45) {
      const later = easternParts(new Date(soon.getTime() + 3600000));
      scheduleDate = `${later.year}-${later.month}-${later.day}`; scheduleTime = `${later.hour}:00`;
    }
    const hour = Number(scheduleTime.slice(0, 2));
    if (hour < 7 || (hour === 7 && Number(scheduleTime.slice(3)) < 30)) scheduleTime = "07:30";
    if (hour > 19 || (hour === 19 && Number(scheduleTime.slice(3)) >= 30) || /^\d{4}-\d{2}-\d{2}$/.test(scheduleDate)
        && [0, 6].includes(new Date(`${scheduleDate}T12:00:00Z`).getUTCDay())) {
      let day = new Date(`${scheduleDate}T12:00:00Z`);
      do { day = new Date(day.getTime() + 86400000); }
      while ([0, 6].includes(day.getUTCDay()));
      scheduleDate = day.toISOString().slice(0, 10);
      scheduleTime = "07:30";
    }
  }
  function scheduleCheck(batch) {
    if (sendTiming !== "later") return { date: null, error: "", quarter: "" };
    const dailyProblem = dailyStartTimeProblem(scheduleTime);
    if (dailyProblem) return { date: null, error: dailyProblem, quarter: "" };
    const date = easternLocalToDate(scheduleDate, scheduleTime);
    if (!date) return { date: null, error: "Choose a valid, unambiguous Eastern time.", quarter: "" };
    const earliest = Date.now() + Number(((catalog || {}).limits || {}).cancellationSeconds || 0) * 1000;
    if (date.getTime() < earliest) return { date, error: "Choose a time after the cancellation window.", quarter: "" };
    const nowParts = easternParts(new Date());
    const maxDay = new Date(Date.UTC(Number(nowParts.year), Number(nowParts.month) - 1,
      Number(nowParts.day) + 7, 12)).toISOString().slice(0, 10);
    if (scheduleDate > maxDay)
      return { date, error: "Scheduled sending can begin no more than 7 days from now.", quarter: "" };
    return { date, error: "", quarter: "" };
  }

  function dailyStartTimeProblem(value) {
    const match = /^(\d{2}):(\d{2})$/.exec(String(value || ""));
    if (!match) return "Choose a daily delivery time.";
    const minutes = Number(match[1]) * 60 + Number(match[2]);
    return minutes < 7 * 60 + 30 || minutes >= 19 * 60 + 30
      ? "Choose a daily delivery time from 7:30 AM through 7:29 PM Eastern." : "";
  }

  function selectedDailyStartTime() {
    return sendTiming === "later" ? scheduleTime : continuationTime;
  }
  function syncScheduleInputs() {
    const dateInput = document.getElementById("emailScheduleDate");
    const timeInput = document.getElementById("emailScheduleTime");
    const continuationInput = document.getElementById("emailContinuationTime");
    if (dateInput) scheduleDate = dateInput.value || "";
    if (timeInput) scheduleTime = timeInput.value || "";
    if (continuationInput) continuationTime = continuationInput.value || "";
    const result = scheduleCheck((detail && detail.batch) || { attachmentIds: [] });
    const problem = result.error || result.quarter
      || (sendTiming === "now" ? dailyStartTimeProblem(continuationTime) : "");
    const status = document.getElementById("emailScheduleError");
    if (status) {
      status.textContent = problem || (sendTiming === "later"
        ? scheduleDisplayText(result, false)
        : `Starts as soon as approved. Any later delivery days begin at ${continuationTime} Eastern.`);
      status.classList.toggle("bad", !!problem);
      status.classList.toggle("good", !problem);
    }
    scheduleCapacityPlanRefresh(300, true);
    return result;
  }

  function parsedObject(value) {
    if (!value) return null;
    if (typeof value === "object") return value;
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch { return null; }
  }

  function storedCapacityPlan(batch) {
    return parsedObject(batch && (batch.capacityPlan || batch.deliveryPlan || batch.capacityPlanJson));
  }

  function capacitySnapshot() {
    return (catalog && (catalog.capacity || (catalog.limits && catalog.limits.capacity))) || null;
  }

  function capacityAvailable(capacity = capacitySnapshot()) {
    const fallback = catalog && catalog.limits && catalog.limits.dailyExternalLimit;
    return !!(capacity && capacity.available !== false
      && Number.isFinite(Number(capacity.dailyLimit != null ? capacity.dailyLimit : fallback)));
  }

  function capacityNumbers(capacity = capacitySnapshot()) {
    const fallback = catalog && catalog.limits && catalog.limits.dailyExternalLimit;
    const limit = Number(capacity && capacity.dailyLimit != null ? capacity.dailyLimit : fallback);
    const remaining = Number(capacity && capacity.remainingToday);
    return { limit: Number.isFinite(limit) ? limit : 0,
      remaining: Number.isFinite(remaining) ? Math.max(0, remaining) : 0 };
  }

  function capacityStatusText() {
    const capacity = capacitySnapshot();
    if (!capacityAvailable(capacity)) return "Daily email capacity is temporarily unavailable.";
    const { limit, remaining } = capacityNumbers(capacity);
    return `${remaining} of ${limit} available today`;
  }

  function setupCapacityHtml() {
    const ok = capacityAvailable();
    return `<section class="email-capacity${ok ? "" : " unavailable"}" aria-label="Daily email capacity">
      <div><b>Daily email capacity</b><strong>${esc(capacityStatusText())}</strong></div>
      <p>${ok
        ? "Resets at midnight Eastern. Approved and scheduled emails reserve capacity. Outlook drafts do not."
        : "You can still prepare emails or create Outlook drafts, but direct sending waits until capacity can be checked."}</p>
    </section>`;
  }


  function dateFromPlanDay(day) {
    if (!day) return null;
    const raw = day.startUtc || (day.day ? `${day.day}T14:00:00Z` : "");
    const date = raw && new Date(raw);
    return date && !Number.isNaN(date.getTime()) ? date : null;
  }

  function shortEasternDate(date) {
    return new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, weekday: "short",
      month: "short", day: "numeric" }).format(date);
  }

  function shortEasternDateTime(date) {
    return new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, weekday: "short",
      month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
      timeZoneName: "short" }).format(date);
  }

  function planDayLabel(day) {
    const capacity = capacitySnapshot();
    const date = dateFromPlanDay(day);
    const label = capacity && day.day && day.day === capacity.today ? "Today"
      : date ? shortEasternDate(date) : String(day.day || "Planned day");
    if (!day.startUtc || !date || label === "Today") return label;
    const time = new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, hour: "numeric",
      minute: "2-digit", timeZoneName: "short" }).format(date);
    return `${label} at ${time}`;
  }

  function selectedDateIsWeekend() {
    if (sendTiming !== "later" || !/^\d{4}-\d{2}-\d{2}$/.test(scheduleDate)) return false;
    const day = new Date(`${scheduleDate}T12:00:00Z`).getUTCDay();
    return day === 0 || day === 6;
  }

  function scheduleDisplayText(result, usePlan = true) {
    if (selectedDateIsWeekend()) {
      const first = usePlan && deliveryPlan && (deliveryPlan.days || [])[0];
      return first ? `Weekend start moves to ${planDayLabel(first)}.`
        : "Weekend delivery moves to the next business day; checking the plan…";
    }
    return result && result.date ? `Starts ${easternLabel(result.date)}` : "";
  }

  function planRemediation(plan) {
    if (!plan) return "Daily email capacity has not been checked. Outlook drafts are still available.";
    if (plan.available === false) return plan.notice
      || "Daily email capacity could not be checked. Outlook drafts are still available.";
    if (plan.fit !== false) return "";
    const total = Number(plan.recipientCount)
      || Number(detail && detail.batch && detail.batch.recipientCount) || 0;
    const scheduled = Number(plan.scheduledCount) || 0;
    const excess = Number(plan.excessCount) || Math.max(0, total - scheduled);
    const last = plan.lastSendUtc && new Date(plan.lastSendUtc);
    const through = last && !Number.isNaN(last.getTime())
      ? ` through ${shortEasternDate(last)}` : " within 7 days";
    return plan.notice || `${scheduled} of ${total} can fit${through}. Remove at least ${excess} recipient${
      excess === 1 ? "" : "s"}, schedule a smaller batch, or use Outlook drafts.`;
  }

  function capacityPlanCardHtml(plan, batch, locked = false) {
    const title = locked ? "Delivery progress" : "Proposed delivery";
    if (deliveryPlanLoading && !plan) return `<div class="email-plan-head"><b>${title}</b></div>
      <p class="email-plan-wait">Checking daily email capacity…</p>`;
    if (!plan) return `<div class="email-plan-head"><b>${title}</b></div>
      <p class="email-plan-error">${esc(deliveryPlanError || "Daily email capacity has not been checked.")}</p>`;
    const total = Number(plan.recipientCount) || Number(batch && batch.recipientCount) || 0;
    const units = Number(plan.externalUnits) || 0;
    const sent = Number(batch && batch.sentCount) || 0;
    const scheduled = Math.max(0, (Number(plan.scheduledCount) || total) - sent);
    const problem = planRemediation(plan);
    const todayEmpty = capacityAvailable() && capacityNumbers().remaining === 0;
    const firstDay = (plan.days || [])[0];
    const weekend = selectedDateIsWeekend() && plan.days && plan.days.length
      ? `Your weekend start moves to ${planDayLabel(plan.days[0])}; weekends are skipped.` : "";
    return `<div class="email-plan-head"><b>${title}</b><span>${esc(capacityStatusText())}</span></div>
      <p class="email-plan-summary">${locked
        ? `${sent} of ${total} sent · ${scheduled} scheduled`
        : `${total} recipient${total === 1 ? "" : "s"} · ${units} count toward daily capacity`}</p>
      ${(plan.days || []).length ? `<p class="paper-finish">Estimated finish · ${esc(dateFromPlanDay(plan.days.at(-1))?shortEasternDate(dateFromPlanDay(plan.days.at(-1))):planDayLabel(plan.days.at(-1)))}</p><ol class="email-plan-days">${plan.days.map((day) => {
        const messages = Number(day.messageCount) || 0, units = Number(day.units) || 0;
        return `<li><span>${esc(planDayLabel(day))}</span><i aria-hidden="true" style="--used:${Math.min(100,100*units/Math.max(1,capacityNumbers().limit))}%"></i><b>${messages} email${messages === 1 ? "" : "s"} · ${units} capacity</b></li>`;
      }).join("")}</ol>` : ""}
      ${todayEmpty && units > 0 && firstDay ? `<p class="email-plan-note">No capacity remains today. This batch begins ${esc(planDayLabel(firstDay))}.</p>` : ""}
      ${weekend ? `<p class="email-plan-note">${esc(weekend)}</p>` : ""}
      <p class="email-plan-note">Weekends are skipped. Later delivery days begin at ${esc(
        plan.dailyStartTime || selectedDailyStartTime())} Eastern.</p>
      ${problem ? `<p class="email-plan-error">${esc(problem)}</p>` : ""}`;
  }

  function compactCapacityPlan(plan) {
    if (deliveryPlanLoading && !plan) return "Checking daily email capacity…";
    if (!plan || plan.available === false) return "Daily capacity unavailable";
    if (plan.fit === false) return `${Number(plan.excessCount) || 0} recipients exceed the 7-day plan`;
    const days = (plan.days || []).length;
    return `${capacityStatusText()}${days > 1 ? ` · ${days}-day plan` : ""}`;
  }

  function approvalButtonLabel(plan) {
    if (!approvalPreparing && detail?.batch?.parentBatchId)
      return sendTiming === "later" ? "Approve Scheduled Follow-up" : "Approve &amp; Send Follow-up";
    if (approvalPreparing) return "Preparing approval…";
    if (plan && plan.multiDay) return "Approve multi-day send";
    return sendTiming === "later" ? "Approve &amp; Schedule" : "Approve &amp; Send";
  }

  function closeApprovalReview() {
    const back = document.getElementById("emailApprovalBack");
    if (back) back.remove();
    approvalIntent = null;
    approvalSubmitting = false;
  }

  function approvalReviewHtml(intent) {
    const plan = intent.plan;
    const days = plan && plan.days || [];
    const multi = days.length > 1;
    const heading = intent.mode === "drafts" ? `Create ${intent.recipientCount} Outlook drafts?`
      : multi ? `Approve a ${days.length}-day send?`
        : intent.scheduledForUtc ? `Schedule ${intent.recipientCount} emails?`
          : `Send ${intent.recipientCount} emails?`;
    const timing = intent.mode === "drafts"
      ? "Drafts are created in Outlook and are not sent."
      : intent.scheduledForUtc
        ? `The first day and every later delivery day use ${esc(intent.dailyStartTime)} Eastern.`
        : multi
          ? `The first available emails start after the cancellation window. Later days begin at ${esc(intent.dailyStartTime)} Eastern.`
          : `Sending starts after the ${Number((catalog.limits || {}).cancellationSeconds) || 0}-second cancellation window.`;
    const finalLabel = intent.followUp && intent.mode === "send"
      ? (intent.scheduledForUtc ? "Approve Scheduled Follow-up" : "Approve &amp; Send Follow-up")
      : intent.mode === "drafts"
      ? `Create ${intent.recipientCount} Outlook drafts`
      : multi ? `Approve & start ${days.length}-day send`
        : intent.scheduledForUtc ? `Approve & schedule ${intent.recipientCount}`
          : `Approve & send ${intent.recipientCount}`;
    return `<section class="email-approval-dialog" role="dialog" aria-modal="true"
        aria-labelledby="emailApprovalTitle" aria-describedby="emailApprovalIntro">
      <header><div><p class="eyebrow">Final review</p><h2 id="emailApprovalTitle">${heading}</h2></div>
        <button type="button" class="rclose" data-email="approval-cancel" aria-label="Go back">&times;</button></header>
      <div class="email-approval-body">
        <p id="emailApprovalIntro" class="email-approval-lead"><b>Nothing happens until you press the final button below.</b> ${timing}</p>
        <dl class="email-approval-facts">
          <div><dt>Recipients</dt><dd>${intent.recipientCount}</dd></div>
          ${intent.held?`<div class="warn"><dt>Held separately</dt><dd>${intent.held} awaiting materials. ${intent.mode==="send"?"After this batch completes, look for a Ready alert to review them.":"Drafts do not trigger automatic material reminders."}</dd></div>`:""}
          ${days.length&&dateFromPlanDay(days.at(-1))?`<div><dt>Last planned day</dt><dd>${esc(shortEasternDate(dateFromPlanDay(days.at(-1))))}</dd></div>`:""}
          ${intent.mode === "send" ? `<div><dt>Daily capacity</dt><dd>${Number(plan.externalUnits) || 0} counted. Verified EIC asset holders are exempt.</dd></div>` : ""}
          <div><dt>Attachments</dt><dd>${intent.attachments.length ? intent.attachments.map((a) =>
            `${esc(a.name)} (${bytes(a.size)})`).join("<br>") : "None"}</dd></div>
          ${intent.mode==="send"&&intent.attachments.length?`<div><dt>Approved files</dt><dd>New editions won\u2019t replace your attachments. If approval is withdrawn or expires, affected emails stop and we\u2019ll alert you.</dd></div>`:""}
          ${intent.unopened ? `<div class="warn"><dt>Not opened by you</dt><dd>${intent.unopened}</dd></div>` : ""}
        </dl>
        ${intent.mode === "send" && days.length ? `<div class="email-approval-plan"><h3>Exact delivery plan</h3>
          <ol>${days.map((day) => `<li><span>${esc(planDayLabel(day))}</span><i aria-hidden="true" style="--used:${Math.min(100,100*(Number(day.units)||0)/Math.max(1,capacityNumbers().limit))}%"></i><b>${Number(day.messageCount) || 0} email${
            Number(day.messageCount) === 1 ? "" : "s"} · ${Number(day.units) || 0} capacity</b></li>`).join("")}</ol></div>` : ""}
        ${intent.needsCode ? `<label class="email-passcode"><p><b>Approval passcode required</b><br>
          This batch exceeds the ${Number(catalog.limits.passcodeOver)}-recipient threshold.</p>
          <input id="emailApprovalPasscode" type="password" inputmode="numeric" autocomplete="off"
            aria-describedby="emailApprovalError"><span>Enter the passcode to enable final approval.</span></label>` : ""}
        <p id="emailApprovalError" class="email-approval-error" role="alert"></p>
      </div>
      <footer><button type="button" class="ask-btn ghost" data-email="approval-cancel">Go back</button>
        <button type="button" class="ask-btn primary" data-email="approval-confirm">${finalLabel}</button></footer>
    </section>`;
  }

  function openApprovalReview(mode, batch, timing) {
    closeApprovalReview();
    const count = tally();
    approvalIntent = {
      followUp: !!batch.parentBatchId,
      batchId: batch.id, mode, recipientCount: batch.recipientCount,
      attachmentIds: [...batch.attachmentIds],
      attachments: [...(batch.attachmentSummary||[])],
      held: Number(batch.heldCount)||0,
      scheduledForUtc: timing.date ? timing.date.toISOString() : "",
      dailyStartTime: selectedDailyStartTime(),
      plan: mode === "send" ? JSON.parse(JSON.stringify(deliveryPlan)) : null,
      needsCode: catalog.limits.passcodeOver != null
        && batch.recipientCount > catalog.limits.passcodeOver,
      unopened: count.unopened,
    };
    const back = document.createElement("div");
    back.id = "emailApprovalBack";
    back.className = "email-approval-back";
    back.innerHTML = approvalReviewHtml(approvalIntent);
    document.body.appendChild(back);
    const focus = document.getElementById(approvalIntent.needsCode
      ? "emailApprovalPasscode" : "emailApprovalTitle");
    if (focus) {
      if (!focus.hasAttribute("tabindex") && focus.id === "emailApprovalTitle")
        focus.setAttribute("tabindex", "-1");
      focus.focus();
    }
  }

  async function submitApproval(button) {
    const intent = approvalIntent;
    if (!intent || approvalSubmitting) return;
    const passcodeInput = document.getElementById("emailApprovalPasscode");
    const passcode = passcodeInput ? passcodeInput.value.trim() : "";
    const errorBox = document.getElementById("emailApprovalError");
    if (intent.needsCode && !passcode) {
      if (errorBox) errorBox.textContent = "Enter the approval passcode before continuing.";
      if (passcodeInput) passcodeInput.focus();
      return;
    }
    approvalSubmitting = true;
    approvalPending = true;
    button.disabled = true;
    button.textContent = "Approving…";
    for (const control of document.querySelectorAll('[data-email="approval-cancel"]'))
      control.disabled = true;
    if (errorBox) errorBox.textContent = "";
    try {
      detail = await api("approve", {
        batchId: intent.batchId, mode: intent.mode, reviewed: true, passcode,
        capacityPlanHash: intent.mode === "send" ? intent.plan.hash : "",
        scheduledForUtc: intent.scheduledForUtc,
        dailyStartTime: intent.dailyStartTime,
        confirmation: {
          recipientCount: intent.recipientCount,
          attachmentIds: intent.attachmentIds,
          capacityPlanHash: intent.mode === "send" ? intent.plan.hash : "",
          scheduledForUtc: intent.scheduledForUtc,
          dailyStartTime: intent.dailyStartTime,
        },
      });
      closeApprovalReview();
      deliveryPlan = storedCapacityPlan(detail.batch) || deliveryPlan;
      composerView();
      if(["drafting","scheduled","sending"].includes(detail.batch.status)){
        const text=intent.mode==="drafts"?"Approved for Outlook drafts. Nothing will send automatically.":
          detail.batch.status==="scheduled"?"Scheduled. Check Email history for progress.":"Approved. Track sending progress in Email history.";
        const head=shell().querySelector(".email-head .eyebrow");
        head.setAttribute("role","status");head.textContent=text;
      }
    } catch (error) {
      approvalSubmitting = false;
      button.disabled = false;
      for (const control of document.querySelectorAll('[data-email="approval-cancel"]'))
        control.disabled = false;
      button.textContent = intent.mode === "drafts" ? `Create ${intent.recipientCount} Outlook drafts`
        : intent.plan && intent.plan.multiDay
          ? `Approve & start ${(intent.plan.days || []).length}-day send`
          : intent.scheduledForUtc ? `Approve & schedule ${intent.recipientCount}`
            : `Approve & send ${intent.recipientCount}`;
      if (/capacity|plan/i.test(`${error.code} ${error.message}`)) {
        closeApprovalReview();
        await requestCapacityPlan({ force: true });
        notice(`${error.message} The delivery plan was refreshed; review it and approve again.`, true);
      } else {
        if (errorBox) errorBox.textContent = error.message;
        if (passcodeInput) { passcodeInput.value = ""; passcodeInput.focus(); }
      }
    } finally {
      approvalPending = false;
    }
  }

  function paintCapacityPlanNodes() {
    const locked = !!(detail && detail.batch
      && !["editing", "invalid"].includes(detail.batch.status));
    const card = document.getElementById("emailDeliveryPlan");
    if (card && detail) {
      card.innerHTML = capacityPlanCardHtml(deliveryPlan, detail.batch, locked);
      card.classList.toggle("cannot-fit", !!(deliveryPlan && deliveryPlan.fit === false));
    }
    const compact = document.getElementById("emailCapacityCompact");
    if (compact) compact.textContent = compactCapacityPlan(deliveryPlan);
    const button = document.querySelector('[data-email="approve-send"]');
    const reason = detail && !locked ? sendBlockedReason(detail.batch) : "";
    if (button) {
      button.innerHTML = approvalButtonLabel(deliveryPlan);
      button.disabled = approvalPreparing || !!reason;
      button.title = reason;
    }
    const off = document.getElementById("emailSendoff");
    if (off) { off.textContent = reason; off.hidden = !reason; }
    const scheduleStatus = document.getElementById("emailScheduleError");
    if (scheduleStatus && selectedDateIsWeekend()) {
      const result = scheduleCheck((detail && detail.batch) || { attachmentIds: [] });
      if (!result.error && !result.quarter) {
        scheduleStatus.textContent = scheduleDisplayText(result, true);
        scheduleStatus.classList.remove("bad");
        scheduleStatus.classList.add("good");
      }
    }
  }

  async function requestCapacityPlan({ force = false, repaint = false } = {}) {
    if (!detail || !detail.batch
        || !["editing", "invalid"].includes(detail.batch.status)) return deliveryPlan;
    const timing = sendTiming === "later" ? scheduleCheck(detail.batch)
      : { date: null, error: "", quarter: "" };
    const dailyStartTime = selectedDailyStartTime();
    const dailyProblem = dailyStartTimeProblem(dailyStartTime);
    if (timing.error || timing.quarter || dailyProblem) {
      deliveryPlan = null;
      deliveryPlanError = timing.error || timing.quarter || dailyProblem;
      deliveryPlanKey = "";
      paintCapacityPlanNodes();
      return null;
    }
    const scheduledForUtc = timing.date ? timing.date.toISOString() : "";
    const key = `${detail.batch.id}|${scheduledForUtc}|${dailyStartTime}|${detail.batch.recipientCount}|${detail.batch.externalCount}`;
    if (!force && deliveryPlan && key === deliveryPlanKey) return deliveryPlan;
    const sequence = ++deliveryPlanSequence;
    deliveryPlanLoading = true;
    deliveryPlanError = "";
    if (key !== deliveryPlanKey) deliveryPlan = null;
    paintCapacityPlanNodes();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const result = await api("capacity_plan", {
        batchId: detail.batch.id, scheduledForUtc, dailyStartTime,
      }, "POST", { signal: controller.signal });
      if (sequence !== deliveryPlanSequence) return deliveryPlan;
      deliveryPlan = result.deliveryPlan || null;
      deliveryPlanKey = key;
      if (!deliveryPlan) deliveryPlanError = "The daily delivery plan was not returned.";
    } catch (error) {
      if (sequence !== deliveryPlanSequence) return deliveryPlan;
      deliveryPlan = null;
      deliveryPlanKey = "";
      deliveryPlanError = error.name === "AbortError"
        ? "The daily capacity check timed out. Try again."
        : error.message || "Daily email capacity could not be checked.";
    } finally {
      clearTimeout(timeout);
      if (sequence === deliveryPlanSequence) {
        deliveryPlanLoading = false;
        if (repaint) composerView();
        else paintCapacityPlanNodes();
      }
    }
    return deliveryPlan;
  }

  function scheduleCapacityPlanRefresh(delay = 300, invalidate = false) {
    clearTimeout(deliveryPlanTimer);
    if (!detail || !detail.batch
        || !["editing", "invalid"].includes(detail.batch.status)) return;
    if (invalidate) {
      deliveryPlanSequence += 1;
      deliveryPlan = null; deliveryPlanKey = ""; deliveryPlanError = "";
      deliveryPlanLoading = false;
      paintCapacityPlanNodes();
    }
    deliveryPlanTimer = setTimeout(() => requestCapacityPlan(), delay);
  }

  async function api(op, body, method = "POST", options = {}) {
    const [operation, extraQuery = ""] = String(op).split("&", 2);
    const response = await fetch(`/api/email?op=${encodeURIComponent(operation)}${extraQuery ? `&${extraQuery}` : ""}`, {
      method, headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify({ ...body, op }) : undefined,
      signal: options.signal,
    });
    let data = {};
    try { data = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(data.error || `Email service returned ${response.status}.`);
      error.code = data.code || data.errorCode || "";
      error.status = response.status;
      throw error;
    }
    return data;
  }

  /* One-to-one sends are asynchronous now: Graph accepting /send is not proof
   * that the immutable sent item can already be read. Keep only enough local
   * metadata to resume confirmation after a reload. Draft text, recipients and
   * attachment names never enter browser storage. */
  const DIRECT_OPS_KEY = "advisorMap.directSendOps.v1";
  const directPollers = new Map();

  function directRows() {
    try {
      const rows = JSON.parse(localStorage.getItem(DIRECT_OPS_KEY) || "[]");
      const cutoff = Date.now() - 90 * 86400000;
      return Array.isArray(rows) ? rows.filter((row) => row && row.operationId
        && (!row.createdUtc || Date.parse(row.createdUtc) >= cutoff)) : [];
    } catch { return []; }
  }

  function saveDirectRows(rows) {
    try { localStorage.setItem(DIRECT_OPS_KEY, JSON.stringify(rows.slice(-50))); }
    catch { /* status recovery is useful, not permission to break sending */ }
  }

  function rememberDirect(meta) {
    const safe = { operationId: String(meta.operationId), kind: String(meta.kind || ""),
      crd: String(meta.crd || ""), sourceId: String(meta.sourceId || ""),
      createdUtc: String(meta.createdUtc || new Date().toISOString()) };
    const rows = directRows().filter((row) => row.operationId !== safe.operationId);
    rows.push(safe); saveDirectRows(rows);
    return safe;
  }

  function forgetDirect(operationId) {
    saveDirectRows(directRows().filter((row) => row.operationId !== operationId));
  }

  function emitDirect(meta, state) {
    global.dispatchEvent(new CustomEvent("directsendstatus", { detail: { ...meta, state } }));
  }

  async function directStatus(operationId) {
    const response = await fetch(`/api/email?op=direct_send_status&operationId=${encodeURIComponent(operationId)}`,
      { headers: { Accept: "application/json" } });
    let data = {};
    try { data = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(data.error || `Email service returned ${response.status}.`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function watchDirect(meta, onUpdate) {
    const id = String(meta.operationId);
    let poller = directPollers.get(id);
    if (poller) { if (onUpdate) poller.listeners.add(onUpdate); return poller.promise; }
    poller = { listeners: new Set(onUpdate ? [onUpdate] : []) };
    const notify = (state) => {
      for (const listener of poller.listeners) {
        try { listener(state); } catch { /* a closed dialog is not a send failure */ }
      }
      emitDirect(meta, state);
    };
    poller.promise = (async () => {
      let wait = 3000;
      for (let attempt = 0; attempt < 30; attempt++) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, wait));
        try {
          const state = await directStatus(id);
          notify(state);
          if (!state.pending) {
            // An uncertain operation remains a tombstone on this device too:
            // reopening the composer must warn rather than offer a fresh send.
            if (state.status !== "needs_verification") forgetDirect(id);
            return state;
          }
          wait = Math.min(60000, Math.round(wait * 1.6));
        } catch (error) {
          if (error && error.status === 404) {
            // Most often a different signed-in user on a shared browser profile
            // or a terminal tombstone past retention. It cannot be polled from
            // this identity and must not block their unrelated composer.
            forgetDirect(id);
            return null;
          }
          // Keep the durable local pointer. A reload or the next app session
          // resumes; network failure is never translated into permission to
          // submit a second message.
          wait = Math.min(60000, Math.round(wait * 1.8));
        }
      }
      return null;
    })().finally(() => directPollers.delete(id));
    directPollers.set(id, poller);
    return poller.promise;
  }

  function acceptDirect(state, meta, onUpdate) {
    if (!state || !/^[0-9a-f-]{36}$/i.test(String(state.operationId || ""))) {
      // Static/API version skew: the legacy endpoint may already have sent but
      // cannot provide durable status. Fail closed in the UI; never translate
      // an untrackable response into a green "Sent" or a retry button.
      const unknown = { status: "needs_verification", pending: false,
        message: "The API did not return a durable operation status. Do not resend; verify in Outlook." };
      if (onUpdate) onUpdate(unknown);
      return Promise.resolve(unknown);
    }
    const saved = rememberDirect({ ...meta, operationId: state.operationId });
    if (onUpdate) onUpdate(state);
    emitDirect(saved, state);
    if (!state.pending) {
      if (state.status !== "needs_verification") forgetDirect(saved.operationId);
      return Promise.resolve(state);
    }
    return watchDirect(saved, onUpdate);
  }

  function pendingDirect(kind, crd, sourceId = "") {
    return directRows().find((row) => row.kind === String(kind)
      && row.crd === String(crd) && row.sourceId === String(sourceId)) || null;
  }

  function resumeDirect() {
    for (const row of directRows()) watchDirect(row);
  }

  let emailOpener=null, returnToHistory=null, returnToLists=null;
  function hasUnfinishedEdits(){
    const back=document.getElementById("emailComposerBack");
    return !!back && !back.hidden && (templateBusy || (editing && back.querySelector("#tplSave") && templateFingerprint(collectTemplate()) !== templateBaseline) || saving || preparationWriting || commonDirty() ||
      (dirty && !!back.querySelector("#emailOneBody")) || !!back.querySelector(".mail-compose[data-edited],.bounce-review [data-edited]"));
  }

  function shell() {
    let back = document.getElementById("emailComposerBack");
    if (!back) {
      back = document.createElement("div");
      back.id = "emailComposerBack";
      back.className = "email-back";
      back.hidden = true;
      back.innerHTML = `<section class="email-compose" role="dialog" aria-modal="true" aria-labelledby="emailTitle">
        <header class="email-head"><div><p class="eyebrow">Microsoft 365</p><h2 id="emailTitle">Email</h2></div>
          <button type="button" class="rclose" data-email="close" aria-label="Close">&times;</button></header>
        <div id="emailBody" class="email-body"></div></section>`;
      document.body.appendChild(back);
    }
    if(back.hidden){
      back.querySelector(".email-head .eyebrow").textContent="Microsoft 365";
      if(document.activeElement!==document.body)emailOpener=document.activeElement;
    }
    return back;
  }

  function notice(message, bad = false) {
    const el = document.getElementById("emailNotice");
    if (el) { el.textContent = message || ""; el.classList.toggle("bad", bad); }
  }

  async function loadCatalog() {
    catalog = await api("catalog", null, "GET");
    if (global.Dial && catalog && catalog.recipientEligibility)
      global.Dial.setEmailPolicy(catalog.recipientEligibility);
    return catalog;
  }

  function connectView(error = "") {
    document.getElementById("emailBody").innerHTML = `<div class="email-connect">
      <h3>Connect your Microsoft 365 mailbox</h3>
      <p>The app will create traceable drafts in your own mailbox. It cannot create or send from another employee’s mailbox.</p>
      ${error ? `<p class="email-error">${esc(error)}</p>` : ""}
      <button type="button" class="ask-btn primary" data-email="connect">Connect Microsoft 365</button>
      <p class="email-fine">Delegated permissions: User.Read, Mail.ReadWrite, and Mail.Send. Tokens remain server-side and encrypted.</p></div>`;
  }


  /* ---------- recipients, grouped by email domain -------------------------
   * The failure this exists to prevent: a batch written for Morgan Stanley
   * advisors that quietly also goes to the eight Raymond James contacts who
   * happened to be on the same list. A flat list of sixty names does not
   * surface that -- the wrong eight look exactly like the right fifty-two.
   * Grouped by domain, a stray firm is a whole row that does not belong, which
   * is a thing a person notices in one glance rather than by reading.
   *
   * Exclusion is client-side and pre-batch: what the rep excludes here is never
   * sent to the server, so an excluded person never becomes a message that
   * could later be approved by accident.
   */
  const domainOf = (r) => String(r.email || "").toLowerCase().split("@")[1] || "(no email)";
  const keptRecipients = () => recipients.filter((r) => !excluded.has(String(r.email || "").toLowerCase()));

  function domainGroups() {
    const map = new Map();
    for (const r of recipients) {
      const d = domainOf(r);
      if (!map.has(d)) map.set(d, []);
      map.get(d).push(r);
    }
    // Biggest first: the dominant domain is almost always the intended audience,
    // so the odd ones out fall to the bottom where they read as exceptions.
    return [...map.entries()].map(([domain, people]) => ({ domain, people,
      kept: people.filter((r) => !excluded.has(String(r.email || "").toLowerCase())).length }))
      .sort((a, b) => b.people.length - a.people.length || a.domain.localeCompare(b.domain));
  }

  /* The element that actually scrolls above `el`.
   *
   * Not assumed to be any particular container: the composer has been reshaped
   * more than once, and a hard-coded id would silently stop working the next
   * time rather than obviously breaking.
   */
  function scrollParent(el) {
    for (let n = el && el.parentElement; n; n = n.parentElement) {
      const style = getComputedStyle(n);
      if (/(auto|scroll)/.test(style.overflowY) && n.scrollHeight > n.clientHeight) return n;
    }
    return document.scrollingElement;
  }

  function domainPicker() {
    const groups = domainGroups();
    const kept = keptRecipients().length, off = recipients.length - kept;
    return `<fieldset class="email-domains"><legend>Recipients by email domain</legend>
      <p class="email-fine">Check a domain to include everyone on it. Open one to
        exclude individuals. Only checked recipients are emailed.</p>
      ${groups.length > 1 ? `<p class="email-domain-acts">
        <button type="button" class="email-small" data-email="dom-all">Include all</button>
        <button type="button" class="email-small" data-email="dom-none">Exclude all</button>
      </p>` : ""}
      <ul class="email-domain-list">${groups.map((g) => {
        const state = g.kept === g.people.length ? "all" : g.kept === 0 ? "none" : "some";
        return `<li class="dom-${state}">
          <div class="email-domain-row">
            <label><input type="checkbox" data-email="dom-toggle" data-domain="${esc(g.domain)}"
              ${state === "all" ? "checked" : ""}${state === "some" ? ' data-mixed="1"' : ""}>
              <b>${esc(g.domain)}</b></label>
            <span class="email-domain-count ${state === "none" ? "off" : ""}">${g.kept} of ${g.people.length}</span>
            <button type="button" class="email-small" data-email="dom-open"
              data-domain="${esc(g.domain)}">${openDomain === g.domain ? "Hide" : "People"}</button>
          </div>
          ${openDomain === g.domain ? `<ol class="email-domain-people">${g.people.map((r) => {
            const addr = String(r.email || "").toLowerCase();
            return `<li><label><input type="checkbox" data-email="person-toggle"
              data-address="${esc(addr)}" ${excluded.has(addr) ? "" : "checked"}>
              <b>${esc(r.name || "Unnamed contact")}</b>
              <span>${esc(r.email || "No email on file")}</span></label></li>`;
          }).join("")}</ol>` : ""}</li>`;
      }).join("")}</ul>
      ${off ? `<p class="email-domain-off">${off} recipient${off === 1 ? "" : "s"} excluded.</p>` : ""}
    </fieldset>`;
  }

  // Mixed groups get the indeterminate dash rather than an unticked box, which
  // would read as "nobody on this domain" when in fact most are included.
  function paintMixed() {
    for (const box of document.querySelectorAll('[data-email="dom-toggle"][data-mixed]'))
      box.indeterminate = true;
  }


  /* Who else goes on THIS batch.
   *
   * Separate from the two standing choices in Settings, which apply to
   * everything a rep sends. This is the one-off: an introduction that a
   * teammate should see, or a colleague who asked to be kept in the loop on a
   * particular firm.
   *
   * CC, never To. Everything downstream -- logging, suppression, the
   * unsubscribe footer, {{first_name}} -- is built around one recipient per
   * message, and multiplying that is a much larger change than it looks. A CC
   * carries none of those assumptions.
   *
   * Teammates are per RECIPIENT: each advisor has their own practice, so the
   * server resolves them message by message. The colleague is per BATCH.
   */
  /* WHY an address is on this message.
   *
   * The envelope used to show Bcc with one hard-coded explanation and not show
   * Cc at all -- so a rep who had asked for a colleague to be copied, or for
   * their own address to be blind-copied, saw no evidence of either and had to
   * take it on trust. Every copied address now says where it came from.
   */
  function ccReason(address, m, b) {
    const a = String(address).toLowerCase();
    if ((m.teammateCc || []).includes(a)) return " — advisor copy";
    if (String(b.ccColleague || "").toLowerCase() === a) return " — the colleague you chose for this batch";
    if (String(b.copyInternalTo || "").toLowerCase() === a && b.copyInternal === "cc")
      return " — your standing setting: copy a colleague";
    if (String(b.senderMail || "").toLowerCase() === a && b.copySelf === "cc")
      return " — your standing setting: copy me";
    return "";
  }

  function bccReason(address, b) {
    const a = String(address).toLowerCase();
    if (String(b.senderMail || "").toLowerCase() === a && b.copySelf === "bcc")
      return " — your standing setting: copy me";
    if (String(b.copyInternalTo || "").toLowerCase() === a && b.copyInternal === "bcc")
      return " — your standing setting: copy a colleague";
    return " — added automatically because this email carries an attachment";
  }

  /* Copy specific teammates on THIS message.
   *
   * The batch-level switch is all-or-nothing across every recipient. This is
   * the per-message version, offered where the rep is actually reading the
   * email rather than before any of them exist.
   *
   * The warning is stated on each teammate who is also a recipient of this
   * batch, because ticking them DELETES their own email -- the rep's explicit
   * choice, but not one to discover afterwards.
   */
  /* Which messages have had the teammate list opened.
   *
   * Every toggle re-renders the whole step from the server's answer, so without
   * this the list collapsed the moment a rep ticked somebody -- and unticking
   * the LAST one closed it under them while they were still working in it.
   *
   * Keyed by message id rather than a single flag: moving to the next advisor
   * is a fresh decision, and their list should not be open because the previous
   * one was. Same reasoning as outcomeOpen in field.js.
   */
  const matesOpen = new Set();

  function teammatePicker(m, b, locked) {
    const mates = (m.teammatesAvailable || []).filter((t) => t.email);
    if (!mates.length && !m.teammateCc?.length && (!m.contactId||locked)) return "";
    const on = new Set((m.teammateCc || []).map((a) => String(a).toLowerCase()));
    const alsoWritten = new Set((detail.messages || [])
      .filter((x) => x.id !== m.id)
      .map((x) => String(x.recipientEmail || "").toLowerCase()));

    /* COLLAPSED, because copying a teammate is the exception.
     *
     * This was a permanently expanded list, and on a twelve-person practice it
     * pushed the subject and body -- the things a rep is actually here to edit
     * -- off the screen entirely. Most messages copy nobody, so the default
     * state should cost nothing.
     *
     * Open when somebody is already copied, so a decision already taken is
     * never hidden behind a disclosure triangle.
     */
    const chosen = mates.filter((t) => on.has(String(t.email).toLowerCase()));
    // Open if the rep opened it, or if somebody is already copied -- a decision
    // already taken is never hidden behind a disclosure triangle.
    const open = matesOpen.has(m.id) || chosen.length > 0;
    return `<details class="email-mates"${open ? " open" : ""}>
      <summary data-email="mates-open" data-id="${esc(m.id)}">
        <span class="email-mates-title">Copy an advisor</span>
        <span class="email-mates-count">${chosen.length
          ? `${chosen.length} copied`
          : `${mates.length} on this team`}</span>
      </summary>
      <div class="email-mates-list">
      ${mates.map((t) => {
        const a = String(t.email).toLowerCase();
        const clash = alsoWritten.has(a);
        return `<label class="email-mate${clash ? " clash" : ""}"${
          clash ? ' title="Also in this batch — copying them here removes their own email"' : ""}>
          <input type="checkbox" data-email="mate-toggle" data-address="${esc(a)}"
            ${on.has(a) ? "checked" : ""}${locked ? " disabled" : ""}>
          <span class="email-mate-name">${esc(t.name || a)}</span>
          <span class="email-mate-addr">${esc(a)}</span>
          ${clash ? `<span class="email-mate-flag">replaces their own email</span>` : ""}
        </label>`;
      }).join("")}
      </div>
      <p class="email-fine">A copy is visible to the advisor. Anyone who has
        unsubscribed is skipped.</p></details>`;
  }

  function copyPicker() {
    const colleagues = (catalog && catalog.internalRecipients) || [];
    /* NO TEAMMATE CONTROL HERE ANY MORE.
     *
     * There used to be a "the advisor's own teammates" checkbox on this step,
     * and it was wrong in three ways at once: it sat at the BATCH level, so it
     * applied to every recipient; it was all-or-nothing, so a rep could not
     * pick which teammate; and it ran before anyone had seen the individual
     * emails it would change.
     *
     * Copying a teammate is a per-message decision -- see teammatePicker(),
     * which renders in Step 2 beside the message it affects, names each
     * teammate, and says which of them would lose their own email as a result.
     * Two controls doing the same job differently is worse than either, so this
     * one is gone rather than left as a shortcut.
     */
    return `<fieldset class="email-copy"><legend>Copy someone on this batch</legend>
      ${colleagues.length ? `<label class="email-label">An EIC colleague
        <select id="ccColleague"><option value="">Nobody</option>${colleagues.map((r) =>
          `<option value="${esc(r.address)}">${esc(r.name)}${r.address === sourceList?.ownerEmail ? " (list owner)" : ""}</option>`).join("")}</select></label>`
        : `<p class="email-fine">No internal recipients are configured, so there is
           nobody to copy. An administrator sets <code>EMAIL_INTERNAL_RECIPIENTS</code>
           on the Function App.</p>`}
    </fieldset>`;
  }

  /* "If nobody replies, remind me when."
   *
   * Asked HERE, at the setup step, because this is the moment a rep knows what
   * the email is for -- an introduction wants a week, a document somebody asked
   * for wants three days, and a newsletter wants nothing. Asking later means
   * asking someone who has moved on.
   *
   * PRESETS, NOT A NUMBER FIELD. This is a decision made once per batch and it
   * only has to be roughly right; a free-text box is a small tax on every send
   * and invites 1-day reminders that arrive before anyone has read the mail.
   *
   * DEFAULT OFF. A batch of 400 that all come due on one morning is a queue
   * nobody reads, which is the failure the work queue is built to avoid.
   */
  const FOLLOW_UP_PRESETS = [
    { days: 0, label: "No reminder" },
    { days: 3, label: "3 days" },
    { days: 7, label: "1 week" },
    { days: 14, label: "2 weeks" },
  ];

  function followUpPicker(){
    return `<fieldset class="email-copy"><legend>If nobody replies</legend>
      <label class="email-label">Remind me to follow up
        <select id="followUpDays">${FOLLOW_UP_PRESETS.map((p) =>
          `<option value="${p.days}"${p.days === 0 ? " selected" : ""}>${esc(p.label)}</option>`).join("")}</select></label>
      <p class="email-fine">Anyone who replies drops off the reminder on their own.
        An out-of-office is not a reply.</p>
    </fieldset>`;
  }

  function materialReviewKey(preview, recipients, familyIds, attachmentIds) {
    return JSON.stringify({
      recipients: recipients.map((r) => String(r.email || "").toLowerCase()),
      familyIds, attachmentIds,
      routes: (preview.rows || []).map((r) => [r.email, r.signature, r.older,
        (r.unavailable || []).map((item) => item.familyId)]),
    });
  }

  function showFollowUpMaterialReview(preview, key) {
    const action = "follow-up-create";
    const panel = document.getElementById("emailMaterialReview");
    if (!panel) return;
    materialReviewSnapshot = key;
    const names = new Map([...seriesPicker(),...(catalog?.documents||[])].filter((doc) => doc.familyId)
      .map((doc) => [doc.familyId, doc.familyName || doc.name]));
    const held = (preview.rows || []).filter((row) => olderEdition(row) || (row.unavailable || []).length);
    const stale = (preview.rows || []).filter((row) =>
      (row.documents || []).some((doc) => doc.freshness === "stale")).length;
    panel.hidden = false;
    panel.innerHTML = `<h4>Review material periods before generating</h4>
      <p>These are the exact series periods the server would choose. Older approved material is still sendable; no PDF is swapped after generation.</p>
      <div class="email-material-review-groups">${(preview.groups || []).map((g) =>
        `<span><b>${esc(names.get(g.familyId) || g.familyId)}</b> · ${esc(channelLabel(g.channel))} ·
          ${esc(g.periodKey)} · ${g.count} attachment${g.count === 1 ? "" : "s"}</span>`).join("")}</div>
      ${stale ? `<p class="email-notice">${stale} recipient${stale === 1 ? "" : "s"} would receive an older approved edition.</p>` : ""}
      ${preview.unavailableCount ? `<p class="email-notice bad">${preview.unavailableCount} recipient${preview.unavailableCount === 1 ? "" : "s"} have no approved version for their route and must be held.</p>` : ""}
      ${held.length ? `<details><summary>Show ${held.length} older or unavailable recipients</summary>
        <ul>${held.map((row) => `<li>${esc(row.name || row.email)} — ${esc(row.channel || "unknown platform")}
          ${row.unavailable.length ? " · version unavailable" : " · older approved edition"}</li>`).join("")}</ul>
      </details>` : ""}
      <div class="email-material-review-actions">
        <button type="button" class="ask-btn primary" data-email="${esc(action)}" data-material-choice="latest">Use approved materials${preview.olderCount ? ", including older editions" : ""}${preview.unavailableCount ? "; hold unavailable" : ""}</button>
        ${preview.olderCount ? '<button type="button" class="ask-btn" data-email="' + esc(action) + '" data-material-choice="newer">Wait for the latest materials and notify me</button>' : ""}
        <button type="button" class="ask-btn ghost" data-email="material-review-cancel">Change attachments</button>
      </div>
      <p class="email-fine">${waitingNotice}</p>`;
    panel.scrollIntoView({ block: "nearest" });
  }

  const salesToken = /\[\[([a-z][a-z0-9_]{0,39})\]\]/gi;
  function messageFields(t) {
    return [...new Set([...([t.subject,t.bodyText].join("\n")).matchAll(salesToken)].map(m=>m[1].toLowerCase()))]
      .map(key=>({key,label:key.replace(/_/g," "),type:key.endsWith("date")?"date":"text",required:true,
        ...(t.fields||[]).find(f=>f.key===key)}));
  }
  function authorFields(t) {
    const body=document.getElementById("tplBody"), subject=document.getElementById("tplSubject");
    subject.closest("label").insertAdjacentHTML("beforebegin",`<details class="message-fields" id="authorFields">
      <summary>Message fields · completed by the sender</summary>
      <p>Add tokens like [[city]] or [[visit_date]] in the subject or body. Visit dates limit delivery to that day or earlier.</p>
      <input placeholder="Field name" aria-label="Field name" maxlength="40"><button type="button" class="email-small">Insert in body</button>
      <div></div></details>`);
    const host=document.getElementById("authorFields");
    host.addEventListener("change",paintSaveState);
    host.addEventListener("input",paintSaveState);
    const draw=()=>{
      const fields=messageFields({subject:subject.value,bodyText:body.value,fields:[...authorValues(),...(t.fields||[])]});
      host.querySelector("div").innerHTML=fields.map(f=>`<fieldset data-author="${f.key}"><legend>[[${f.key}]]</legend>
        <label>Label <input name="label" value="${esc(f.label)}"></label>
        <label>Type <select name="type">${["text","date","time","choice"].map(x=>`<option ${x===f.type?"selected":""}>${x}</option>`).join("")}</select></label>
        <label>Required <input name="required" type="checkbox" ${f.required?"checked":""}></label>
        <label>Hint <input name="help" value="${esc(f.help||"")}"></label>
        <label>Choices <input name="choices" placeholder="Atlanta|Nashville" value="${esc(f.choices||"")}"></label>
        <label>Date format <select name="format">${["long","short","weekday","numeric"].map(x=>`<option ${x===f.format?"selected":""}>${x}</option>`).join("")}</select></label>
        </fieldset>`).join("");
    };
    host.querySelector("button").onclick=()=>{
      const key=host.querySelector("input").value.trim().toLowerCase().replace(/\s+/g,"_");
      if(!/^[a-z][a-z0-9_]{0,39}$/.test(key)) return notice("Enter a field name using letters, numbers and underscores.",true);
      body._insertRichText("[["+key+"]]");
      draw();
    };
    for(const node of [body,subject]) node.addEventListener("input",draw);
    draw();
  }
  function authorValues(){
    return [...document.querySelectorAll("[data-author]")].map(el=>({key:el.dataset.author,
      ...Object.fromEntries([...el.querySelectorAll("[name]")].map(n=>[n.name,n.type==="checkbox"?n.checked:n.value]))}));
  }
  function stages(selected, enabled=false) {
    return `<nav class="mail-steps" aria-label="Email steps">${["Compose","Personalize","Review &amp; send"].map((x,i)=>
      `<button type="button" data-stage="${i}" ${selected===i?'aria-current="step"':""} ${enabled?"":"disabled"}><b>${i<selected?"✓":i+1}</b> ${x}</button>`).join("")}</nav>`;
  }
  // Keep the original inputs and their validation, autosave and formatting handlers.
  function mailPaper(host, from, to, subject, body, files, signature) {
    const sheet=document.createElement("div");
    sheet.className="mail-paper";
    host.querySelector(".email-label").before(sheet);
    let name=from&&from===catalog?.connection?.mailbox?senderFields().sender_name:"";
    if(name&&catalog.signatureHtml){
      const signatureCopy=document.createElement("template");
      signatureCopy.innerHTML=catalog.signatureHtml;
      const signed=signatureCopy.content.querySelector("strong")?.textContent?.trim();
      if(signed?.startsWith(name+","))name=signed;
    }
    sheet.innerHTML=`<div class="paper-row"><span>From</span><div>${name?esc(name)+"　":""}<span>${esc(from)}</span></div></div>
      <div class="paper-row"><span>To</span><div>${esc(to)}</div></div>`;
    const title=host.querySelector("#"+subject).closest("label");
    title.firstChild.textContent="Subject";
    title.classList.add("paper-row");
    const wrap=host.querySelector("#"+body).closest(".email-rich-wrap");
    const label=wrap.closest("label");
    if(label)label.firstChild.textContent="";
    wrap.querySelector(".email-rich-editor").setAttribute("aria-label",body==="emailOneBody"?"Individual message":"Shared message");
    sheet.append(title);
    sheet.insertAdjacentHTML("beforeend",'<div class="paper-files"></div>');
    sheet.append(label||wrap);
    sheet.insertAdjacentHTML("beforeend",'<div class="mail-signature">'+signature+'</div>');
    const toolbar=wrap.querySelector(".email-rich-toolbar");
    toolbar.querySelector('[data-format="removeFormat"]').textContent="Tₓ";
    if(body==="sharedBody"||body==="emailCommonBody"){
      toolbar.insertAdjacentHTML("beforeend",'<button type="button" class="paper-token">+ First name</button>');
      toolbar.lastChild.onclick=()=>{
        wrap.querySelector(".email-rich-editor").insertGreeting();
      };
    }
    paperFiles(host,files);
  }

  function paperFiles(host,files){
    const strip=host.querySelector(".paper-files");
    if(strip) strip.innerHTML=files.map(name=>`<span><svg aria-hidden="true" viewBox="0 0 16 18"><path d="M2 1h7l5 5v11H2zM9 1v5h5M5 10h6M5 13h5"/></svg>${esc(name)}</span>`).join("");
  }

  function scheduleRecipientReview(setup){
    const action=setup.querySelector("#emailCreateButton");
    setup.addEventListener("input",e=>{
      if(e.target.closest("#emailSetupPreview,#senderFields"))setup.dataset.edited="true";
    });
    let timer, sequence=0;
    const schedule=event=>{
      if(event?.target.closest("#emailPreparationReview"))return;
      if(preparationReview&&!preparationBusy&&event?.target.closest(".mail-desktop #emailSetupPreview,.mail-desktop #senderFields")){
        // Wording does not affect routing. The final prepare still rechecks every address and edition.
        preparationReview={...preparationReview,key:JSON.stringify(preparationInputs())};
        return;
      }
      clearTimeout(timer);
      const id=++sequence;

      timer=setTimeout(async()=>{
        if(!setup.isConnected||shell().hidden||preparationBusy||preparationReview)return;
        const incomplete=[...setup.querySelectorAll("[data-field],#customDays")].some(x=>!x.checkValidity()||(x.required&&!x.value.trim()));
        const inputs=preparationInputs();
        if(!inputs.recipients.length){
          paintPlatformCounts({eligible:[],blocked:savedListExclusions});
          return;
        }
        if(action.disabled)return;
        if(incomplete&&!inputs.materialFamilyIds.length&&!inputs.attachmentIds.length)return;
        const current=()=>id===sequence&&setup.isConnected&&!shell().hidden&&!preparationBusy&&!preparationReview&&
          JSON.stringify(inputs)===JSON.stringify(preparationInputs());
        try{
          const review=await checkPreparation(inputs);
          if(!current())return;
          if(incomplete)paintPlatformCounts(review);
          else showPreparationReview(review,setup.dataset.waitCurrent==="true",true);
        }catch(error){
          if(current()){
            const summary=setup.querySelector(".platform-summary");
            if(summary)summary.textContent="Counts unavailable. Review recipients to retry.";
            notice("Couldn’t verify recipients. Select Review recipients to retry. "+error.message,true);
          }
        }
      },400);
    };
    setup.addEventListener("input",schedule);
    setup.addEventListener("change",schedule);
    setup.addEventListener("refresh-files",schedule);
    schedule();
  }

  function reviewActions(r){
    if(!r.crd||(!r.canRecheck&&!r.suggestedEmail&&!/identity|not_approved|duplicate_email/.test(r.reasonCode||"")))return "";
    const button=(action,title)=>`<button type="button" data-act-check="${action}" data-key="${esc(r.crd)}">${esc(title)}</button>`;
    const checked=recentActChecks.get(r.crd);
    return `<div class="act-recipient-actions">
      ${checked?`<small>Last check ${esc(new Date(checked.at).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"}))}</small>`:""}
      ${r.suggestedEmail?button("address","Review new email"):""}
      ${r.canRecheck?button("check","Recheck ACT!"):""}
      ${r.edit&&global.ActQuality?button("edit","Edit contact"):""}
      ${global.ActQuality?button("review","Review match"):""}</div>`;
  }
  async function actRecipientAction(event,rows,dialog){
    const button=event.target.closest("[data-act-check]");
    if(!button||preparationBusy)return;
    event.preventDefault();event.stopPropagation();
    const key=button.dataset.key,action=button.dataset.actCheck;
    const row=rows.find(r=>r.crd===key);
    if(!row&&action!=="all")return;
    const cache=recentActChecks;
    const refresh=async keys=>{
      if(cache!==recentActChecks||shell().hidden||preparationBusy)return;
      const inputs=preparationInputs(),before=JSON.stringify(inputs);
      preparationBusy=true;button.disabled=true;
      notice("Rechecking contacts and materials...");
      try{
        const review=await checkPreparation(inputs,keys);
        if(cache!==recentActChecks||shell().hidden||before!==JSON.stringify(preparationInputs()))return;
        showPreparationReview(review,waitForCurrent(),true);
        const count=review.blocked.filter(r=>keys.has(r.crd)).length;
        notice(count?count+" still need review. See excluded contacts.":"Contact check passed. Review the updated recipients.");
      }catch(e){notice(e.message,true);}
      finally{preparationBusy=false;button.disabled=false;}
    };
    if(action==="review"){
      recipientGroup("Review match",[{...row,reviewDetail:true}]);
      return;
    }
    if(action==="flag"){
      global.ActQuality.flag(key,row.name||"Advisor "+key,"Email eligibility review for "+(row.name||key)+" (CRD "+key+"). "+row.reason+" Please verify the ACT! contact, primary email and CRD.");
      return;
    }
    if(action==="edit"){
      global.ActQuality.edit(key,null,()=>{dialog?.close();refresh(new Set([key]));});
      return;
    }
    if(action==="address"){
      const person=recipients.find(r=>String(r.contactId)===key);
      if(!person||!row.suggestedEmail||cache!==recentActChecks)return;
      if(recipients.some(r=>r!==person&&r.email.toLowerCase()===row.suggestedEmail.toLowerCase()))
        return global.alert("This email is already in the batch. Review both contacts.");
      if(!global.confirm("Use the verified address for "+row.name+"?\n\nPrevious: "+person.email+"\nCurrent: "+row.suggestedEmail+"\n\nMaterials and eligibility will be checked again."))return;
      person.email=row.suggestedEmail;
      const domains=document.getElementById("emailDomainPicker");
      if(domains)domains.innerHTML=domainPicker();
      paintMixed();
      clearPreparationReview();
    }
    dialog?.close();
    await refresh(new Set(action==="all"?rows.filter(r=>r.canRecheck).map(r=>r.crd):[key]));
  }
  function recipientGroup(title,people) {
    const dialog=document.createElement("dialog");
    dialog.className="edition-popover recipient-group";
    dialog.setAttribute("aria-label",title);
    dialog.innerHTML=`<header><strong>${esc(title)}</strong><button type="button">Done</button></header>
      ${people.length>8?'<input type="search" aria-label="Search recipients" placeholder="Search names or addresses">':""}
      ${people.filter(r=>r.canRecheck).length>1?'<div class="act-recipient-actions"><button type="button" data-act-check="all">Recheck all in ACT!</button></div>':""}
      <ul></ul><p hidden>No matches. Try a name or email address.</p>`;
    dialog.addEventListener("click",event=>actRecipientAction(event,people,dialog));
    const input=dialog.querySelector("input");
    function paint(){
      const q=input?.value.trim().toLowerCase();
      const rows=people.filter(r=>!q||[r.name,r.email,r.company].join(" ").toLowerCase().includes(q));
      dialog.querySelector("ul").innerHTML=rows.map(r=>`<li>${esc(r.name||r.email||r.crd||"Contact")}
        <small>${esc([r.company,r.name&&r.email,r.reason||r.unavailable?.map(item=>item.reason).filter(Boolean).join(", ")||(r.reasonCode?"Contact needs review":"")].filter(Boolean).join(" · "))}</small>
          ${r.reviewDetail?`<small>Map CRD ${esc(r.crd)} · ${esc(r.nextStep||"Ask an administrator to check this match.")}</small>
          <div class="act-recipient-actions"><button type="button" data-key="${esc(r.crd)}" data-act-check="flag">Request admin review</button></div>`:reviewActions(r)}</li>`).join("");
      dialog.querySelector("p").hidden=!!rows.length;
    }
    if(input)input.oninput=paint;
    dialog.querySelector("button").onclick=()=>dialog.close();
    dialog.onclose=()=>dialog.remove();
    document.body.append(dialog);
    paint();dialog.showModal();
  }

  function compactReview(panel,ready,held,review,automatic,includedOlder){
    const decision=panel.querySelector(".edition-decision");
    decision?.remove();
    const details=document.createElement("div");
    details.className="paper-breakdown";
    details.id="reviewBreakdown";
    const actions=panel.querySelector(".email-material-review-actions");
    while(panel.firstChild!==actions)details.append(panel.firstChild);
    const prepare=actions.querySelector("[data-email=prepare-reviewed]");
    if(prepare)prepare.textContent="Personalize "+ready.length+" email"+(ready.length===1?"":"s")+" →";
    actions.querySelector("[data-email=edit-preparation]").textContent="Edit selection";
    panel.prepend(details);
    if(decision){
      actions.before(decision);
      if(held.length&&ready.length)panel.querySelector(":scope > .email-fine")?.remove();
    }
    const previous=includedOlder?(review.preview?.rows||[]).filter(row=>!row.unavailable.length&&olderEdition(row)):[];
    const olderAddresses=new Set(previous.map(row=>row.email.toLowerCase()));
    const strip=document.createElement("div");
    strip.className="recipient-summary";
    panel.prepend(strip);
    function addGroup(label,rows,kind="hold"){
      if(!rows.length)return;
      const button=document.createElement("button");
      button.type="button";
      button.className=kind;
      button.textContent=rows.length+" "+label;
      button.onclick=()=>recipientGroup(button.textContent,rows);
      strip.append(button);
    }
    addGroup(includedOlder?"current":"ready",ready.filter(r=>!olderAddresses.has(r.email.toLowerCase())),"ready");
    addGroup("older",previous);
    addGroup("held",held);
    addGroup("excluded",review.blocked);
    const toggle=document.createElement("button");
    toggle.type="button";
    toggle.className="paper-counts";
    toggle.setAttribute("aria-controls","reviewBreakdown");
    toggle.textContent=review.selected+" total ›";
    strip.append(toggle);
    const expand=open=>{
      details.hidden=!open;
      toggle.setAttribute("aria-expanded",String(open));
      actions.querySelector(".ghost").hidden=!open;
    };
    toggle.onclick=()=>expand(details.hidden);
    expand(!automatic||!ready.length);
  }

  function editionTime(period){
    const q=/^(\d{4})-Q([1-4])$/.exec(period);
    return q?Date.UTC(+q[1],+q[2]*3,0):Date.parse(period)||0;
  }

  function editionLabel(period){
    if(/^\d{4}-(0[1-9]|1[0-2])$/.test(period))
      return new Date(period+"-01T12:00:00").toLocaleDateString("en-US",{month:"short",year:"numeric"});
    const q=/^(\d{4})-Q([1-4])$/.exec(period);
    if(q)return "Q"+q[2]+" "+q[1];
    const date=/^(\d{4})-(\d\d)-(\d\d)$/.exec(period)||/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(period);
    if(!date)return period;
    const [year,month,day]=date[1].length===4?date.slice(1):[date[3],date[1],date[2]];
    return new Date(+year,+month-1,+day).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"});
  }

  function composeLayout(){
    const setup=document.querySelector(".mail-compose");
    setup.classList.add("mail-desktop");
    const left=setup.querySelector(".mail-options"), settings=left.querySelector(".mail-settings");
    const heading=left.querySelector("h3");
    heading.textContent="Recipients";
    const summary=left.querySelector(".email-summary");
    const canChange=sourceList?.id && typeof global.openListManager==="function";
    summary.innerHTML=`<button type="button" class="paper-source" ${canChange?'title="Change list"':"disabled"}>${esc(sourceList?.name||"Selected recipients")}${canChange?" ▾":""}</button>
      <b id="emailKeptCount">${keptRecipients().length+savedListExclusions.length}</b>
      <button type="button" class="paper-review" aria-label="Review selected contacts">Review ›</button>`;
    if(canChange)summary.querySelector(".paper-source").onclick=async()=>{
      if(preparationBusy||!confirm("Discard these unsaved changes and choose another list?"))return;
      delete setup.dataset.edited;
      await act(shell().querySelector('[data-email="close"]'));
      if(!shell().hidden)return;
      await global.openListManager();
      document.querySelector('[data-lists="edit-back"]')?.click();
    };
    summary.querySelector(".paper-review").onclick=()=>{
      const panel=document.getElementById("emailPreparationReview");
      if(panel.hidden) document.getElementById("emailCreateButton").click();
      else {
        if(panel.querySelector(".paper-breakdown")?.hidden)panel.querySelector(".paper-counts").click();
        panel.querySelector("h4").focus();
      }
    };
    const capacity=left.querySelector(".email-capacity");
    if(capacity&&!capacity.classList.contains("unavailable"))settings.append(capacity);
    settings.querySelector("summary").innerHTML='<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M2 6h6m5 0h9M2 17h10m5 0h5M8 4h5v4H8zM12 15h5v4h-5z"/></svg>Additional settings <small>CC recipients, filter email domains and set follow-up reminders</small>';
    const admin=left.querySelector(".email-admin-link");
    if(admin)settings.append(admin);
    if(!left.querySelector("#emailDocs input"))left.querySelector("#emailDocs").hidden=true;
    const families=left.querySelector(".email-families");
    if(families){
      families.querySelector("legend").innerHTML='Materials <small class="material-count"></small>';
      const rows=document.createElement("div");
      rows.className="paper-series";
      rows.append(families.querySelector(".paper-columns"),...families.querySelectorAll(".email-material-row"));
      families.append(rows);
      for(const label of families.querySelectorAll("label[data-family]")){
        const editions=seriesPicker([label.dataset.family]).filter(x=>x.familyId===label.dataset.family)
          .map(x=>x.periodKey||x.asOfDate).filter(Boolean).sort((a,b)=>editionTime(a)-editionTime(b));
        if(editions.length) label.querySelector("small").textContent=editionLabel(editions.at(-1));
      }
    }
    const footer=setup.querySelector(".mail-prepare");
    footer.insertAdjacentHTML("afterbegin",'<span class="paper-counts"></span>');
    const host=setup.querySelector("#emailSetupPreview");
    if(!host.querySelector("#sharedBody"))return;
    const paint=()=>{
      const names=[...left.querySelectorAll(".email-family:checked,#emailDocs input:checked")]
        .map(box=>box.closest("label").querySelector("span").firstChild.textContent);
      if(families)families.querySelector(".material-count").textContent=names.length+" selected";
      paperFiles(setup,names);
      footer.querySelector(".paper-counts").textContent=keptRecipients().length+savedListExclusions.length+" selected";
    };
    const series=left.querySelector(".paper-series");
    if(series){
      const rows=[...series.querySelectorAll(".email-material-row")];
      const prioritize=()=>{
        rows.forEach(row=>row.style.order=row.querySelector("input").checked?"-1":"0");
        series.scrollTop=0;
      };
      prioritize();
      left.querySelector("#emailTemplate")?.addEventListener("change",prioritize);
    }
    paint();
    scheduleRecipientReview(setup);
    setup.addEventListener("refresh-files",paint);
    setup.addEventListener("change",paint);

  }

  function sharedEditor(t) {
    const host=document.getElementById("emailSetupPreview"), fields=messageFields(t);
    document.getElementById("senderFields").innerHTML=fields.length?`<div class="message-fields"><strong>Complete this message</strong>${fields.map(f=>
      `<label class="email-label">${esc(f.label)}${f.required?" *":""}
        ${f.type==="choice"?`<select data-field="${f.key}" ${f.required?"required":""}><option value="">Choose…</option>${f.choices.split("|").map(x=>`<option>${esc(x)}</option>`).join("")}</select>`:
        `<input data-field="${f.key}" type="${esc(f.type)}" maxlength="250" ${f.required?"required":""}>`}
        ${esc(f.help||"")}</label>`).join("")}</div>`:"";
    host.innerHTML=`<div class="mail-heading"><h3>Shared message</h3><button type="button" class="email-small ghost">Restore template</button></div>
      <p>From &nbsp; ${esc(catalog.connection.mailbox)}</p><p>To &nbsp; ${esc(sourceList?.name||"Selected recipients")} · One message per person</p>
      <label class="email-label">Subject<input id="sharedSubject" maxlength="500" value="${esc(t.subject)}"></label>
      <textarea id="sharedBody">${esc(t.bodyText)}</textarea>
      <p class="email-fine">Names and signatures are filled in for each recipient. Review individual emails in Personalize.</p>`;
    host.querySelector("button").onclick=()=>{if(confirm("Restore the template and clear entered fields?")) {sharedEditor(t);clearPreparationReview();}};
    wireRichEditor("sharedBody",t.bodyRichHtml);
    const editor=document.getElementById("sharedBodyEditor");
    const walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT), nodes=[];
    while(walker.nextNode()) nodes.push(walker.currentNode);
    for(const node of nodes) {
      const parts=node.data.split(/(\[\[[a-z][a-z0-9_]*\]\]|\{\{[^{}]+\}\})/gi);
      if(parts.length===1) continue;
      node.replaceWith(...parts.map((part,i)=>{
        if(i%2===0) return part;
        const mark=document.createElement("span");
        mark.dataset.token=part; mark.textContent=part; mark.contentEditable="false";
        if(part==="{{first_name}}")mark.textContent="{First name}";
        if(part.startsWith("[[")){
          mark.className="needs-value";
          mark.onclick=()=>document.querySelector('[data-field="'+part.slice(2,-2).toLowerCase()+'"]')?.focus();
        }
        return mark;
      }));
    }
    for(const mark of editor.querySelectorAll("[data-token]")){
      if(/^\{\{\s*image:/i.test(mark.dataset.token))mark.replaceWith(mark.dataset.token);
    }
    illustrate(editor,t.id,t.images);
    const subject=document.getElementById("sharedSubject");
    let pattern=t.subject;
    subject.oninput=()=>{pattern=subject.value;};
    const inputs=[...document.querySelectorAll("[data-field]")];
    const refresh=()=>{
      const display=(raw,k)=>{
        const f=fields.find(x=>x.key===k.toLowerCase());
        const v=inputs.find(x=>x.dataset.field===f?.key)?.value.trim();
        if(!v) return raw;
        if(f.type==="date")return new Date(v+"T12:00:00").toLocaleDateString("en-US",({long:{dateStyle:"long"},short:{month:"short",day:"numeric"},weekday:{dateStyle:"full"},numeric:{dateStyle:"short"}})[f.format||"long"]);
        if(f.type==="time")return new Date("2020-01-01T"+v).toLocaleTimeString("en-US",{timeStyle:"short"});
        return v;
      };
      subject.value=pattern.replace(salesToken,display);
      if(inputs.every(n=>!n.required||n.value.trim()) && document.getElementById("emailNotice")?.textContent==="Complete the required message fields.")notice("");
      editor.querySelectorAll("[data-token]").forEach(mark=>{
        if(mark.dataset.chart||mark.dataset.token.startsWith("{{"))return;
        mark.textContent=mark.dataset.token.replace(salesToken,display);
        mark.classList.toggle("needs-value",mark.textContent.startsWith("[["));
      });
    };
    inputs.forEach(el=>el.addEventListener("input",refresh));
    subject.patternValue=()=>pattern;
    if(document.body.classList.contains("field-app")){
      if(catalog.signatureHtml)host.insertAdjacentHTML("beforeend",'<div class="mail-signature">'+catalog.signatureHtml+'</div>');
    }else{
      host.querySelectorAll(":scope > p:not(.email-fine)").forEach(line=>line.remove());
      mailPaper(host,catalog.connection.mailbox,(sourceList?.name||"Selected recipients")+" ("+(keptRecipients().length+savedListExclusions.length)+" selected)","sharedSubject","sharedBody",[],catalog.signatureHtml||"");
      if(host.closest(".mail-desktop"))host.closest(".mail-desktop").dispatchEvent(new Event("refresh-files"));
    }
  }

  function preparationInputs() {
    const value = (id) => document.getElementById(id)?.value || "";
    const checked = (selector) => [...document.querySelectorAll(selector)].map((box) => box.value);
    return { fieldValues:Object.fromEntries([...document.querySelectorAll("[data-field]")].map(n=>[n.dataset.field,n.value])),
      shared:document.getElementById("sharedSubject") ? {subject:document.getElementById("sharedSubject").patternValue(),bodyText:value("sharedBody"),bodyRichHtml:richValue("sharedBody")} : undefined,
      excludeCopies:[...(sourceList?.excludedIds || []),...recipients.filter(r=>excluded.has(String(r.email||"").toLowerCase())).map(r=>r.contactId)],
      remainingFrom:sourceList?.remainingFrom || undefined,
      recipients: keptRecipients(), sourceListId: sourceList?.id || "", sourceListName: sourceList?.name || "",
      sourceListSize: sourceList?.size || 0,
      materialMode:value("batchMaterialMode"), templateId: value("emailTemplate"), attachmentIds: checked("#emailDocs input:checked"),
      materialFamilyIds: checked(".email-family:checked"), ccColleague: value("ccColleague").trim(),
      followUpDays: Number(value("followUpDays")==="custom"?value("customDays"):value("followUpDays")) };
  }

  async function checkPreparation(inputs,forceKeys=null) {
    const eligibility = await api("check_recipients", { recipients: inputs.recipients, requireSameAddress:true });
    let blocked = eligibility.excluded || [];
    const cache=recentActChecks;
    const selected=new Map(inputs.recipients.map(r=>[String(r.contactId||r.crd),r]));
    const pending=blocked.filter(r=>r.canRecheck && selected.has(r.crd) &&
      (forceKeys ? forceKeys.has(r.crd) : !cache.has(r.crd)));
    for(let i=0;i<pending.length;i+=6){
      if(cache!==recentActChecks||shell().hidden)throw Error("Selection changed.");
      const group=pending.slice(i,i+6);
      const checked=await api("check_recipients",{recipients:group.map(r=>selected.get(r.crd)),requireSameAddress:true,recheckAct:true});
      const results=new Map(checked.excluded.map(row=>[row.crd,row]));
      for(const r of group)cache.set(r.crd,{issue:results.get(r.crd),at:Date.now()});
      blocked=blocked.filter(r=>!group.includes(r)).concat(checked.excluded);
    }
    if(pending.length)global.ActQuality?.refresh();
    blocked=blocked.map(r=>{
      const issue=cache.get(r.crd)?.issue;
      return issue && issue.reasonCode===r.reasonCode && issue.email===r.email?issue:r;
    });
    const ids = new Set(blocked.map((row) => String(row.crd)));
    const eligible = inputs.recipients.filter((row) => !ids.has(String(row.contactId || row.crd || "")));
    const preview = eligible.length && inputs.materialFamilyIds.length
      ? await api("preview_materials", { recipients: eligible, templateId:inputs.templateId, materialMode:inputs.materialMode, materialFamilyIds: inputs.materialFamilyIds }) : null;
    // Standalone PDFs need routing for display only. Keep them out of variant signatures.
    const standaloneRows=!preview&&eligible.length&&inputs.attachmentIds?.length
      ? (await api("preview_materials",{recipients:eligible,materialFamilyIds:[]})).rows : null;
    return { key: JSON.stringify(inputs), standaloneRows, selected: inputs.recipients.length + savedListExclusions.length,
      blocked: [...savedListExclusions, ...blocked], eligible, preview };
  }

  let recentActChecks=new Map();
  const olderEdition=row=>row.older||row.behindCurrent||row.documents.some(doc=>doc.freshness==="stale");
  const waitForCurrent=()=>document.querySelector('input[name="editionChoice"]:checked')?.value==="wait";
  const waitingNotice="After you approve a Map send, we\u2019ll alert you in Notifications \u2192 Ready as each platform becomes available. You review each group before sending. Outlook drafts don\u2019t create alerts.";

  function modeOptions(mode){
    return [["auto","Automatic"],["acv","ACV only"],["lcv","LCV only"],["both","Both"]]
      .map(([id,label])=>`<option value="${id}" ${id===mode?"selected":""}>${label}</option>`).join("");
  }
  function syncMode(id,selector){
    const field=document.getElementById(id);
    if(!field)return;
    const families=[...document.querySelectorAll(selector)].map(box=>box.value);
    field.closest("label").hidden=!families.some(key=>/^(eic-(fact-sheet|presentation)|(?:eic-)?(?:quarterly-)?commentary)$/.test(key)
      || catalog.documents?.some(d=>d.familyId===key&&/quarterly commentary/i.test([d.category,d.familyName].join(" "))));
    const counts=document.getElementById("strategyCounts");
    if(counts)counts.textContent="";
  }
  function commentaryOptions(current,automatic=false,limit){
    const options=[["acv","ACV only"],["lcv","LCV only"],["both","Both"]];
    if(automatic)options.unshift(["","Batch default"]);
    if(limit) return options.filter(([k])=>!k||k===limit||current===k).map(([k,label])=>
      `<option value="${k}" ${k===current?"selected":""} ${k&&k!==limit?"disabled":""}>${label}</option>`).join("");
    return options.map(([k,label])=>'<option value="'+k+'" '+(current===k?"selected":"")+'>'+label+'</option>').join("");
  }
  function commentarySummary(panel,review,held){
    const rows=(review.preview?.rows||[]).filter(r=>r.commentary);
    if(!rows.length)return;
    const waiting=new Set(held.map(r=>r.email));
    const counts={acv:0,lcv:0,both:0,waiting:0};
    const group=document.createElement("details");
    group.className="ubs-summary";
    const byEmail=new Map(recipients.map(r=>[r.email.toLowerCase(),r]));
    const lines=rows.map(r=>{
      const choice=r.commentary.choice;
      counts[waiting.has(r.email)?"waiting":choice]++;
      const value=byEmail.get(r.email)?.ubsOverride||"";
      return '<label class="ubs-line"><span>'+esc(r.name||r.email)+' · '+(choice==="both"?"Both":choice.toUpperCase())+
        '<small>'+esc(r.unavailable?.[0]?.reason||r.commentary.reason)+'</small></span><select data-ubs="'+esc(r.email)+'">'+commentaryOptions(value,true,r.commentary.limit)+'</select></label>';
    });
    const summary=document.getElementById("strategyCounts");
    if(summary)summary.textContent=`${counts.acv} ACV · ${counts.lcv} LCV · ${counts.both} both · ${counts.waiting} waiting`;
    group.innerHTML='<summary>Strategy selection · ACV only '+counts.acv+' · LCV only '+counts.lcv+' · Both '+counts.both+
      ' · Waiting '+counts.waiting+'</summary><div>'+lines.join("")+'</div>';
    group.onchange=e=>{
      e.stopPropagation();
      const row=byEmail.get(e.target.dataset.ubs);
      if(!row)return;
      row.ubsOverride=e.target.value||undefined;
      const setup=panel.closest(".mail-compose");
      clearPreparationReview();
      setup.dispatchEvent(new Event("change",{bubbles:true}));
    };
    panel.prepend(group);
  }

  function preparationSelection(review, newerOnly) {
    const held = (review.preview?.rows || []).filter((row) =>
      row.unavailable.length || (newerOnly && olderEdition(row)));
    const holdEmails = new Set(held.map((row) => row.email.toLowerCase()));
    const ready = review.eligible.filter((row) => !holdEmails.has(row.email.toLowerCase()));
    return { held, ready };
  }

  function showPreparationReview(review, newerOnly = false, automatic = false, decision = "") {
    preparationReview = review;
    paintPlatformCounts(review);
    const panel = document.getElementById("emailPreparationReview");
    const { held, ready } = preparationSelection(review, newerOnly);
    const older = (review.preview?.rows || []).filter((row) => !row.unavailable.length
      && olderEdition(row));
    const choiceKey=JSON.stringify(older.map(r=>[r.email,r.signature]));
    if(!decision && panel.editionSelectionKey===choiceKey) decision=panel.querySelector('input[name="editionChoice"]:checked')?.value||"";
    panel.editionSelectionKey=choiceKey;
    if(newerOnly!==(decision==="wait"))return showPreparationReview(review,decision==="wait",automatic,decision);
    const materialNames = new Map([...seriesPicker(),...(catalog?.documents||[])].filter((doc) => doc.familyId)
      .map((doc) => [doc.familyId, doc.familyName || doc.name]));
    const domains = new Map();
    for (const row of ready) {
      const domain = domainOf(row);
      domains.set(domain, (domains.get(domain) || 0) + 1);
    }
    const readyEmails = new Set(ready.map((row) => row.email.toLowerCase()));
    const versions = new Map();
    for (const row of review.preview?.rows || []) {
      if (!readyEmails.has(row.email.toLowerCase())) continue;
      for (const doc of row.documents) {
        const name = doc.name || materialNames.get(doc.familyId) || doc.familyId;
        const label = [name, channelLabel(row.channel), doc.periodKey].filter(Boolean).join(" · ");
        versions.set(label, (versions.get(label) || 0) + 1);
      }
    }
    const localReasons = {
      identity: "The saved contact does not have a confirmed email match. Verify the person and CRD.",
      stale: "The saved email needs to be checked against current Map data. Reopen the list and try again.",
      email: "No email address is available. Check the person's primary email.",
      "email-changed": "The saved address differs from the current contact email. Verify the address.",
    };
    const unavailable = held.filter((row) => row.unavailable.length);
    panel.hidden = false;
    panel.innerHTML = `<h4 tabindex="-1">${review.selected} contact${review.selected === 1 ? "" : "s"} selected</h4>
      <p><strong>${ready.length} ready to prepare</strong></p>
      ${review.blocked.length ? `<details><summary>${review.blocked.length} need contact review</summary>
        <ul>${review.blocked.map((row) => `<li><b>${esc(row.name || row.email || row.crd || "Saved contact")}</b>
          <div>${esc(row.reason || localReasons[row.reasonCode] || "Verify the contact and current email address.")}
          </div>${reviewActions(row)}
          ${row.nextStep ? `<div>${esc(row.nextStep)}</div>` : ""}
          ${sourceList?.id && row.crd && global.Dial?.removeFromList ? `<button type="button" class="email-small"
            data-email="remove-review-contact" data-crd="${esc(row.crd)}">Remove from ${esc(sourceList.name || "saved list")}</button>` : ""}</li>`).join("")}</ul></details>` : ""}
      ${unavailable.length ? `<details><summary>${unavailable.length} waiting for approved material</summary>
        <ul>${unavailable.map((row) => `<li><b>${esc(row.name || row.email)}</b>
          <div>${row.unavailable.map((item) => esc(item.reason || materialNames.get(item.familyId) || item.familyId)).join("<br>")}</div>
          </li>`).join("")}</ul></details>` : ""}
      ${older.length ? `<details><summary>${older.length} matched to an older approved edition</summary>
        <ul>${older.map((row) => `<li>${esc(row.name || row.email)} · ${esc(channelLabel(row.channel))}
          · ${esc(row.documents.map((doc) => doc.periodKey).filter(Boolean).join(", "))}</li>`).join("")}</ul></details>` : ""}
      ${older.length||unavailable.length ? `<div class="edition-decision">
        ${older.length?`<fieldset><legend>${older.length} with older approved materials \u00b7 Choose one</legend>
          <label class="email-check"><input type="radio" name="editionChoice" value="send" ${decision==="send"?"checked":""}>Send the older approved materials now</label>
          <label class="email-check"><input type="radio" name="editionChoice" value="wait" id="emailNewerOnly" ${decision==="wait"?"checked":""}>Wait for the latest materials and notify me</label>
        </fieldset>`:""}
        <div role="status">${held.length ? ready.length
          ? `<strong>${held.length} waiting${unavailable.length?" ("+unavailable.length+" missing approval)":""}.</strong> ${waitingNotice}`
          : "Everyone is waiting. No alert is scheduled. At least one eligible recipient must be ready for a Map send." : ""}</div>
      </div>`:""}
      ${domains.size ? `<details><summary>Ready recipients by email domain</summary>
        <ul>${[...domains.entries()].sort(([a], [b]) => a.localeCompare(b))
          .map(([domain, count]) => `<li>${esc(domain)} · ${count}</li>`).join("")}</ul></details>` : ""}
      ${versions.size ? `<details><summary>Approved attachment versions</summary>
        <ul>${[...versions.entries()].map(([label, count]) => `<li>${esc(label)} · ${count}</li>`).join("")}</ul></details>` : ""}
      ${!ready.length && unavailable.length ? '<p>Change the selected attachments to include more contacts.</p>' : ""}
      <div class="email-material-review-actions">
        ${ready.length ? `<button type="button" class="ask-btn primary" data-email="prepare-reviewed">Prepare ${ready.length} email${ready.length === 1 ? "" : "s"}</button>` : ""}
        <button type="button" class="ask-btn ghost" data-email="edit-preparation">${recipients.length ? "Back to selection" : "Close"}</button>
      </div>
      ${ready.length ? '<p class="email-fine">Nothing is sent until you approve the prepared emails.</p>' : ""}`;
    panel.onclick=event=>actRecipientAction(event,review.blocked);
    if(review.blocked.filter(r=>r.canRecheck).length>1){
      panel.querySelector("details summary").insertAdjacentHTML("afterend",'<div class="act-recipient-actions"><button type="button" data-act-check="all">Recheck all in ACT!</button></div>');
    }
    const reviewButton = document.getElementById("emailCreateButton");
    if (reviewButton) reviewButton.hidden = true;
    if(panel.closest?.(".mail-desktop, .field-app .mail-compose"))compactReview(panel,ready,held,review,automatic||document.body.classList.contains("field-app"),newerOnly?0:older.length);
    commentarySummary(panel,review,held);
    const prepare=panel.querySelector('[data-email="prepare-reviewed"]');
    if(older.length&&!decision&&prepare){
      prepare.disabled=true;
      prepare.textContent="Choose materials to continue";
    }
    panel.querySelectorAll('input[name="editionChoice"]').forEach(input=>input.addEventListener("change",event=>{
      event.stopPropagation();
      const wait=input.value==="wait";
      panel.closest(".mail-compose").dataset.waitCurrent=String(wait);
      showPreparationReview(preparationReview||review,wait,panel.querySelector(".paper-breakdown")?.hidden,input.value);
      panel.querySelector('input[name="editionChoice"]:checked')?.focus({preventScroll:true});
    }));
  }

  function clearPreparationReview() {
    preparationReview = null;
    const panel = document.getElementById("emailPreparationReview");
    if (panel) {
      panel.hidden = true;
      panel.replaceChildren();
      const reviewButton = document.getElementById("emailCreateButton");
      if (reviewButton) reviewButton.hidden = false;
    }
  }

  async function prepareEmail(button, confirmed) {
    if (preparationBusy) return;
    const inputs = preparationInputs();
    for(const field of document.querySelectorAll("[data-field],#customDays")) {
      if(!field.checkValidity() || (field.required&&!field.value.trim())) { field.focus();field.reportValidity();return notice("Complete the required message fields.",true); }
    }
    const prior = preparationReview;
    if(confirmed && prior?.preview?.rows.some(r=>!r.unavailable.length&&olderEdition(r)) &&
        !document.querySelector('input[name="editionChoice"]:checked'))
      return notice("Choose whether to send older approved materials or wait.",true);
    const newerOnly = waitForCurrent();
    const back = document.getElementById("emailComposerBack");
    const current = () => button.isConnected && !back.hidden
      && JSON.stringify(preparationInputs()) === JSON.stringify(inputs)
      && preparationReview === prior;
    if (!inputs.recipients.length) return notice("Include at least one recipient to review.", true);
    if (confirmed && prior?.key !== JSON.stringify(inputs)) {
      clearPreparationReview();
      return notice("The selection changed. Review recipients again.");
    }

    preparationBusy = true;
    button.disabled = true;
    notice("Checking recipients and attachments…");
    const setup = button.closest(".email-setup");
    try {
      const review = await checkPreparation(inputs);
      if (!current()) {
        if (button.isConnected && !back.hidden) notice("The selection changed. Review recipients again.");
        return;
      }
      if (!confirmed || JSON.stringify(prior) !== JSON.stringify(review)) {
        showPreparationReview(review, confirmed ? newerOnly : setup.dataset.waitCurrent==="true");
        notice(confirmed ? "The results changed. Review the updated selection before preparing." : "");
        (document.querySelector("#emailPreparationReview .paper-breakdown[hidden]") ? document.querySelector("#emailPreparationReview .paper-counts") : document.querySelector("#emailPreparationReview h4")).focus();
        return;
      }

      const { held, ready } = preparationSelection(review, newerOnly);
      if (!ready.length) return;
      preparationWriting = true;
      setup.inert = true;
      notice("Preparing emails…");
      const signatures = review.preview && Object.fromEntries(review.preview.rows.map((row) =>
        [row.email.toLowerCase(), row.signature]));
      const expectedMaterialSignatures = signatures && Object.fromEntries(ready.map((row) => {
        const email = row.email.toLowerCase();
        return [email, signatures[email] || ""];
      }));
      const waiting=new Set(held.map(r=>r.email.toLowerCase()));
      const pending=review.eligible.filter(r=>waiting.has(r.email.toLowerCase()));
      const minimum=newerOnly ? review.preview?.newestPeriods : {};
      const sending=new Set(ready.map(r=>String(r.contactId || r.crd)));
      const excludeCopies=[...(inputs.excludeCopies||[]),
        ...[...inputs.recipients,...savedListExclusions].map(r=>String(r.contactId||r.crd||"")).filter(id=>id&&!sending.has(id))];
      if(inputs.remainingFrom && !confirm("Prepare "+ready.length+" emails for fresh approval? This permanently stops the original batch. Recipients left out will not be sent automatically. Check attachments and Cc before approving.")) {
        notice("No changes made. The original batch remains stopped.");
        return;
      }
      detail = await api("create_batch", { ...inputs, excludeCopies, recipients: ready, held:pending, minimum, waitForCurrent:newerOnly, expectedMaterialSignatures });
      sendTiming = "now"; scheduleDate = ""; scheduleTime = "07:30"; continuationTime = "07:30";
      deliveryPlan = null; deliveryPlanKey = ""; deliveryPlanError = "";
      fieldReviewId="";
      if(setup.classList?.contains("mail-desktop"))workspace={id:detail.batch.id,stage:1,query:"",edited:false,
        older:(review.preview?.rows||[]).filter(r=>!newerOnly&&!r.unavailable.length&&olderEdition(r)).map(r=>r.email.toLowerCase()),
        excluded:review.blocked,waiting:held,source:inputs.sourceListName};
      await requestCapacityPlan();
      composerView();
      if (held.length) notice(held.length+" waiting. "+waitingNotice);
    } catch (error) {
      if (!button.isConnected || back.hidden) return;
      if (confirmed) clearPreparationReview();
      notice(error.message, true);
    } finally {
      setup.inert = false;
      preparationWriting = false;
      preparationBusy = false;
      button.disabled = false;
    }
  }

  const attachmentPlatforms = ["generic", "ml", "mswm", "rj", "ubs"];
  const attachmentStatusLabels = { current: "Current", older: "Older approved",
    partial: "Partial approval", unavailable: "Unavailable" };

  const platformLabels=["Generic","ML","MS","RJ","UBS"];
  const statusIcons={
    current:'<path d="m3 8 3 3 7-7"/>',
    older:'<circle cx="8" cy="8" r="6"/><path d="M8 4v4l3 1.5"/>',
    partial:'<circle cx="8" cy="8" r="6"/><path d="M8 2a6 6 0 0 0 0 12Z" fill="currentColor" stroke="none"/>',
    unavailable:'<path d="m4 4 8 8m0-8-8 8"/>'
  };
  function statusIcon(status){
    return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${statusIcons[status]}</svg>`;
  }
  function attachmentChips(getPlatform) {
    return `<div class="email-attachment-platforms">${attachmentPlatforms.map((platform,i) => {
      const {status,selected,documents=[],unavailable=[]}=getPlatform(platform);
      const details=selected ? selected.flatMap(item=>[item.name+" · "+attachmentStatusLabels[item.status],
        ...item.documents.map(d=>attachmentVersion(d,platform)),...missingRoutes(item.unavailable)])
        : missingRoutes(unavailable);
      details.push(...documents.map(d=>attachmentVersion(d,platform)));
      const description=[channelLabel(platform)+" · "+attachmentStatusLabels[status],...details].join("\n");
      return `<button type="button" class="email-attachment-chip" data-status="${status}" title="${esc(description)}"
        ${selected?`data-platform="${platform}" data-default-status="${status}" data-editions="${esc(details.join("\n"))}" data-fixed="${esc(documents.map(d=>attachmentVersion(d,platform)).join("\n"))}"`:""}
        aria-haspopup="dialog" aria-label="${esc(description)}">${statusIcon(status)}${selected?platformLabels[i]+'<span class="platform-count">…</span>':""}</button>`;
    }).join("")}</div>`;
  }
  function missingRoutes(routes){
    return (routes||[]).map(route=>"No approved version"+(route?" for "+route.toUpperCase():""));
  }

  // Keep the actual route rows on their buttons, outside the batch payload.
  const platformRecipients=new WeakMap();
  const editionGroups=["current","older","unavailable"];
  const countLabels={current:"current",older:"older",unavailable:"unavailable"};
  function paintPlatformCounts(review){
    const host=document.getElementById("emailTemplateReadiness");
    if(!host||host.hidden)return;
    const summary=host.querySelector(".platform-summary");
    if(!summary)return;
    const rows=review.preview?.rows||review.standaloneRows||[];
    if(rows.length!==review.eligible.length||rows.some(row=>!attachmentPlatforms.includes(row.channel))){
      summary.textContent="Platform counts unavailable. Review recipients below.";
      return;
    }
    const totals={current:0,older:0,unavailable:0};
    const grouped=new Map(attachmentPlatforms.map(p=>[p,{current:[],older:[],unavailable:[]}]));
    const legacyOlder=host.dataset.legacyOlder==="true";
    for(const row of rows){
      const status=row.unavailable.length?"unavailable":olderEdition(row)||legacyOlder?"older":"current";
      grouped.get(row.channel)[status].push(row);
      totals[status]++;
    }
    for(const button of host.querySelectorAll(".email-attachment-chip")){
      const platform=button.dataset.platform;
      const groups=grouped.get(platform);
      const active=editionGroups.filter(status=>groups[status].length);
      const count=active.reduce((sum,status)=>sum+groups[status].length,0);
      const status=active.length>1?"partial":active[0]||button.dataset.defaultStatus;
      const description=active.map(key=>groups[key].length+" "+countLabels[key]).join(" · ")||"No selected recipients";
      button.dataset.status=status;
      button.classList.toggle("no-recipients",!count);
      button.querySelector("svg").outerHTML=statusIcon(status);
      button.querySelector(".platform-count").textContent=count;
      const editions=count?[...new Set(active.flatMap(key=>groups[key].flatMap(row=>
        row.documents.map(doc=>attachmentVersion(doc,platform)))))].join("\n"):button.dataset.editions;
      button.title=[channelLabel(platform)+" · "+description,editions,count?button.dataset.fixed:""].filter(Boolean).join("\n");
      button.setAttribute("aria-label",button.title);
      platformRecipients.set(button,groups);
    }
    summary.textContent=editionGroups.map(key=>totals[key]+" "+countLabels[key])
      .concat(review.blocked.length?[review.blocked.length+" excluded"]:[]).join(" · ");
  }

  function recipientBreakdown(groups){
    if(!groups)return "";
    return editionGroups.map(key=>{
      const rows=groups[key];
      if(!rows.length)return "";
      return `<section data-status="${key}"><h4>${attachmentStatusLabels[key]} · ${rows.length}</h4>
        <ul>${rows.map(row=>{
          const notes=[...row.documents.map(doc=>attachmentVersion(doc,row.channel)),
            ...row.unavailable.map(item=>item.reason||"No approved version")];
          return `<li><strong>${esc(row.name||row.email)}</strong>${row.name?`<small>${esc(row.email)}</small>`:""}
            ${notes.map(text=>`<small>${esc(text)}</small>`).join("")}</li>`;
        }).join("")}</ul></section>`;
    }).join("");
  }

  function showEdition(event){
    const button=event.target.closest(".email-attachment-chip");
    if(!button)return;
    const dialog=document.createElement("dialog");
    dialog.className="edition-popover";
    dialog.setAttribute("aria-labelledby","editionHeading");
    const groups=platformRecipients.get(button);
    const [heading,...details]=button.title.split("\n");
    const lines=groups&&!button.classList.contains("no-recipients")
      ? button.dataset.fixed.split("\n").filter(Boolean) : details;
    const family=button.closest(".email-material-row")?.querySelector("label b")?.textContent;
    dialog.innerHTML=`<header><strong id="editionHeading">${esc(heading)}</strong><button type="button">Done</button></header>
      ${family?"<b>"+esc(family)+"</b>":""}${lines.map(line=>"<p>"+esc(line)+"</p>").join("")}`;
    if(groups)dialog.insertAdjacentHTML("beforeend",recipientBreakdown(groups));
    dialog.querySelector("button").onclick=()=>dialog.close();
    dialog.onclose=()=>dialog.remove();
    dialog.onclick=e=>{if(e.target===dialog){
      const r=dialog.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dialog.close();
    }};
    document.body.append(dialog);
    dialog.showModal();
  }

  function attachmentVersion(doc, platform) {
    const via = doc.channel === "generic" && platform !== "generic" ? "Generic approved for this platform" : "";
    const date = [doc.periodKey, doc.asOfDate].filter(Boolean);
    return [doc.name, [...new Set(date)].join(" / ") || "Date not recorded", via].filter(Boolean).join(" - ");
  }

  function platformAvailability(familyId, platform) {
    return catalog.materialAvailability?.[familyId]?.[platform]
      || { status: "unavailable", documents: [], unavailable: [""] };
  }

  function renderAttachmentReadiness() {
    const host = document.getElementById("emailTemplateReadiness");
    const { templateId, materialFamilyIds, attachmentIds } = preparationInputs();
    const chosen = (catalog.templates || []).find((template) => template.id === templateId);
    const suggestions = templateRequirements(chosen, catalog.documents);
    const docs = seriesPicker([...materialFamilyIds,...suggestions.familyIds]);
    const families = new Map(docs.filter((doc) => doc.familyId)
      .map((doc) => [doc.familyId, doc.familyName || doc.name]));
    const missing = suggestions.familyIds.filter((id) => !families.has(id));
    const included = [...new Set([...materialFamilyIds, ...missing])];
    if (!included.length && !attachmentIds.length && !suggestions.missingDocumentIds.length) {
      host.hidden = true;
      host.replaceChildren();
      return;
    }
    const legacy = docs.filter((doc) => attachmentIds.includes(doc.id));
    const byPlatform = (platform) => {
      const selected = included.map((id) => ({
        name: families.get(id) || id,
        ...platformAvailability(id, platform),
      }));
      const status = selected.some((item) => item.status === "unavailable") || suggestions.missingDocumentIds.length
        ? "unavailable" : selected.some((item) => item.status === "partial") ? "partial"
        : selected.some((item) => item.status === "older") || legacy.some((doc) => materialStatus(doc) === "stale")
          ? "older" : "current";
      return { status, selected, documents:legacy.map(doc=>({...doc,channel:""})) };
    };
    const open = host.querySelector("details")?.open;
    host.hidden = false;
    host.dataset.legacyOlder=String(legacy.some(doc=>materialStatus(doc)==="stale"));
    host.innerHTML = attachmentChips(byPlatform)
      + '<div class="platform-summary" role="status">Checking recipients…</div>'
      + `<details class="paper-versions"${open ? " open" : ""}><summary>Selected attachment versions and dates</summary>
        ${attachmentPlatforms.map((platform) => `<div class="email-attachment-edition">
          <b>${esc(channelLabel(platform))}</b><ul>
          ${byPlatform(platform).selected.map((item) => item.documents.map((doc) =>
            `<li>${esc(attachmentVersion(doc, platform))}</li>`).join("")
            + (item.unavailable.length ? `<li>${esc(item.name)}: no approved version${
              item.unavailable[0] ? ` for ${esc(item.unavailable.join(", ").toUpperCase())}` : ""}</li>` : "")).join("")}
          ${legacy.map((doc) => `<li>${esc(attachmentVersion({ ...doc, channel: "" }, platform))}</li>`).join("")}
          ${suggestions.missingDocumentIds.length ? "<li>Recommended attachment unavailable</li>" : ""}
          </ul></div>`).join("")}</details>`;
  }

  function setupView(){
    preparationReview = null;
    const templates = catalog.templates || [], docs = seriesPicker(templates.flatMap(t=>templateRequirements(t,catalog.documents).familyIds));
    const legacyDocs = docs.filter((d) => !d.familyId && materialSendable(d));

    const familyMap = new Map();
    docs.filter((d) => d.familyId).forEach((d) => {
      const family = familyMap.get(d.familyId) || { id: d.familyId, name: d.familyName || d.name, category: d.category, channels: new Set() };
      if ((d.channel || "generic") === "generic") family.name = d.familyName || d.name;
      if (materialSendable(d)) family.channels.add(d.channel || "generic");
      familyMap.set(d.familyId, family);
    });
    const families = [...familyMap.values()];
    const familyPicker = families.length ? '<fieldset class="email-docs email-families"><legend>Material series</legend>'
      + '<div class="paper-columns"><span>Material</span><span>Gen.</span><span>ML</span><span>MS</span><span>RJ</span><span>UBS</span></div>'
      + families.map((f) => '<div class="email-material-row"><label data-family="' + esc(f.id) + '" data-current="' + (f.channels.size ? '1' : '0')
        + '"><input type="checkbox" class="email-family" value="' + esc(f.id) + '"'
        + (f.channels.size ? '' : ' disabled') + '><span><b>'
        + esc(f.name) + '</b><small>' + esc(f.category || 'Material') + ' / '
        + (f.channels.size ? 'Latest approved edition routes by recipient' : 'No approved sendable version')
        + '</small></span></label>' + attachmentChips((platform) => platformAvailability(f.id, platform)) + '</div>').join('')
      + '</fieldset>' : '';
    document.getElementById("emailBody").innerHTML = `<div class="email-setup mail-compose">${stages(0)}<div class="mail-columns"><aside class="mail-options"><h3>Recipients &amp; materials</h3>
      <p class="email-summary"><b id="emailKeptCount">${keptRecipients().length+savedListExclusions.length}</b> selected · From <b>${esc(catalog.connection.mailbox)}</b></p>
      ${setupCapacityHtml()}
      ${templates.length ? `<label class="email-label">Template<select id="emailTemplate">${templates.map((t) =>
        `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join("")}</select></label>`
        : `<p class="email-error">There are no approved templates yet.${catalog.isAdmin
            ? ` Use <b>Manage templates</b> below to publish one.`
            : ` An email administrator needs to publish one before you can send.`}</p>`}
      <label class="email-label strategy-select" hidden>Material selection
        <select id="batchMaterialMode">${modeOptions("auto")}</select>
        <small id="strategyCounts" aria-live="polite"></small>
      </label>
      <div id="emailTemplateReadiness" class="email-template-readiness" hidden></div>
      <p id="emailTplNotes" class="email-tpl-notes"></p>
      <div id="senderFields"></div>
      ${familyPicker}
      <p id="emailRequirementWarning" class="email-notice" hidden></p>
      <fieldset class="email-docs" id="emailDocs"><legend>Approved attachments</legend>${legacyDocs.length ? legacyDocs.map((d) =>
        `<label data-doc="${esc(d.id)}"><input type="checkbox" value="${esc(d.id)}"> <span>${esc(d.name)}</span><small>${bytes(d.size)}</small></label>`).join("")
        : `<p>No additional legacy attachments are available. You can continue without them.</p>`}</fieldset>
      ${catalog.isAdmin ? `<p class="email-admin-link">
        <button type="button" class="email-small" data-email="templates">Manage templates</button>
        <button type="button" class="email-small" data-email="docs">Manage approved documents</button></p>` : ""}
      <details class="mail-settings"><summary>Additional settings <small>CC, domains and follow-up</small></summary>
      ${copyPicker()}
      ${followUpPicker()}
      <div id="emailDomainPicker">${domainPicker()}</div></details></aside><main id="emailSetupPreview"></main></div><div class="mail-prepare">
      <p id="emailNotice" class="email-notice" role="status"></p>
      <div id="emailPreparationReview" class="email-material-review email-preparation-review" hidden></div>
      <button type="button" id="emailCreateButton" class="ask-btn primary" data-email="review-preparation"${
        templates.length && recipients.length ? "" : " disabled"}>Review recipients</button></div></div>`;
    const compose=document.querySelector(".mail-compose");
    compose.addEventListener("click",showEdition);
    const key=document.createElement("div");
    key.className="edition-key";
    key.innerHTML=Object.entries(attachmentStatusLabels).map(([status,label])=>
      `<span data-status="${status}">${statusIcon(status)}${label}</span>`).join("");
    compose.querySelector(".email-families")?.after(key);
    document.querySelector(".mail-compose").addEventListener("input",event=>{
      if(preparationReview&&!event.target.closest("#emailPreparationReview,.mail-desktop #emailSetupPreview,.mail-desktop #senderFields"))clearPreparationReview();
    });
    const reminder=document.getElementById("followUpDays");
    if(reminder){
      reminder.add(new Option("Custom days","custom"));
      reminder.insertAdjacentHTML("afterend",'<input type="number" id="customDays" aria-label="Days after sending" min="1" max="365" value="21" disabled hidden>');
      reminder.onchange=()=>{const n=document.getElementById("customDays");n.disabled=n.hidden=reminder.value!=="custom";n.required=!n.disabled;};
    }
    // The Word templates carried instructions to the rep inside the body --
    // "INSERT LCV PERFORMANCE PAGE HERE AND ATTACH...". Those belong on screen,
    // not in the message, so they live on the template and are shown here.
    // Existing templates store suggestions in historical required* columns.
    // Preselect them, but the rep may remove or replace them before generation.
    const showSuggested = () => {
      const picker = document.getElementById("emailTemplate");
      const chosen = picker && templates.find((x) => x.id === picker.value);
      const chosenRequirements = templateRequirements(chosen, docs);
      const suggested = new Set(chosenRequirements.documentIds);
      const suggestedFamilies = new Set(chosenRequirements.familyIds);
      const preview = document.getElementById("emailSetupPreview");
      const restore=sourceList?.remainingFrom && chosen && chosen.id===sourceList.templateId &&
        Number(chosen.version)===Number(sourceList.version) && !messageFields(chosen).length;
      for (const label of document.querySelectorAll(".email-families label[data-family]")) {
        const box = label.querySelector("input");
        const isSuggested = suggestedFamilies.has(label.dataset.family);
        const id=label.dataset.family;
        const pinned=/^eic-(acv|lcv)-(fact-sheet|presentation)$/.test(id);
        const hasPinned=/^eic-(fact-sheet|presentation)$/.test(id) && ["acv","lcv"].some(s=>suggestedFamilies.has(id.replace(/^eic-/,"eic-"+s+"-")));
        const row=label.closest(".email-material-row");
        if(row)row.style.display=(pinned&&!isSuggested)||hasPinned?"none":"";
        box.disabled = label.dataset.current !== "1";
        box.checked = isSuggested && !box.disabled;
        label.classList.toggle("recommended", isSuggested);
        let tag = label.querySelector(".email-req-tag");
        if (isSuggested && !tag) {
          tag = document.createElement("em"); tag.className = "email-req-tag";
          tag.textContent = "recommended"; label.appendChild(tag);
        } else if (!isSuggested && tag) tag.remove();
      }
      for (const label of document.querySelectorAll("#emailDocs label[data-doc]")) {
        const box = label.querySelector("input");
        const isSuggested = suggested.has(label.dataset.doc);
        box.checked = isSuggested;
        label.classList.toggle("recommended", isSuggested);
        let tag = label.querySelector(".email-req-tag");
        if (isSuggested && !tag) {
          tag = document.createElement("em"); tag.className = "email-req-tag";
          tag.textContent = "recommended"; label.appendChild(tag);
        } else if (!isSuggested && tag) tag.remove();
      }
      document.getElementById("batchMaterialMode").value=chosen?.ubsMode||"auto";
      showSelectionWarning();
      if(preview && restore) sharedEditor({...chosen,subject:sourceList.subject,
        bodyText:sourceList.bodyText,bodyRichHtml:sourceList.bodyRichHtml||""});
      else if(preview && chosen) sharedEditor(chosen);
    };
    const showSelectionWarning = () => {
      syncMode("batchMaterialMode",".email-family:checked");
      renderAttachmentReadiness();
      const picker = document.getElementById("emailTemplate");
      const chosen = picker && templates.find((x) => x.id === picker.value);
      const suggestions = templateRequirements(chosen, docs);
      const removed = [...document.querySelectorAll(".email-families label[data-family], #emailDocs label[data-doc]")]
        .filter((label) => {
          const id = label.dataset.family || label.dataset.doc;
          return (label.dataset.family ? suggestions.familyIds : suggestions.documentIds).includes(id)
            && !label.querySelector("input").checked;
        });
      const warning = document.getElementById("emailRequirementWarning");
      if (warning) {
        const notes = [];
        if (removed.length) notes.push("You removed a recommended attachment. Double-check the email text so it accurately describes what will be sent.");
        if (suggestions.missingDocumentIds.length) notes.push("A recommended document is no longer in the approved catalog. Ask an email administrator to update this template.");
        warning.textContent = notes.join(" ");
        warning.hidden = !notes.length;
      }
    };

    const showNotes = () => {
      const picker = document.getElementById("emailTemplate");
      const chosen = picker && templates.find((x) => x.id === picker.value);
      const box = document.getElementById("emailTplNotes");
      box.textContent = (chosen && chosen.repNotes) || "";
      box.hidden = !box.textContent;
    };
    const picker = document.getElementById("emailTemplate");
    if(sourceList?.remainingFrom && picker){
      if(templates.some(t=>t.id===sourceList.templateId)) picker.value=sourceList.templateId;
      const hint=document.createElement("p");
      hint.className="email-notice";
      hint.textContent="Remaining recipients only. Check template, attachments and Cc again. Remove anyone contacted separately. The original batch stays stopped.";
      picker.closest("label").after(hint);
    }
    if (picker) picker.addEventListener("change", () => { showNotes(); showSuggested(); });
    for (const box of document.querySelectorAll(".email-family, #emailDocs input[type=checkbox]"))
      box.addEventListener("change", showSelectionWarning);
    showNotes();
    showSuggested();
    if(!document.body.classList.contains("field-app"))composeLayout();
    else{
      const setup=document.querySelector(".mail-compose");
      const heading=setup.querySelector(".mail-options h3");
      heading.textContent=sourceList?.name||"Recipients";
      const template=setup.querySelector("#emailTemplate")?.closest("label");
      if(template){
        template.firstChild.textContent="Choose template";
        const summary=setup.querySelector(".email-summary");
        summary.after(template,setup.querySelector(".strategy-select"),setup.querySelector("#emailTemplateReadiness"),setup.querySelector("#emailTplNotes"));
      }
      scheduleRecipientReview(setup);
    }
    document.querySelector(".email-setup").addEventListener("change", (event) => {
      if (!event.target.closest("#emailPreparationReview,.mail-desktop #emailSetupPreview,.mail-desktop #senderFields") && preparationReview) clearPreparationReview();
    });
    paintMixed();
  }


  /* ---- sender health (EmailAdministrator only) ----------------------------
   * Deliberately not a spam-complaint dashboard. Of 114,309 mailable advisor
   * addresses, 20 are consumer mailboxes -- everyone else sits behind a
   * corporate gateway, and corporate tenants do not run feedback loops. A
   * complaint rate here would read zero forever and mean nothing.
   *
   * These four are what a corporate gateway actually tells us, and each row
   * carries what to DO about the number, because four percentages with no
   * interpretation just moves the problem along.
   */
  let healthDays = 90;
  let healthGrouping = "sender";
  let healthData = null;

  function healthView(data, message = "", bad = false) {
    document.getElementById("emailTitle").textContent = "Sender health";
    const reps = (data && data.reps) || [];
    const byDomain = healthGrouping === "domain";
    const rows = byDomain ? (data && data.domains) || [] : reps;
    const chip = (lvl, label, value, count, total) =>
      `<div class="hz ${esc(lvl)}"><span class="hz-n">${value}</span>
        <span class="hz-l">${esc(label)}</span>
        <small>${count} of ${total}</small></div>`;

    document.getElementById("emailBody").innerHTML = `<div class="email-health">
      <p class="email-next">Delivery reports show bounces, deferrals, policy refusals and unsubscribes. Recipient firms do not report spam complaints here.</p>
      ${message ? `<p class="${bad ? "email-error" : "email-ok"}">${esc(message)}</p>` : ""}
      <div class="email-health-range" role="group" aria-label="Group sender health">
        <span class="email-fine">View</span>
        ${[["sender", "By sender"], ["domain", "By domain"]].map(([value, label]) =>
          `<button type="button" class="email-small${healthGrouping === value ? " on" : ""}"
            data-email="health-group" data-group="${value}" aria-pressed="${healthGrouping === value}">${label}</button>`).join(" ")}
      </div>
      ${byDomain ? '<p class="email-fine">Recipient domains across all senders. Rates use combined counts; fewer than 30 sends is a small sample.</p>' : ""}
      <p class="email-health-range">Last
        ${[30, 90, 180].map((d) => `<button type="button" class="email-small${
          d === healthDays ? " on" : ""}" data-email="health-days" data-days="${d}">${d} days</button>`).join(" ")}
        ${data ? `<span class="email-fine">${data.totals.sends.toLocaleString()} messages,
          ${data.totals.events.toLocaleString()} delivery reports</span>` : ""}</p>

      ${rows.length ? rows.map((r) => `<section class="email-health-rep">
        <div class="email-section-head"><div>
          <p class="eyebrow">${r.sent.toLocaleString()} sent${r.lastSentUtc
            ? ` &middot; last ${esc(String(r.lastSentUtc).slice(0, 10))}` : ""}</p>
          <h3>${esc(byDomain ? r.domain : r.userName)}</h3></div></div>
        <div class="hz-row">
          ${chip(r.levels.hard, "hard bounces", r.rates.hard.toFixed(1) + "%", r.hard, r.sent)}
          ${chip(r.levels.soft, "deferrals", r.rates.soft.toFixed(1) + "%", r.soft, r.sent)}
          ${chip(r.levels.policy, "policy refusals", r.rates.policy.toFixed(1) + "%", r.policy, r.sent)}
          ${chip(r.levels.unsubscribe, "unsubscribes", r.rates.unsubscribe.toFixed(1) + "%", r.unsubscribed, r.sent)}
        </div>
        <ul class="email-advice">${(r.advice || []).map((a) =>
          `<li class="adv-${esc(a.level)}">${esc(a.text)}</li>`).join("")}</ul>
        ${(byDomain ? r.senders : r.domains).length ? `<details class="email-jump"><summary>${byDomain ? "By sender" : "By recipient domain"}
          (${(byDomain ? r.senders : r.domains).length})</summary>
          <table class="email-health-table"><thead><tr><th>${byDomain ? "Sender" : "Domain"}</th><th>Sent</th>
            <th>Hard</th><th>Deferred</th><th>Policy</th><th>Unsub</th></tr></thead><tbody>
            ${(byDomain ? r.senders : r.domains).map((d) => `<tr>
              <td>${esc(byDomain ? d.userName : d.domain)}</td><td>${d.sent}</td>
              <td class="${esc(d.levels.hard)}">${d.hard}</td>
              <td class="${esc(d.levels.soft)}">${d.soft}</td>
              <td class="${esc(d.levels.policy)}">${d.policy}</td>
              <td>${d.unsubscribed}</td></tr>`).join("")}
          </tbody></table></details>` : ""}
        ${(r.codes || []).length ? `<p class="email-fine">Most common codes:
          ${r.codes.map((c) => `<code>${esc(c.code)}</code> &times;${c.n}`).join(", ")}</p>` : ""}
      </section>`).join("")
        : `<p class="email-doc-none">No sending activity in this window yet. Delivery reports
           are collected by the bounce sweeper, which must be switched on
           (<code>EMAIL_BOUNCE_SWEEP_ENABLED=1</code>).</p>`}

      <div class="email-done-actions">
        <button type="button" class="ask-btn" data-email="docs-back">Back</button></div></div>`;
  }

  async function openBounceReport(request){
    const {rows}=await api("bounce_report",null,"GET");
    if(request!==viewRequest)return;
    document.getElementById("emailTitle").textContent="Bounce review";
    const host=document.getElementById("emailBody");
    host.innerHTML=`<div class="bounce-review"><div><input type="search" placeholder="Search address, sender or code" aria-label="Search bounces">
      <select aria-label="Review status"><option>Unresolved</option><option>Reviewed</option><option>All</option></select>
      <button class="ask-btn ghost" data-email="docs-back">Back</button></div>
      <p class="email-fine">Last 90 days · Reviewing a report does not change suppression or ACT! mail codes.</p>
      <p role="status"></p><section></section></div>`;
    const filter=host.querySelector("select"), search=host.querySelector("input"), section=host.querySelector("section");
    rows.forEach((r,i)=>{
      const el=document.createElement("details");
      el.innerHTML=`<summary><strong>${esc(r.address)}</strong> ${esc(r.kind)} ${esc(r.code||"")} · ${esc(new Date(r.at).toLocaleDateString())} <b>${esc(r.status)}</b></summary>
        <p>Sender · ${esc(r.sender)}</p>
        ${r.url?`<a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">Open in ACT! ↗</a>`:r.contactKey?'<button type="button" data-contact-review>View linked contact</button>':""}
        <textarea rows="2" maxlength="500" aria-label="Review note" placeholder="Review note">${esc(r.note)}</textarea>
        <select aria-label="Status for ${esc(r.address)}"><option>Open</option><option>Reviewing</option><option>Needs research</option><option>Corrected</option><option>Already corrected</option><option>Invalid address</option><option>Delivery resolved</option><option>Reviewed</option></select>
        <button class="ask-btn">Save review</button><small role="status"></small>`;
      const state=el.querySelector("select"), save=el.querySelector(".ask-btn"), status=el.querySelector("small");
      const audit=()=>{status.textContent=r.by?r.by+" · "+new Date(r.when).toLocaleString():"";};
      state.value=r.status;audit();
      const noteBox=el.querySelector("textarea");
      const mark=()=>el.toggleAttribute("data-edited",state.value!==r.status || noteBox.value!==r.note);
      state.onchange=noteBox.oninput=mark;
      if(r.contactKey && global.ActQuality){
        const edit=document.createElement("button");
        edit.type="button";edit.className="dq-edit";edit.textContent="Compare and edit ACT!";
        edit.onclick=()=>global.ActQuality.edit(r.contactKey,null,res=>{
          status.textContent=res.fields.emailAddress!==r.address?"ACT! address differs. Check it before marking reviewed.":"ACT! updated. Original address remains suppressed.";
          state.value=res.fields.emailAddress && res.fields.emailAddress!==r.address?"Corrected":"Reviewing";mark();
        });
        el.querySelector("textarea").before(edit);
      }
      const contact=el.querySelector("[data-contact-review]");
      if(contact)contact.onclick=async()=>{
        if(host.querySelector("[data-edited]")){status.textContent="Save your review before opening a contact.";return;}
        try{await global.openReminderContact({crd:r.contactKey,advisorName:r.address});document.getElementById("emailComposerBack").hidden=true;}
        catch{status.textContent="Search ACT! for "+r.address;}
      };
      save.onclick=async()=>{
        save.disabled=state.disabled=noteBox.disabled=true;
        const note=noteBox.value, next=state.value;
        try{
          const result=await api("bounce_review",{id:r.id,user:r.user,etag:r.etag,status:next,note});
          Object.assign(r,result,{status:next,note});mark();audit();el.querySelector("b").textContent=next;
          el.open=false;draw();
        }catch(e){status.textContent=e.message;}
        finally{save.disabled=state.disabled=noteBox.disabled=false;}
      };
      section.append(el);
    });
    function draw(){
      let count=0;
      rows.forEach((r,i)=>{
        const show=(filter.value==="All"||(filter.value==="Reviewed")===(!["Open","Reviewing","Needs research"].includes(r.status))) &&
          [r.address,r.sender,r.code,r.kind].join(" ").toLowerCase().includes(search.value.toLowerCase().trim());
        section.children[i].hidden=!show;if(show)count++;
      });
      host.querySelector('[role="status"]').textContent=count+" of "+rows.length+" delivery reports";
    }
    filter.onchange=search.oninput=draw;draw();
  }

  async function openHealth() {
    healthData = null;
    document.getElementById("emailTitle").textContent = "Sender health";
    document.getElementById("emailBody").innerHTML = `<p class="email-next">Loading…</p>`;
    try {
      healthData = await api(`sender_health&days=${healthDays}`, null, "GET");
      healthView(healthData);
    } catch (e) { healthView(null, e.message, true); }
  }

  async function openDailyCaps() {
    document.getElementById("emailTitle").textContent = "Email sending limits";
    document.getElementById("emailBody").innerHTML = `<p class="email-next">Loading...</p>`;
    try {
      const data = await api("daily_caps", null, "GET");
      document.getElementById("emailBody").innerHTML = `<div class="email-health admin-limits">
        <p class="email-next">Default limits · ${data.defaultLimit} external recipients per day (verified EIC asset holders exempt) · ${data.defaultIntervalSeconds} seconds between sends</p>
        <p class="email-fine">Limits reset at midnight Eastern. Pacing applies across batches and individual sends. Review and suppression rules still apply.</p>
        ${data.reps.length ? data.reps.map((rep) => `<section class="email-health-rep" data-cap-user="${esc(rep.userId)}">
          <h3>${esc(rep.mailbox || rep.userId)}</h3>
          <div class="admin-limit"><p class="email-fine" data-cap-summary>${rep.override ? `Custom limit set ${esc(String(rep.override.updatedUtc || "").slice(0, 10))}
            by ${esc(rep.override.by || "administrator")}` : "Using the normal limit"}</p>
          <label>Recipients per day
            <input class="email-cap-input" type="number" min="${data.defaultLimit}" max="${data.maxLimit}"
              step="1" value="${rep.limit}" required></label>
          <button type="button" class="ask-btn" data-email="cap-save">Save limit</button>
          <p class="email-limit-save-status" data-cap-status role="status"></p></div>
          <div class="admin-limit">
          <label>Minimum seconds between sends
            <input class="email-interval-input" type="number"
              min="${data.defaultIntervalSeconds}" max="${data.maxIntervalSeconds}"
              step="1" value="${rep.intervalSeconds}" required></label>
          <button type="button" class="ask-btn" data-email="interval-save">Save pacing</button>
          <p class="email-limit-save-status" data-interval-status role="status"></p>
          <p class="email-fine" data-interval-summary>${rep.intervalOverride
            ? `Custom pacing set ${esc(String(rep.intervalOverride.updatedUtc || "").slice(0, 10))}
              by ${esc(rep.intervalOverride.by || "administrator")}`
            : "Using the normal pacing"}</p></div>
        </section>`).join("") : `<p class="email-doc-none">No salespeople have connected Microsoft 365 yet.</p>`}
        <div class="email-done-actions"><button type="button" class="ask-btn"
          data-email="docs-back">Back</button></div></div>`;
    } catch (error) {
      document.getElementById("emailBody").innerHTML = `<div class="email-health">
        <p class="email-error">${esc(error.message)}</p>
        <button type="button" class="ask-btn" data-email="docs-back">Back</button></div>`;
    }
  }

  async function saveMailboxLimit(button, setting) {
    const row = button.closest("[data-cap-user]");
    if (!row || button.getAttribute("aria-disabled") === "true") return;
    const isCap = setting === "cap";
    const input = row.querySelector(`.email-${setting}-input`);
    if (!input.reportValidity()) return;

    const status = row.querySelector(`[data-${setting}-status]`);
    const summary = row.querySelector(`[data-${setting}-summary]`);
    const field = isCap ? "limit" : "seconds";
    const label = isCap ? "limit" : "pacing";
    button.setAttribute("aria-disabled", "true");
    input.readOnly = true;
    status.classList.remove("bad");
    status.textContent = "Saving?";
    try {
      const saved = await api(isCap ? "set_daily_cap" : "set_mailbox_interval",
        { userId: row.dataset.capUser, [field]: input.valueAsNumber });
      input.value = saved[field];
      if (!saved.override) input.min = saved[field];
      summary.textContent = saved.override ? `Using a custom ${label}` : `Using the normal ${label}`;
      status.textContent = isCap ? "Daily limit saved." : "Minimum sending gap saved.";
      void loadCatalog().catch(() => {});
    } catch (error) {
      status.classList.add("bad");
      status.textContent = error.message;
    } finally {
      input.readOnly = false;
      button.removeAttribute("aria-disabled");
    }
  }

  // ---- approved document management (EmailAdministrator only) --------------
  // Reps pick attachments from this catalog and cannot attach anything else, so
  // publishing and withdrawing documents is the compliance control that makes
  // the whole attachment story hold. It used to require a Cloud Shell session.
  /* Which document a publish is REPLACING, if any.
   *
   * putDocument() keys on the id, so publishing with an existing id keeps that
   * id, bumps the version, and leaves every template's requiredDocumentIds
   * pointing at the same row -- the replacement lands exactly where the old one
   * was. That has always worked; there was simply no button for it, only a note
   * telling administrators to retype the display name exactly.
   *
   * Retyping is the part that fails: a display name off by a character
   * publishes a SECOND document, the template still requires the first, and
   * nothing says so.
   */
  let replacing = null;      // { id, name } or null

  const MATERIAL_CHANNELS = [["generic", "Generic"], ["ubs", "UBS"], ["rj", "Raymond James"],
    ["mswm", "Morgan Stanley"], ["ml", "Merrill"]];
  const MATERIAL_AUDIENCES = [["client", "Client"], ["advisor_only", "Advisor Only"]];
  const MATERIAL_STRATEGIES = [["general", "General"], ["acv", "All-Cap"], ["lcv", "Large-Cap"], ["combined", "ACV/LCV combined"]];
  const MATERIAL_CATEGORIES = ["Presentation", "Fact Sheet", "Quarterly Commentary", "Update & Positioning", "Case for Value vs Growth",
    "Performance", "Cash Allocation", "Periodic Table", "Standard Deviation", "Tax Policy", "Other"];
  let materialQueue = [], materialSearch = "", routeSearch = "", materialPreview = null;

function suggestMaterial(file) {
    const raw = String(file.name || "").replace(/\.pdf$/i, "").replace(/^p\s+/i, "")
      .replace(/_+/g, " ").replace(/\s*-\s*/g, " - ").replace(/\s+/g, " ").trim();
    let channel = "generic";
    if (/\bUBS\b/i.test(raw)) channel = "ubs";
    else if (/\b(RJ|Raymond James)\b/i.test(raw)) channel = "rj";
    else if (/\b(MSWM|Morgan Stanley)\b/i.test(raw)) channel = "mswm";
    else if (/\b(ML|Merrill)\b/i.test(raw)) channel = "ml";
    const audience = /\bclient(?:\s+approved)?\b/i.test(raw) ? "client" : "advisor_only";
    let category = "Other";
    if (/\bcommentary\b/i.test(raw)) category = "Quarterly Commentary";
    else if (/\bfact\s*sheet\b/i.test(raw)) category = "Fact Sheet";
    else if (/standard deviation/i.test(raw)) category = "Standard Deviation";
    else if (/periodic table/i.test(raw)) category = "Periodic Table";
    else if (/cash allocation/i.test(raw)) category = "Cash Allocation";
    else if (/performance page/i.test(raw)) category = "Performance";
    else if (/update\s*&\s*positioning/i.test(raw)) category = "Update & Positioning";
    else if (/case for value vs growth/i.test(raw)) category = "Case for Value vs Growth";
    else if (/presentation/i.test(raw)) category = "Presentation";
    else if (/tax selling policy/i.test(raw)) category = "Tax Policy";
    const q = raw.match(/\bQ([1-4])\s*(\d{2})\b/i);
    const months = ["january", "february", "march", "april", "may", "june",
      "july", "august", "september", "october", "november", "december"];
    const month = raw.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})\b/i);
    let periodKind = q ? "quarter" : month ? "month" : "as_of";
    let periodKey = q ? "20" + q[2] + "-Q" + q[1]
      : month ? month[2] + "-" + String(months.indexOf(month[1].toLowerCase()) + 1).padStart(2, "0") : "";
    let asOfDate = "";
    const code = raw.match(/(?:^|\s)(\d{6})(?:\d{2})?(?:-|$)/);
    if (code) {
      const yy = +code[1].slice(0, 2), mm = +code[1].slice(2, 4), dd = +code[1].slice(4, 6);
      if (mm > 0 && mm < 13 && dd > 0 && dd < 32)
        asOfDate = (2000 + yy) + "-" + String(mm).padStart(2, "0") + "-" + String(dd).padStart(2, "0");
    }
    const displayName = raw.replace(/\s+-\s+\d{6,}(?:\s*-\s*\d+)*\s*$/i, "").trim();
    let familyName = displayName
      .replace(/\b(UBS|RJ|MSWM|ML|Raymond James|Morgan Stanley|Merrill)\b/ig, "")
      .replace(/\bQ[1-4]\s*\d{2}\b/ig, "")
      .replace(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+20\d{2}\b/ig, "")
      .replace(/\s+-\s*/g, " ").replace(/\s+/g, " ").trim();
    let strategy = "general";
    if (category === "Quarterly Commentary") {
      if (/\b(?:ACV|All[- ]Cap)\b/i.test(raw) && /\b(?:LCV|Large[- ]Cap)\b/i.test(raw)) strategy = "combined";
      else if (/\b(?:LCV|Large[- ]Cap)\b/i.test(raw)) strategy = "lcv";
      else if (/\b(?:ACV|All[- ]Cap|EICIX|Mutual Fund)\b/i.test(raw)) strategy = "acv";
      familyName = familyName.replace(/\b(Client(?: Approved)?|Advisor(?: Only| Approved)?|ACV|LCV|All[- ]Cap|Large[- ]Cap|Combined)\b/ig, "")
        .replace(/\s+/g, " ").trim();
    }
    if (category === "Quarterly Commentary") familyName = "EIC Quarterly Commentary";
    if (["Fact Sheet","Presentation"].includes(category) && !/\b(EICIX|fund|ETF|MCV)\b/i.test(raw)) {
      const acv=/\b(ACV|All[- ]Cap)\b/i.test(raw), lcv=/\b(LCV|Large[- ]Cap)\b/i.test(raw);
      if (acv!==lcv) familyName="EIC "+(acv?"ACV":"LCV")+" "+category;
    }

    if(category==="Update & Positioning" && !/\\b(LCV|Large[- ]Cap)\\b/i.test(raw))strategy="acv";
    const familyId = category === "Quarterly Commentary" ? "eic-commentary" : (familyName || displayName).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const logicalId = (displayName + "-" + channel + "-" + strategy + "-" + (periodKey || asOfDate || "current"))
      .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
    return { file, name: displayName, familyId, familyName, logicalId, category, channel, audience, strategy, periodKind, periodKey,
      asOfDate, status: "ready", error: "", duplicate: "" };
  }

  const channelLabel = (value) => (MATERIAL_CHANNELS.find(([key]) => key === String(value || "").toLowerCase())
    || [null, value || "Generic"])[1];
  const audienceLabel = (value) => (MATERIAL_AUDIENCES.find(([key]) => key === String(value || "advisor_only").toLowerCase())
    || [null, "Advisor Only"])[1];
  const strategyLabel = (value) => (MATERIAL_STRATEGIES.find(([key]) => key === String(value || "general").toLowerCase())
    || [null, "General"])[1];

  function closeMaterialPreview(redraw = true) {
    if (materialPreview && materialPreview.objectUrl) URL.revokeObjectURL(materialPreview.objectUrl);
    materialPreview = null;
    if (redraw) docsView();
  }

  function openMaterialPreview(title, url, objectUrl = "") {
    closeMaterialPreview(false);
    materialPreview = { title: title || "Material preview", url, objectUrl };
    docsView();
  }

  function materialPreviewHtml() {
    if (!materialPreview) return "";
    return `<div class="email-material-preview" role="presentation">
      <section class="email-material-preview-dialog" role="dialog" aria-modal="true" aria-labelledby="materialPreviewTitle">
        <header><div><p class="eyebrow">PDF preview</p><h2 id="materialPreviewTitle">${esc(materialPreview.title)}</h2></div>
          <button type="button" class="rclose" data-email="material-preview-close" aria-label="Close preview">&times;</button></header>
        <iframe src="${esc(materialPreview.url)}" title="${esc(materialPreview.title)}"></iframe>
      </section></div>`;
  }
function latestEndedQuarter(now = new Date()) {
    let year = now.getFullYear(), quarter = Math.floor(now.getMonth() / 3) + 1;
    quarter -= 1;
    if (!quarter) { quarter = 4; year -= 1; }
    return year * 4 + quarter;
  }
  function materialStatus(doc) {
    const explicit = String(doc.freshness || "").toLowerCase();
    if (["withdrawn", "expired", "superseded", "future", "stale"].includes(explicit)) return explicit;
    const q = String(doc.periodKey || "").match(/^(\d{4})-Q([1-4])$/i);
    if (q) {
      const value = Number(q[1]) * 4 + Number(q[2]), latest = latestEndedQuarter();
      return value === latest ? "current" : value < latest ? "stale" : "future";
    }
    return ["current", "stale", "future", "missing"].includes(explicit) ? explicit : "current";
  }
  function materialSendable(doc) {
    return doc && doc.approved !== false && ["current", "stale"].includes(materialStatus(doc));
  }

  function routeSource(rule) {
    if (Array.isArray(rule && rule.sources) && rule.sources.length) return rule.sources.join(", ");
    if (typeof (rule && rule.source) === "string" && rule.source) return rule.source;
    if (Array.isArray(rule && rule.provenance) && rule.provenance.length) return rule.provenance.join(", ");
    if (typeof (rule && rule.provenance) === "string" && rule.provenance) return rule.provenance;
    return rule && rule.seeded ? "Firm roster seed" : "Administrator";
  }

  function uploadLogicalId(row) {
    return (String(row.name || "") + "-" + String(row.channel || "generic") + "-" + String(row.strategy || "general") + "-"
      + String(row.periodKey || row.asOfDate || "current")).toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
  }
  function uploadTuple(row) {
    const periodIdentity = row.periodKey ? `${row.periodKind || ""}|${row.periodKey}`
      : `${row.periodKind || ""}|${row.asOfDate || ""}`;
    return [row.familyId, row.channel || "generic", row.strategy || "general", periodIdentity].join("|");
  }

  function reconcileMaterialQueue() {
    const existing = (catalog && catalog.documents) || [];
    const bySlot = new Map();
    for (const doc of existing) {
      const key = uploadTuple(doc), current = bySlot.get(key);
      if (!current || (doc.audience === "client" && current.audience !== "client")
          || (doc.audience === current.audience && Number(doc.version || 0) > Number(current.version || 0)))
        bySlot.set(key, doc);
    }
    const queuedSlots = new Map(), queuedNames = new Map();
    for (const row of materialQueue) {
      if (["invalid", "done", "uploading"].includes(row.status)) continue;
      row.status = "ready"; row.error = ""; row.duplicate = ""; row.replaces = null;
      row.logicalId = uploadLogicalId(row);
      const slot = uploadTuple(row), fileName = String(row.file && row.file.name || "").toLowerCase();
      const prior = queuedSlots.get(slot);
      if (prior) {
        if (row.audience === "client" && prior.audience !== "client") {
          prior.status = "duplicate";
          prior.duplicate = "A Client version is queued for this same slot and will be used instead.";
          queuedSlots.set(slot, row);
        } else {
          row.status = "duplicate";
          row.duplicate = prior.audience === "client"
            ? "A Client version is already queued for this slot."
            : "Another Advisor Only version is already queued for this slot.";
          continue;
        }
      } else queuedSlots.set(slot, row);
      const sameName = queuedNames.get(fileName);
      if (fileName && sameName && sameName !== row) {
        row.status = "duplicate"; row.duplicate = "This filename is already queued."; continue;
      }
      queuedNames.set(fileName, row);
      const published = bySlot.get(slot);
      if (published) {
        if (published.audience === "client" && row.audience !== "client") {
          row.status = "duplicate";
          row.duplicate = "A Client version is already active. It cannot be replaced by Advisor Only.";
        } else {
          row.logicalId = published.id;
          row.replaces = { id: published.id, name: published.name,
            audience: published.audience || "advisor_only" };
        }
      } else {
        const nameConflict = existing.find((doc) => String(doc.fileName || "").toLowerCase() === fileName);
        if (nameConflict) {
          row.status = "duplicate";
          row.duplicate = "That filename belongs to a different material slot. Review its family, firm, strategy, and period.";
        }
      }
    }
  }
  function queueRows() {
    const select = (items, selected) => items.map(([value, label]) =>
      `<option value="${value}"${value === selected ? " selected" : ""}>${esc(label)}</option>`).join("");
    return materialQueue.map((row, i) => '<div class="email-material-upload ' + esc(row.status) + '" data-upload-row="' + i + '">'
      + '<div class="email-material-file"><b>' + esc(row.file.name) + '</b><small>' + bytes(row.file.size)
      + (row.duplicate ? ' / ' + esc(row.duplicate) : '') + '</small><button type="button" class="email-small" data-email="material-preview-queue" data-index="' + i + '">Preview PDF</button></div>'
      + '<label>Display name<input data-upload-field="name" value="' + esc(row.name) + '"></label>'
      + '<label>Family name<input data-upload-field="familyName" value="' + esc(row.familyName) + '"></label>'
      + '<label>Family ID<input data-upload-field="familyId" value="' + esc(row.familyId) + '"></label>'
      + '<label>Category<select data-upload-field="category">' + MATERIAL_CATEGORIES.map((v) =>
        '<option' + (v === row.category ? ' selected' : '') + '>' + esc(v) + '</option>').join('') + '</select></label>'
      + '<label>Firm version<select data-upload-field="channel">' + select(MATERIAL_CHANNELS, row.channel) + '</select></label>'
      + '<label>Approved for<select data-upload-field="audience">' + select(MATERIAL_AUDIENCES, row.audience || 'advisor_only') + '</select></label>'
      + '<label>Commentary strategy<select data-upload-field="strategy">' + select(MATERIAL_STRATEGIES, row.strategy || 'general') + '</select></label>'
      + '<label>Period<select data-upload-field="periodKind"><option value="quarter"' + (row.periodKind === 'quarter' ? ' selected' : '') + '>Quarter</option>'
      + '<option value="month"' + (row.periodKind === 'month' ? ' selected' : '') + '>Month</option><option value="as_of"' + (row.periodKind === 'as_of' ? ' selected' : '') + '>As of</option>'
      + '<option value="evergreen"' + (row.periodKind === 'evergreen' ? ' selected' : '') + '>Evergreen</option></select></label>'
      + '<label>Period key<input data-upload-field="periodKey" value="' + esc(row.periodKey) + '" placeholder="2026-Q2"></label>'
      + '<label>As of<input type="date" data-upload-field="asOfDate" value="' + esc(row.asOfDate) + '"></label>'
      + '<button type="button" class="email-small grave" data-email="material-queue-remove" data-index="' + i + '">Remove</button>'
      + '<p class="email-material-result">' + (row.status === 'uploading' ? 'Publishing...' : row.status === 'done' ? 'Published'
        : row.error ? esc(row.error) : row.duplicate ? 'Resolve this item before publishing.'
          : row.replaces ? 'Ready — replaces ' + esc(row.replaces.name) + '.' : 'Ready') + '</p></div>').join('');
  }
function materialEditFields(d) {
    const option = (value, label, selected) => '<option value="' + value + '"' + (value === selected ? ' selected' : '') + '>' + label + '</option>';
    return '<div class="email-material-edit">'
      + '<label>Display name<input data-material-field="name" value="' + esc(d.name) + '"></label>'
      + '<label>Family name<input data-material-field="familyName" value="' + esc(d.familyName || d.name) + '"></label>'
      + '<label>Family ID<input data-material-field="familyId" value="' + esc(d.familyId || d.id) + '"></label>'
      + '<label>Category<select data-material-field="category">' + MATERIAL_CATEGORIES.map((v) =>
        '<option' + (v === (d.category || 'Other') ? ' selected' : '') + '>' + esc(v) + '</option>').join('') + '</select></label>'
      + '<label>Firm version<select data-material-field="channel">' + MATERIAL_CHANNELS.map(([v, label]) =>
        option(v, esc(label), d.channel || 'generic')).join('') + '</select></label>'
      + '<label>Approved for<select data-material-field="audience">' + MATERIAL_AUDIENCES.map(([v, label]) =>
        option(v, esc(label), d.audience || 'advisor_only')).join('') + '</select></label>'
      + '<label>Commentary strategy<select data-material-field="strategy">' + MATERIAL_STRATEGIES.map(([v, label]) =>
        option(v, esc(label), d.strategy || 'general')).join('') + '</select></label>'
      + '<label>Period type<select data-material-field="periodKind">' + [['quarter','Quarter'],['month','Month'],['as_of','As of'],['evergreen','Evergreen']].map((v) =>
        option(v[0], v[1], d.periodKind || 'as_of')).join('') + '</select></label>'
      + '<label>Period key<input data-material-field="periodKey" value="' + esc(d.periodKey || '') + '"></label>'
      + '<label>As of<input type="date" data-material-field="asOfDate" value="' + esc(d.asOfDate || '') + '"></label>'
      + '<label>Freshness<select data-material-field="freshness">' + [['current','Current'],['stale','Stale'],['future','Future'],['superseded','Superseded'],['expired','Expired'],['withdrawn','Withdrawn']].map((v) =>
        option(v[0], v[1], materialStatus(d))).join('') + '</select></label>'
      + '<button type="button" class="email-small primary" data-email="material-save" data-id="' + esc(d.id) + '">Save metadata</button></div>';
  }
  function libraryHtml(docs) {
    const q = materialSearch.toLowerCase();
    const shown = docs.filter((d) => !q || [d.name, d.familyName, d.familyId, d.category, d.channel, d.audience, d.strategy, d.periodKey, d.fileName].join(' ').toLowerCase().includes(q));
    const groups = new Map();
    shown.forEach((d) => {
      const key = d.familyId || d.id, group = groups.get(key) || { key, name: d.familyName || d.name, category: d.category || 'Uncategorized', docs: [] };
      group.docs.push(d); groups.set(key, group);
    });
    if (!groups.size) return '<p class="email-doc-none">No materials match this search.</p>';
    return [...groups.values()].sort((a, b) => a.category.localeCompare(b.category) || a.key.localeCompare(b.key)).map((g) => {
      const libraryStatus = (doc) => {
        const status = materialStatus(doc);
        if (status !== 'current' || doc.periodKind !== 'month' || !/^\d{4}-\d{2}$/.test(doc.periodKey || ''))
          return { status, label: status };
        const newer = g.docs.some((candidate) => candidate.id !== doc.id
          && candidate.periodKind === 'month' && /^\d{4}-\d{2}$/.test(candidate.periodKey || '')
          && candidate.periodKey > doc.periodKey && candidate.channel === doc.channel
          && (candidate.strategy || 'general') === (doc.strategy || 'general')
          && materialStatus(candidate) === 'current');
        return newer ? { status: 'older', label: 'older approved' } : { status, label: status };
      };
      const active = g.docs.filter(materialSendable);
      const periodOf = (d) => String(d.periodKey || (d.periodKind === 'evergreen' ? 'evergreen' : d.asOfDate || 'unspecified'));
      const targetPeriod = active.map(periodOf).sort((a, b) => b.localeCompare(a))[0] || '';
      const targetDocs = active.filter((d) => periodOf(d) === targetPeriod);
      const channels = new Set(targetDocs.map((d) => d.channel || 'generic'));
      const missing = MATERIAL_CHANNELS.filter(([key]) => !channels.has(key)).map(([, label]) => label);
      const health = !targetPeriod ? 'No approved sendable period'
        : missing.length ? missing.length + ' versions older or missing for ' + targetPeriod : 'All ' + targetPeriod + ' versions available';
      return '<section class="email-material-family"><header><div><span class="email-material-category">' + esc(g.category)
        + '</span><h3>' + esc(g.name || g.key) + '</h3></div><span class="email-material-health '
        + (missing.length || !targetPeriod ? 'incomplete' : 'complete') + '">' + esc(health) + '</span></header>'
        + '<div class="email-channel-badges">' + MATERIAL_CHANNELS.map(([key, label]) =>
          '<span class="' + (channels.has(key) ? 'on' : 'off') + '">' + esc(label) + '</span>').join('') + '</div>'
        + g.docs.sort((a, b) => String(b.periodKey || b.asOfDate || '').localeCompare(String(a.periodKey || a.asOfDate || ''))).map((d) =>
          '<details class="email-material-version"><summary><span class="email-material-version-label"><b>' + esc(channelLabel(d.channel)) + '</b> / '
          + esc(audienceLabel(d.audience)) + ' / ' + esc(strategyLabel(d.strategy)) + ' / '
          + esc(d.periodKey || d.asOfDate || 'Evergreen') + '</span><span class="email-material-version-actions"><span class="email-fresh ' + esc(libraryStatus(d).status) + '">'
          + esc(libraryStatus(d).label) + '</span><button type="button" class="grave email-small" data-email="doc-delete" data-id="' + esc(d.id) + '" data-name="' + esc(d.name) + '" aria-label="Withdraw ' + esc(d.name) + ' from approved catalog">Withdraw</button></span></summary><p>' + esc(d.fileName || d.name + '.pdf') + ' / ' + bytes(d.size)
          + ' / v' + d.version + '</p>' + materialEditFields(d)
          + '<p><button type="button" class="email-small" data-email="material-preview-doc" data-id="' + esc(d.id) + '" data-name="' + esc(d.name) + '">Preview PDF</button> '
          + '<button type="button" class="email-small" data-email="doc-replace" data-id="' + esc(d.id) + '" data-name="' + esc(d.name) + '">Replace PDF</button></p></details>').join('')
        + '</section>';
    }).join('');
  }

function routesHtml() {
    const routeSet = catalog.materialRoutes || {}, rules = routeSet.rules || [];
    const active = rules.filter((r) => !r.disabled);
    const removed = rules.filter((r) => r.disabled);
    const q = routeSearch.toLowerCase(), shown = active.filter((r) => !q || (r.domain + ' ' + r.channel + ' ' + routeSource(r)).toLowerCase().includes(q));
    const limits=routeSet.strategyLimits||{};
    const controls=MATERIAL_CHANNELS.map(([key,name])=>`<label><span>${esc(name)}</span>${key==="ml"?"<strong>ACV only</strong>":`<select data-limit="${key}">${[["both","ACV and LCV"],["acv","ACV only"],["lcv","LCV only"]].map(([v,s])=>`<option value="${v}" ${limits[key]===v?"selected":""}>${s}</option>`).join("")}</select>`}</label>`).join("");
    return `<section class="email-route-card strategy-policy"><h3>Strategy approvals</h3>
      <p>For new messages only. Approved editions and disclosures are still required. A single strategy excludes combined ACV and LCV documents.</p>
      <div>${controls}<label><span>Edward Jones · Generic</span><strong>ACV only</strong></label></div>
      <details><summary>How automatic selection works</summary><p>Automatic includes each strategy found in individual holdings, ACT! Product Interest or products logged in meetings, connected calls and email exchanges over the past 12 months. If none identify ACV or LCV, it uses team holdings, then both if there are no team holdings. Recipient choices override batch and template defaults within platform limits.</p></details>
      <p>Use Save routing rules below to apply changes.</p></section>` + '<section class="email-route-card"><header><div><h3>Recipient routing</h3><p>Domains recommend the approved client-group version. Canonical contact identity is still checked by the server.</p></div>'
      + '<label class="email-search">Search routes<input id="routeSearch" value="' + esc(routeSearch) + '" placeholder="ubs.com"></label></header>'
      + '<div id="routeRows">' + shown.map((r) => '<div class="email-route-row" data-route-key="' + esc(r.domain) + '"><input data-route-field="domain" value="' + esc(r.domain) + '" aria-label="Domain">'
        + '<select data-route-field="channel">' + MATERIAL_CHANNELS.filter(([key]) => key !== 'generic').map(([key, label]) =>
          '<option value="' + key + '"' + (key === r.channel ? ' selected' : '') + '>' + esc(label) + '</option>').join('') + '</select>'
        + '<small>' + esc(routeSource(r)) + '</small><button type="button" class="email-small grave" data-email="route-remove" data-domain="' + esc(r.domain) + '">Remove</button></div>').join('')
      + '</div><button type="button" class="email-small" data-email="route-add">Add domain</button> '
      + '<button type="button" class="ask-btn primary" data-email="routes-save">Save routing rules</button>'
      + (removed.length ? '<details class="email-route-removed"><summary>Removed routes (' + removed.length + ')</summary>'
        + removed.map((r) => '<p><span>' + esc(r.domain) + ' / ' + esc(channelLabel(r.channel)) + '</span> <button type="button" class="email-small" data-email="route-restore" data-domain="' + esc(r.domain) + '">Restore</button></p>').join('') + '</details>' : '')
      + '</section>';
  }

  function docsView(message = "", bad = false) {
    const docs = (catalog && catalog.documents) || [];
    document.getElementById("emailTitle").textContent = "Materials Library";
    document.getElementById("emailBody").innerHTML = '<div class="email-docs-admin email-materials">'
      + '<div class="email-material-intro"><div><h2>Approved sales materials</h2><p>Upload PDFs together, preview each report, and mark it Client or Advisor Only. Client versions replace Advisor Only versions in the same slot.</p></div>'
      + '<label class="email-upload-button">Choose PDFs<input id="docFiles" type="file" accept="application/pdf,.pdf" multiple></label></div>'
      + (replacing ? '<fieldset class="email-doc-add"><legend>Replace ' + esc(replacing.name) + '</legend>'
        + '<p class="email-fine">The new PDF keeps this material ID and advances its version. Existing unapproved batches carrying the old version become invalid.</p>'
        + '<label class="email-label">Display name<input id="docName" maxlength="120" value="' + esc(replacing.name) + '"></label>'
        + '<label class="email-label">Replacement PDF<input id="docFile" type="file" accept="application/pdf,.pdf"></label>'
        + '<button type="button" class="email-small" data-email="doc-file-preview">Preview selected PDF</button> '
        + '<button type="button" class="ask-btn primary" data-email="doc-upload">Publish replacement</button> '
        + '<button type="button" class="email-small" data-email="doc-replace-cancel">Cancel</button></fieldset>' : '')
      + (message ? '<p class="' + (bad ? 'email-error' : 'email-ok') + '">' + esc(message) + '</p>' : '')
      + (materialQueue.length ? '<section class="email-upload-queue"><header><h3>Ready to publish</h3><button type="button" class="ask-btn primary" data-email="materials-upload">Publish ready PDFs</button></header>'
        + '<div id="materialQueue">' + queueRows() + '</div></section>' : '')
      + '<div class="email-material-tools"><label class="email-search">Search materials<input id="materialSearch" value="' + esc(materialSearch) + '" placeholder="ACV, UBS, Q2 2026..."></label>'
      + '<span>' + docs.length + ' approved version' + (docs.length === 1 ? '' : 's') + '</span></div>'
      + '<div class="email-material-library">' + libraryHtml(docs) + '</div>'
      + routesHtml()
      + '<div class="email-done-actions"><button type="button" class="ask-btn" data-email="docs-back">Back</button></div>'
      + materialPreviewHtml() + '</div>';
  }

  // ---- template authoring (EmailAdministrator only) ------------------------
  // The Word library carries a header block -- Title, Original Author,
  // Document #, Attachments required, Approval Date -- and that is a compliance
  // record, not decoration. Moving templates in here keeps it rather than
  // reducing every template to a subject and a body.
  let editing = null;    // the template being edited, or null
  let lintTimer = null;
  // A snapshot of the template as last SAVED, so the button can say whether
  // there is anything to save. Clicking a button and getting no visible
  // response is indistinguishable from a broken button -- which is exactly how
  // this one read while it was silently failing on the IMAGE_TOKEN bug.
  let savedSnapshot = null;
  let templateBusy = false, templateBaseline = "";
  function draftKey(t) {
    const owner = catalog?.adminDraftOwner || catalog?.connection?.mailbox;
    return owner && catalog?.isAdmin ? "map.template." + owner + "." + (t.id || "new") : "";
  }
  function forgetDraft(t) {
    try { if (draftKey(t)) sessionStorage.removeItem(draftKey(t)); } catch {}
  }
  function keepDraft(t) {
    try {
      const key = draftKey(t);
      if (!key) return false;
      // A tab-local recovery copy is never published. No blob bytes or file paths.
      const {images, imageEdits, ...draft} = t;
      const sizes = (images || []).map(({id,sha256,displayWidth,alignment}) =>
        ({id,sha256,displayWidth,alignment}));
      sessionStorage.setItem(key, JSON.stringify({draft,sizes,replace:images?.some(i=>i.replacement)}));
      return true;
    } catch { return false; }
  }
  function startTemplate(t) {
    editing = structuredClone(t);
    let copy;
    try { if (draftKey(t)) copy = JSON.parse(sessionStorage.getItem(draftKey(t))); } catch {}
    templateEditView();
    if (!copy?.draft) return;
    const stale = Number(copy.draft.version || 0) !== Number(t.version || 0);
    const message = stale ? "A newer version exists. Recover your edits as a new, unpublished copy? Choose Cancel to keep the current version." :
      "Restore unsaved edits from this tab? Choose Cancel to open the saved version.";
    if (!confirm(message)) {
      if (confirm("Discard the recovery copy?")) forgetDraft(t);
      return;
    }
    const restored = copy.draft;
    if (stale) {
      editing = {...restored, id:"",version:undefined, published:false, images:[],name:restored.name+" (copy)"};
      templateBaseline = "";
      savedSnapshot = null;
    } else {
      editing = {...editing, ...restored, images:(editing.images||[]).map(image=>{
        const size=copy.sizes?.find(i=>i.id===image.id && i.sha256===image.sha256);
        return size ? {...image,...size} : image;
      })};
    }
    templateEditView(stale ? "Recovered as a new copy. Check the text and reattach any charts." :
      "Recovered unsaved edits." + (copy.replace ? " Reselect the replacement image." : ""),false,true);
  }
  function reportTemplate(message, bad=false) {
    const el=document.getElementById("tplStatus");
    if (el) { el.textContent=message; el.classList.toggle("bad",bad); }
  }
  function busyTemplate(on) {
    templateBusy=on;
    const workspace=document.querySelector(".chart-workspace");
    if (workspace || document.querySelector(".template-library")) {
      const panel=workspace || document.querySelector(".template-library");
      panel.inert=on;
      panel.setAttribute("aria-busy", String(on));
    }
  }
  function leaveTemplate() {
    if (templateBusy) return false;
    if (!editing || !document.getElementById("tplSave")) return true;
    if (templateFingerprint(collectTemplate()) !== templateBaseline) {
      const retained=keepDraft(collectTemplate());
      if (!confirm(retained ? "Leave without saving? You can restore your edits in this tab. Unsaved image files must be reselected." :
          "Leave and discard your unsaved template edits?")) return false;
    }
    clearTimeout(lintTimer);
    editing=null;
    return true;
  }
  // Group the approved strategy editions without changing library or pinned template IDs.
  function seriesPicker(keep=[]) {
    const docs=catalog?.documents||[];
    if(!catalog?.materialSeries)return docs;
    const ids=new Set(keep);
    return [...catalog.materialSeries,...docs.filter(d=>ids.has(d.familyId)&&/^eic-(acv|lcv)-(fact-sheet|presentation)$/.test(d.familyId))];
  }
  function templateRequirements(template, docs) {
    const t = template || {}, byId = new Map((docs || []).map((d) => [String(d.id), d]));
    const familyIds = [...(t.requiredMaterialFamilyIds || [])], documentIds = [], missingDocumentIds = [];
    const requiredDocumentIds = (t.requiredDocumentIds || []).length
      ? t.requiredDocumentIds : (t.defaultAttachmentIds || []);
    for (const id of requiredDocumentIds) {
      const doc = byId.get(String(id));
      if (doc && doc.familyId) familyIds.push(doc.familyId);
      else if (doc) documentIds.push(String(id));
      else missingDocumentIds.push(String(id));
    }
    return { familyIds: [...new Set(familyIds)], documentIds: [...new Set(documentIds)],
      missingDocumentIds: [...new Set(missingDocumentIds)] };
  }

  const templateFingerprint = (t) => JSON.stringify([(t.images||[]).map(i=>[i.id,i.displayWidth,i.alignment,!!i.replacement]),t.name, t.documentNumber, t.author,
    t.approvalDate, t.subject, t.bodyText, cleanRichHtml(t.bodyRichHtml || ""), t.repNotes, t.ubsMode||'auto',
    messageFields(t).map(f=>[f.key,f.label,f.type,f.required,f.help||"",f.choices||"",f.format||"long"]),
    [...(t.requiredMaterialFamilyIds || [])].sort(), [...(t.requiredDocumentIds || [])].sort()]);
  const templateDirty = () => !savedSnapshot
    || templateFingerprint(collectTemplate()) !== savedSnapshot;

  function paintSaveState() {
    const btn = document.getElementById("tplSave");
    if (!btn) return;
    const draft = collectTemplate();
    const changed = templateFingerprint(draft) !== templateBaseline;
    const dirtyNow = !savedSnapshot || changed;
    if (changed) reportTemplate(keepDraft(draft) ? "Unsaved · Recovery copy in this tab" : "Unsaved · Save before leaving",true);
    else if (btn.dataset.changed === "true") {
      forgetDraft(draft);
      reportTemplate(savedSnapshot ? "No unsaved changes" : "");
    }
    btn.dataset.changed=String(changed);
    btn.textContent = dirtyNow ? "Save template" : "Saved";
    btn.disabled = !dirtyNow;
    btn.className = `ask-btn ${dirtyNow ? "primary" : "email-saved-btn"}`;
  }

  const SAMPLE = { name: "Dana Whitfield", firstName: "Dana", lastName: "Whitfield",
    companyName: "Whitfield Wealth Partners" };
  const SAMPLE_THIN = { name: "", firstName: "", lastName: "", companyName: "Northgate Advisors" };

  /* The signed-in sender, from the same Microsoft 365 profile the signature is
   * built from -- so {{sender_name}} in the preview reads exactly as the name
   * in the signature block below it. */
  function senderFields() {
    const p = (catalog && catalog.connection && catalog.connection.profile) || {};
    return { sender_name: String(p.displayName || ""),
             sender_title: String(p.jobTitle || "") };
  }

  /* A MISSING VALUE LEAVES THE TOKEN, exactly as the server does.
   *
   * This used to substitute a friendly placeholder -- "your job title" for an
   * empty jobTitle, "" for an absent first name -- and both were wrong in the
   * same way: the preview read as a finished sentence while the SEND left
   * "{{sender_title}}" in the text, tripped unresolved_merge_fields, and
   * refused the batch with a 400. An administrator saw "I am EIC's your job
   * title covering your area", thought it fine, and had no way to connect it to
   * the refusal that followed.
   *
   * renderTemplate() on the server does this: an unrecognised or empty field is
   * returned UNTOUCHED and recorded as missing. The preview now matches, and
   * unresolvedFields() below turns the same list into something an
   * administrator can act on.
   */
  function mergePreview(text, r, asHtml = false) {
    const values = Object.assign({
      first_name: r.firstName, last_name: r.lastName, company_name: r.companyName,
    }, senderFields());
    return String(text || "").replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
      (whole, field) => {
        const key = String(field).toLowerCase();
        if (!(key in values)) return whole;      // image tokens, typos: untouched
        return values[key] ? (asHtml ? esc(values[key]) : values[key]) : whole;
      });
  }

  /* Which merge fields this text cannot fill for THIS sender.
   *
   * Only the sender ones: a blank first name is a property of one recipient and
   * the composer already reports those per message, while a blank job title is
   * a property of the account and blocks every message in every batch until
   * somebody fixes the Microsoft 365 profile. That is worth saying once, loudly,
   * where the template is written.
   */
  function unresolvedSenderFields(text) {
    const s = senderFields();
    return Object.keys(s).filter(key =>
      !s[key] && new RegExp(`\{\{\s*${key}\s*\}\}`, "i").test(String(text || "")));
  }


  /* The editor preview has to agree with what actually sends.
   *
   * The server turns bullet lines into real <ul>/<li>. If this pane kept
   * rendering them as plain text, an administrator would format a list, see it
   * unformatted, and "fix" it into something worse. Same shapes the server
   * recognises: Word's bullet-plus-tab, dashes, stars, and numbers.
   */
  const P_BULLET = /^\s*(?:[\u2022\u00b7\u25e6*-]|o)[\s\t]+(.*)$/;
  const P_NUMBER = /^\s*\d{1,2}[.)][\s\t]+(.*)$/;

  function previewBlock(text) {
    const out = [];
    let list = null, para = [];
    const flushList = () => {
      if (!list) return;
      out.push(`<${list.tag}>${list.items.map((t) => `<li>${t}</li>`).join("")}</${list.tag}>`);
      list = null;
    };
    const flushPara = () => {
      if (para.length) out.push(`<p>${para.join("<br>")}</p>`);
      para = [];
    };
    for (const line of String(text).split(/\n/)) {
      const b = line.match(P_BULLET);
      const n = b ? null : line.match(P_NUMBER);
      if (b || n) {
        flushPara();
        const tag = b ? "ul" : "ol";
        if (list && list.tag !== tag) flushList();
        if (!list) list = { tag, items: [] };
        list.items.push((b ? b[1] : n[1]).trim());
        continue;
      }
      flushList();
      if (line.trim()) para.push(line);
    }
    flushList();
    flushPara();
    return out.join("");
  }

  // Keep the existing text inputs as the plain-text companion and event
  // surface. All formatting belongs to the selected range in the visible editor.
  function cleanRichHtml(html) {
    const template = document.createElement("template");
    template.innerHTML = String(html || "");
    const allowed = new Set(["P", "DIV", "BR", "B", "STRONG", "I", "EM", "U", "SPAN", "A", "UL", "OL", "LI"]);
    const clean = node => {
      if (node.nodeType === 3) return document.createTextNode(node.textContent);
      if (node.nodeType !== 1) return document.createTextNode("");
      if (["SCRIPT", "STYLE", "IFRAME", "OBJECT", "IMG", "SVG", "MATH"].includes(node.tagName)) return document.createTextNode("");
      const tag = node.tagName === "FONT" ? "SPAN" : node.tagName;
      const next = document.createElement(allowed.has(tag) ? tag.toLowerCase() : "span");
      const color = node.tagName === "FONT" ? node.getAttribute("color") : node.style.color;
      if (/^(#[a-f0-9]{3}(?:[a-f0-9]{3})?|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\))$/i.test(color || "")) next.style.color = color;
      for (const [property, pattern] of [["fontWeight", /^(normal|bold|[1-9]00)$/],
        ["fontStyle", /^(normal|italic)$/], ["textDecoration", /^(none|underline)$/]]) {
        const value = property === "textDecoration" ? node.style.textDecorationLine || node.style.textDecoration : node.style[property];
        if (pattern.test(value || "")) next.style[property] = value;
      }
      const href = node.getAttribute("href") || "";
      const scheme = href.split(":", 1)[0].toLowerCase();
      if (tag === "A" && ["http", "https", "mailto"].includes(scheme)) next.setAttribute("href", href);
      for (const child of node.childNodes) next.appendChild(clean(child));
      return next;
    };
    const output = document.createElement("div");
    for (const child of template.content.childNodes) output.appendChild(clean(child));
    return output.innerHTML;
  }
  function richValue(id) {
    const box = document.getElementById(id);
    return box && box._richHtml || "";
  }
  function wireRichEditor(id, html) {
    const box = document.getElementById(id);
    if (!box || box.dataset.richReady) return;
    box.dataset.richReady = "1";
    const wrapper = document.createElement("div");
    wrapper.className = "email-rich-wrap";
    box.insertAdjacentElement("beforebegin", wrapper);
    wrapper.appendChild(box);
    box.hidden = true;
    const toolbar = document.createElement("div");
    toolbar.className = "email-rich-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", "Text formatting");
    toolbar.innerHTML = `<button type="button" data-format="bold" aria-label="Bold" title="Bold (Ctrl+B)"><b>B</b></button>
      <button type="button" data-format="italic" aria-label="Italic" title="Italic (Ctrl+I)"><i>I</i></button>
      <button type="button" data-format="underline" aria-label="Underline" title="Underline (Ctrl+U)"><u>U</u></button>
      ${Object.entries({Black:"#000000",Green:"#157347",Blue:"#1559b3","Dark red":"#981b2e"}).map(([label,color])=>
        `<button type="button" class="mail-color" style="--swatch:${color}" data-format="foreColor" data-color="${color}" aria-label="${label}" title="${label}"></button>`).join("")}
      <button type="button" data-format="removeFormat" aria-label="Clear formatting" title="Clear formatting on selected text">Clear formatting</button>`;
    const editor = document.createElement("div");
    editor.className = "email-rich-editor";
    editor.id = id + "Editor";
    editor.contentEditable = box.disabled ? "false" : "true";
    editor.setAttribute("role", "textbox");
    editor.setAttribute("aria-multiline", "true");
    editor.setAttribute("aria-readonly", box.disabled ? "true" : "false");
    editor.setAttribute("aria-label", id === "tplBody" ? "Template body" : id === "emailCommonBody" ? "Body template" : "Final body");
    editor.innerHTML = cleanRichHtml(html || esc(box.value).split(/\n{2,}/).map(previewBlock).join(""));
    box._richHtml = html ? editor.innerHTML : "";
    if (!box.disabled) wrapper.appendChild(toolbar);
    wrapper.appendChild(editor);
    let range = null;
    const remember = () => {
      const selection = window.getSelection();
      if (selection.rangeCount && editor.contains(selection.anchorNode) && editor.contains(selection.focusNode)) range = selection.getRangeAt(0).cloneRange();
    };
    const restore = () => {
      editor.focus();
      const selection = window.getSelection();
      if (range && editor.contains(range.commonAncestorContainer)) { selection.removeAllRanges(); selection.addRange(range); }
    };
    const rawHtml=()=>{
      if(!editor.querySelector("[data-token]")) return editor.innerHTML;
      const clone=editor.cloneNode(true);
      clone.querySelectorAll("[data-token]").forEach(n=>n.replaceWith(n.dataset.token));
      return clone.innerHTML;
    };
    const text = () => {
      const copy = document.createElement("div"); copy.innerHTML = rawHtml();
      copy.querySelectorAll("br").forEach(node => node.replaceWith(document.createTextNode("\n")));
      copy.querySelectorAll("li").forEach(node => { node.prepend(document.createTextNode("- ")); node.append(document.createTextNode("\n")); });
      copy.querySelectorAll("p,div,ul,ol").forEach(node => node.append(document.createTextNode("\n\n")));
      return (copy.textContent || "").replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    };
    const sync = () => {
      box.value = text(); box._richHtml = cleanRichHtml(rawHtml());
      box.dispatchEvent(new Event("input", { bubbles: true }));
      remember();
    };
    const command = (name, value) => {
      // Treat a merge field as one unit even when only part was highlighted.
      if (range && !["insertHTML", "insertText"].includes(name)) {
        // An inline chart has zero text length. Mapping both selection ends
        // through textContent moved a paragraph start to BEFORE that chart.
        // Preserve the DOM endpoints unless a raw merge token is split.
        for (const edge of ["start","end"]) {
          const n=range[edge+"Container"], offset=range[edge+"Offset"];
          if(n.nodeType!==Node.TEXT_NODE)continue;
          for(const match of n.data.matchAll(/\{\{[^}]*\}\}/g)){
            const last=match.index+match[0].length;
            if(offset>match.index && offset<last){
              if(edge==="start")range.setStart(n,match.index);
              else range.setEnd(n,last);
            }
          }
        }
        if(!range.collapsed){
          for(const chart of editor.querySelectorAll(".mail-chart[data-token]")){
            if(!range.intersectsNode(chart))continue;
            const left=range.cloneRange(),right=range.cloneRange();
            left.setEndBefore(chart); right.setStartAfter(chart);
            if(!left.toString().trim() && right.toString().trim())range.setStartAfter(chart);
            else if(!right.toString().trim() && left.toString().trim())range.setEndBefore(chart);
          }
        }
      }
      restore();
      document.execCommand("styleWithCSS", false, true);
      document.execCommand(name, false, value);
      sync();
    };
    for (const name of ["mouseup", "keyup", "touchend"]) editor.addEventListener(name, remember);
    editor.insertGreeting=()=>command("insertHTML",'<span contenteditable="false" data-token="{{first_name}}">{First name}</span>');
    editor.addEventListener("input", sync);
    toolbar.addEventListener("pointerdown", event => {
      remember();
      if (event.target.closest("button")) event.preventDefault();
    });
    toolbar.addEventListener("click", event => {
      const button = event.target.closest("[data-format]");
      if (!button) return;
      event.preventDefault(); command(button.dataset.format,button.dataset.color);
    });

    editor.addEventListener("paste", event => {
      event.preventDefault(); remember();
      const data = event.clipboardData;
      const pasted = data.getData("text/html");
      command("insertHTML", pasted ? cleanRichHtml(pasted) : esc(data.getData("text/plain")).replace(/\n/g, "<br>"));
    });
    editor.addEventListener("drop", event => event.preventDefault());
    wrapper.addEventListener("focusout", () => {
      setTimeout(() => { if (box.isConnected && !wrapper.contains(document.activeElement)) box.dispatchEvent(new Event("blur")); }, 0);
    });
    box._insertRichText = value => { restore(); command("insertText", value); };
  }

  // Keep the token as the serialized value. The preview is never submitted as user HTML.
  function chartUrl(tid,img,batchId,messageId) {
    const params=new URLSearchParams({op:"template_image",templateId:tid,imageId:img.id,sha:img.sha256||""});
    if(batchId && messageId){params.set("batchId",batchId);params.set("messageId",messageId);}
    return "/api/email?"+params;
  }
  function chartMarkup(tid,img,admin=false,batchId,messageId) {
    const src=img.localSrc || chartUrl(tid,img,batchId,messageId);
    const margin=img.alignment==="center"?"auto auto":img.alignment==="right"?"auto 0":"0 auto";
    const w=Number(img.displayWidth);
    return `<span class="mail-chart" data-chart="${esc(img.id)}" style="width:${w>0?w+'px':'fit-content'};margin-inline:${margin}"
      ${admin?'role="button" tabindex="0" aria-label="Format '+esc(img.name)+'"':""}>
      <img src="${esc(src)}" alt="${esc(img.name)}" draggable="false">${admin?'<i data-edge="-1"></i><i data-edge="1"></i>':""}</span>`;
  }
  function illustrate(editor,templateId,images,batchId,messageId){
    if(!editor || !images?.length)return;
    const walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT), nodes=[];
    while(walker.nextNode()) nodes.push(walker.currentNode);
    for(const n of nodes){
      const parts=n.data.split(/(\{\{\s*image:[a-z0-9-]+\s*\}\})/gi);
      if(parts.length===1) continue;
      n.replaceWith(...parts.map((token,index)=>{
        if(!(index%2))return token;
        const img=images.find(i=>i.kind!=="signature-photo" && i.id===token.split(":")[1].slice(0,-2).trim().toLowerCase());
        if(!img)return token;
        const el=document.createElement("span");
        el.innerHTML=chartMarkup(templateId,img,false,batchId,messageId);
        const chart=el.firstElementChild;
        chart.dataset.token=token;chart.contentEditable="false";
        return chart;
      }));
    }
  }
  function previewTemplate(t){
    const preview=document.getElementById("tplPrev1");
    if(!preview)return;
    const sample=document.getElementById("tplSample").value==="thin"?SAMPLE_THIN:SAMPLE;
    preview.innerHTML=previewHtml(t,sample)+
      '<div class="chart-signature">'+(catalog.signatureHtml||"Example Sender<br>EIC")+'</div>';
  }
  function chartTools(t){
    const panel=document.querySelector(".chart-studio"),tools=panel.querySelector(".chart-tools");
    const preview=panel.querySelector("#tplPrev1");
    const width=tools.querySelector("input[type=number]");
    let current, original, dragging;
    const selected=()=>[...preview.querySelectorAll(".mail-chart")].filter(n=>n.dataset.chart===current?.id);
    const info=tools.querySelector("output");
    function update(){
      if(!current)return;
      const w=current.displayWidth||Math.min(original?.naturalWidth||600,600);
      width.value=w;
      const ratio=original?.naturalHeight/original?.naturalWidth;
      const shown=Math.min(w,Math.max(0,preview.clientWidth-24));
      info.textContent=original?.naturalWidth ?
        `Original ${original.naturalWidth} \u00d7 ${original.naturalHeight} px (${bytes(current.size)}) \u00b7 Email up to ${w} \u00d7 ${Math.round(w*ratio)} px \u00b7 Preview ${shown} px`+
        (w>original.naturalWidth?" \u00b7 Enlarging may blur this image.":"")+
        (original.naturalWidth<2*w?` For sharper charts, upload an image ${2*w} px wide.`:""):"Checking resolution\u2026";
      info.classList.toggle("warning",w>original?.naturalWidth);
      tools.querySelectorAll("[data-width],[data-align]").forEach(b=>b.setAttribute("aria-pressed",b.dataset.width?
        Number(b.dataset.width)===w:b.dataset.align===(current.alignment||"left")));
      for(const chart of selected()){
        chart.classList.add("selected");
        chart.style.width=current.displayWidth?w+"px":"fit-content";
        chart.style.marginInline=current.alignment==="right"?"auto 0":current.alignment==="center"?"auto":"0 auto";
      }
    }
    function select(id){
      current=t.images.find(i=>i.id===id);
      if(!current)return;
      preview.querySelectorAll(".selected").forEach(n=>n.classList.remove("selected"));
      tools.hidden=false;
      tools.querySelector("strong").textContent=current.name;
      original=new Image();
      original.onload=update;
      original.onerror=()=>{info.textContent="Image unavailable. Replace it or reload the template.";};
      original.src=current.localSrc||chartUrl(t.id,current);
      update();
    }
    function resize(value){
      current.displayWidth=Math.max(32,Math.min(720,Math.round(value)));
      update();paintSaveState();
    }
    panel.onchange=e=>{
      if(e.target.id==="tplSample"){previewTemplate(collectTemplate());update();}
    };
    width.onchange=()=>resize(width.valueAsNumber||current.displayWidth||600);
    width.oninput=()=>{if(width.valueAsNumber>=32 && width.valueAsNumber<=720)resize(width.valueAsNumber);};
    panel.onclick=e=>{
      const b=e.target.closest("button"),chart=e.target.closest("[data-chart]");
      if(chart){select(chart.dataset.chart);chart.scrollIntoView({block:"nearest"});return;}
      if(!b)return;
      if(b.dataset.screen){
        panel.dataset.screen=b.dataset.screen;
        panel.querySelectorAll("[data-screen]").forEach(x=>x.setAttribute("aria-pressed",x===b));update();return;
      }
      if(b.dataset.width)resize(+b.dataset.width);
      if(b.dataset.align){current.alignment=b.dataset.align;resize(+width.value);}
      if(b.dataset.tool==="reset"){current.alignment="left";resize(Math.min(600,original.naturalWidth||600));}
      if(b.dataset.tool==="replace")tools.querySelector("[type=file]").click();
      if(b.dataset.tool==="close"){tools.hidden=true;selected().forEach(n=>n.classList.remove("selected"));current=null;}
      if(b.dataset.tool==="remove"){
        const pattern=new RegExp("\\{\\{\\s*image:"+current.id+"\\s*\\}\\}","gi");
        const edit=document.getElementById("tplBodyEditor");
        edit.innerHTML=edit.innerHTML.replace(pattern,"");
        edit.dispatchEvent(new Event("input",{bubbles:true}));
        tools.hidden=true;current=null;
      }
    };
    preview.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();e.target.click();}};
    preview.onpointerdown=e=>{
      if(!e.target.dataset.edge)return;
      e.preventDefault();
      const el=e.target.closest(".mail-chart");
      dragging={x:e.clientX,w:el.offsetWidth,factor:Number(e.target.dataset.edge)*(current.alignment==="center"?2:1)};
      preview.setPointerCapture(e.pointerId);
    };
    preview.onpointermove=e=>{if(dragging)resize(dragging.w+dragging.factor*(e.clientX-dragging.x));};
    preview.onlostpointercapture=()=>{dragging=null;};
    tools.querySelector("[type=file]").onchange=async e=>{
      const file=e.target.files[0],image=current;
      if(!file)return;
      e.target.value="";
      busyTemplate(true);
      try{
        const data=await readAsBase64(file);
        const check=new Image();
        check.src="data:"+file.type+";base64,"+data;
        await check.decode();
        if(!/^image\/(png|jpeg|gif)$/.test(file.type))throw Error();
        image.localSrc=check.src;image.replacement=data;image.size=file.size;
        image.displayWidth ||= Math.min(600,check.naturalWidth);
        previewTemplate(collectTemplate());select(image.id);paintSaveState();
      }catch{info.textContent="Choose a valid PNG, JPEG or GIF.";}
      finally { busyTemplate(false); }
    };
    document.querySelectorAll("[data-format-chart]").forEach(btn=>btn.onclick=()=>{
      select(btn.dataset.formatChart);
      const chart=selected()[0];
      if(chart)chart.scrollIntoView({block:"nearest"});
      else info.textContent="Insert the image in the message to preview it.";
    });
    preview.addEventListener("error",e=>{
      if(e.target.closest(".mail-chart"))e.target.alt="Image unavailable · "+e.target.alt;
    },true);
    panel.syncSelection=update;
  }

  function previewHtml(tpl, r) {
    const images = tpl.images || [];
    const body = mergePreview(tpl.bodyText, r);
    const html = (tpl.bodyRichHtml ? cleanRichHtml(mergePreview(tpl.bodyRichHtml, r, true))
      : esc(body).split(/\n{2,}/).map(previewBlock).join(""))
      .replace(/\{\{\s*image:([a-z0-9-]+)\s*\}\}/gi, (whole, id) => {
        const img = images.find((i) => i.id.toLowerCase() === String(id).toLowerCase());
        return img ? chartMarkup(tpl.id,img,true)
                   : `<span class="email-error">${esc(whole)} — no such chart</span>`;
      });
    return `<p class="email-prev-subject"><b>Subject:</b> ${esc(mergePreview(tpl.subject, r)) || "<i>empty</i>"}</p>${html}`;
  }

  function templatesView(message = "", bad = false) {
    const list = (catalog && catalog.templates) || [];
    document.getElementById("emailTitle").textContent = "Email templates";
    document.getElementById("emailBody").innerHTML = `<div class="email-docs-admin template-library">
      <div class="admin-tools">
        <input id="templateSearch" type="search" aria-label="Search templates" placeholder="Search templates">
        <select id="templateVisibility" aria-label="Template visibility"><option value="">All templates</option>
          <option value="live">Live</option><option value="held">Unpublished</option></select>
        <button type="button" class="ask-btn primary" data-email="tpl-new">New template</button>
      </div>
      <p class="email-next">Only live templates appear for salespeople. You can test a saved draft in your own mailbox before publishing.</p>
      ${message ? `<p class="${bad ? "email-error" : "email-ok"}">${esc(message)}</p>` : ""}
      <ul class="email-doclist">${list.length ? list.map((t) => `<li data-visibility="${t.published===false?"held":"live"}">
        <span class="email-doc-main"><b>${esc(t.name)}</b>${
          // The state a rep would see, said plainly on the admin's own row.
          t.published === false ? `<span class="email-held">Unpublished</span>` : ""}
          <small>${esc(t.documentNumber || "no document #")}
            ${t.approvalDate ? `&middot; approved ${esc(t.approvalDate)}` : ""}
            &middot; v${t.version}${(t.images || []).length ? ` &middot; ${t.images.length} chart(s)` : ""}</small></span>
        <label class="email-live" title="${t.published === false
            ? "Publish this template so the sales team can send it"
            : "Withdraw it: the team stops seeing it, and it stays here"}">
          <input type="checkbox" data-email="tpl-publish" data-id="${esc(t.id)}"
            data-name="${esc(t.name)}"${t.published === false ? "" : " checked"}>
          <span>Live</span></label>
        <button type="button" class="email-small" data-email="tpl-test" data-id="${esc(t.id)}"
          data-name="${esc(t.name)}">Test to me</button>
        <button type="button" class="email-small" data-email="tpl-edit" data-id="${esc(t.id)}">Edit</button>
        <button type="button" class="grave email-small" data-email="tpl-delete"
          data-id="${esc(t.id)}" data-name="${esc(t.name)}">Remove</button></li>`).join("")
        : `<li class="email-doc-none">No templates yet.</li>`}</ul>
      <div class="email-done-actions">
        <span class="email-fine" role="status" id="tplCount"></span>
        <button type="button" class="ask-btn" data-email="docs-back">Back</button></div></div>`;
    const query=document.getElementById("templateSearch"), filter=document.getElementById("templateVisibility");
    const update=()=>{
      let count=0;
      for (const row of document.querySelectorAll(".template-library li[data-visibility]")){
        row.hidden=(filter.value && row.dataset.visibility!==filter.value) ||
          !row.querySelector(".email-doc-main").textContent.toLowerCase().includes(query.value.trim().toLowerCase());
        if(!row.hidden) count++;
      }
      document.getElementById("tplCount").textContent=count ? count+" of "+list.length+(list.length===1?" template":" templates") : "No matching templates";
    };
    query.oninput=filter.onchange=update;
    update();
  }

  function templateEditView(message = "", bad = false, recovering = false) {
    clearTimeout(lintTimer);
    const scroll = document.querySelector(".chart-form")?.scrollTop || 0;
    const t = editing = structuredClone(editing), docs = (catalog && catalog.documents) || [];
    const requirements = templateRequirements(t, docs);
    const req = new Set(requirements.documentIds);
    const reqFamilies = new Set(requirements.familyIds);
    const familyMap = new Map();
    seriesPicker(reqFamilies).filter((d) => d.familyId).forEach((d) => {
      const family = familyMap.get(d.familyId) || {
        id: d.familyId, name: d.familyName || d.name, category: d.category, channels: new Set(),
      };
      if ((d.channel || "generic") === "generic") family.name = d.familyName || d.name;
      if (materialSendable(d)) family.channels.add(d.channel || "generic");
      familyMap.set(d.familyId, family);
    });
    const families = [...familyMap.values()].sort((a, b) => a.name.localeCompare(b.name));
    const standaloneDocs = docs.filter((d) => !d.familyId);
    const requiredFamilyHtml = '<fieldset class="email-docs email-families"><legend>Recommended material series</legend>'
      + '<p>Preselect the series. The current UBS, Morgan Stanley, Merrill Lynch, Raymond James, '
      + 'or generic PDF is selected automatically for each recipient who keeps it.</p>'
      + (families.length ? families.map((f) =>
        '<label><input type="checkbox" class="tpl-family-req" value="' + esc(f.id) + '"'
        + (reqFamilies.has(f.id) ? ' checked' : '') + '><span><b>' + esc(f.name)
        + '</b><small>' + esc(f.category || 'Material') + ' &middot; '
        + (f.channels.size ? [...f.channels].map(channelLabel).map(esc).join(', ') : 'No approved sendable version')
        + '</small></span></label>').join('')
        : '<p>No material series have been categorized yet.</p>') + '</fieldset>';
    const requiredStandaloneHtml = standaloneDocs.length
      ? '<fieldset class="email-docs"><legend>Recommended standalone attachments</legend>'
        + standaloneDocs.map((d) => '<label><input type="checkbox" class="tpl-req" value="'
          + esc(d.id) + '"' + (req.has(d.id) ? ' checked' : '') + '><span>' + esc(d.name)
          + '</span><small>' + bytes(d.size) + '</small></label>').join('') + '</fieldset>'
      : '';
    const missingRequirementHtml = requirements.missingDocumentIds.length
      ? '<fieldset class="email-docs"><legend>Unavailable recommendations</legend>'
        + '<p class="email-error">This template suggests material that is no longer in the approved catalog. '
        + 'Select a replacement series above and save. Saving removes these obsolete IDs.</p>'
        + '<ul>' + requirements.missingDocumentIds.map((id) => '<li><code>' + esc(id) + '</code></li>').join('')
        + '</ul></fieldset>'
      : '';
    document.getElementById("emailTitle").textContent = t.id ? `Edit: ${t.name}` : "New template";
    document.getElementById("emailBody").innerHTML = `<div class="email-tpl chart-workspace"><div class="chart-form">
      <div class="email-tpl-meta">
        <label class="email-label">Title<input id="tplName" maxlength="120" value="${esc(t.name || "")}"></label>
        <label class="email-label">Document #<input id="tplDoc" maxlength="60" value="${esc(t.documentNumber || "")}"></label>
        <label class="email-label">Original author<input id="tplAuthor" maxlength="60" value="${esc(t.author || "")}"></label>
        <label class="email-label">Approval date<input id="tplApproved" maxlength="40"
          placeholder="2026-08-17" value="${esc(t.approvalDate || "")}"></label>
      </div>
      <label class="email-label">Subject<input id="tplSubject" maxlength="500" value="${esc(t.subject || "")}"></label>
      <label class="email-label">Body<textarea id="tplBody" rows="12" maxlength="30000">${esc(t.bodyText || "")}</textarea></label>
      <p class="email-fine">Merge fields: <code>{{first_name}}</code> <code>{{last_name}}</code>
        <code>{{company_name}}</code> <code>{{sender_name}}</code> <code>{{sender_title}}</code>.
        Charts: <code>{{image:id}}</code>.</p>
      <div id="tplLint" class="email-lint"></div>
      <label class="email-label">Notes for the rep (never sent)<textarea id="tplNotes" rows="2"
        maxlength="4000">${esc(t.repNotes || "")}</textarea></label>
      ${requiredFamilyHtml}${requiredStandaloneHtml}${missingRequirementHtml}
      <label class="email-label strategy-select" hidden>Material selection
        <select id="tplUbsMode">${modeOptions(t.ubsMode||"auto")}</select>
        <small>Default for split editions. Salespeople can change it within platform approvals.</small>
      </label>
      <fieldset class="email-doc-add"><legend>Charts in the body</legend>
        <ul class="email-doclist">${(t.images || []).length ? t.images.map((i) => `<li>
          <span class="email-doc-main"><b>${esc(i.name)}</b><small><code>{{image:${esc(i.id)}}}</code>
            &middot; ${bytes(i.size)}</small></span>
          <button type="button" class="email-small" data-format-chart="${esc(i.id)}">Size</button>
          <button type="button" class="email-small" data-email="tpl-img-insert" data-id="${esc(i.id)}">Insert</button>
          <button type="button" class="grave email-small" data-email="tpl-img-delete" data-id="${esc(i.id)}">Remove</button>
          </li>`).join("") : `<li class="email-doc-none">No charts on this template.</li>`}</ul>
        ${t.id ? `<label class="email-label">Add a chart (PNG, JPEG or GIF)
          <input id="tplImgFile" type="file" accept="image/png,image/jpeg,image/gif"></label>
          <label class="email-label">Chart name<input id="tplImgName" maxlength="80" placeholder="LCV performance"></label>
          <button type="button" class="ask-btn" data-email="tpl-img-upload">Upload chart</button>`
          : `<p class="email-fine">Save the template once before adding charts.</p>`}
      </fieldset>
      </div><section class="chart-studio" data-screen="desktop">
        <header><b>Live preview</b><div><button type="button" data-screen="desktop" aria-pressed="true">Desktop</button><button type="button" data-screen="mobile" aria-pressed="false">Mobile</button></div>
          <select id="tplSample" aria-label="Preview recipient"><option value="full">Complete contact</option><option value="thin">Missing first name</option></select></header>
        <div class="chart-tools" hidden>
          <div><strong></strong><button type="button" data-tool="replace">Replace</button><input type="file" accept="image/png,image/jpeg,image/gif" hidden>
          <button type="button" data-tool="remove" title="Remove all occurrences from this message">Remove from body</button>
          <button type="button" data-tool="close" aria-label="Close image tools">×</button></div>
          <div>${[["Small",200],["Medium",320],["Large",450],["Standard",600],["Wide",720]].map(([label,w])=>`<button type="button" data-width="${w}" title="${w} px${w===600?" (recommended)":""}">${label} ${w}</button>`).join("")}
          <label>Custom <input type="number" min="32" max="720" aria-label="Image width in pixels"> px</label></div>
          <div>${["Left","Center","Right"].map(x=>`<button type="button" data-align="${x.toLowerCase()}">${x}</button>`).join("")}
          <button type="button" data-tool="reset">Reset size</button></div><output></output>
        </div>
        <div class="chart-scroll"><div id="tplPrev1" class="email-rendered"></div></div>
        <small>Select an image to resize or align it. Standard (600 px) is recommended. Wide (720 px) gives detailed charts more room. Mobile previews up to 375 px. For sharp images, upload at twice the display width. Use Test to me to check Outlook.</small>
      </section>
      <div class="email-done-actions">
        <span id="tplStatus" role="status"></span>
        <button type="button" id="tplSave" class="ask-btn primary" data-email="tpl-save">Save template</button>
        ${t.id ? `<button type="button" class="ask-btn" data-email="tpl-test"
          data-id="${esc(t.id)}" data-name="${esc(t.name)}">Test to me</button>` : ""}
        <button type="button" class="ask-btn" data-email="tpl-back">Back</button></div></div>`;
    wireRichEditor("tplBody", t.bodyRichHtml);
    authorFields(t);
    chartTools(t);
    for (const id of ["tplSubject", "tplBody"]) {
      const el = document.getElementById(id);
      if (el) el.addEventListener("input", () => { clearTimeout(lintTimer); lintTimer = setTimeout(runLint, 350); });
    }
    // The button reflects EVERY field, not only the two that trigger linting --
    // a changed document number is just as unsaved as a changed body.
    for (const id of ["tplName", "tplDoc", "tplAuthor", "tplApproved",
                      "tplSubject", "tplBody", "tplNotes","tplUbsMode"]) {
      const el = document.getElementById(id);
      if (el) el.addEventListener("input", paintSaveState);
    }
    for (const box of document.querySelectorAll(".tpl-req, .tpl-family-req"))
      box.addEventListener("change", ()=>{ syncMode("tplUbsMode",".tpl-family-req:checked");paintSaveState(); });
    syncMode("tplUbsMode",".tpl-family-req:checked");
    if(!recovering) {
      templateBaseline = templateFingerprint(collectTemplate());
      savedSnapshot = t.id ? templateBaseline : null;
    }
    runLint();
    paintSaveState();
    if (message) reportTemplate(message,bad);
    document.querySelector(".chart-form").scrollTop=scroll;
  }

  function collectTemplate() {
    const g = (id) => (document.getElementById(id) || {}).value || "";
    return { ...editing, imageEdits:(editing.images||[]).filter(i=>i.displayWidth).map(i=>({
      id:i.id,sha256:i.sha256,width:i.displayWidth,alignment:i.alignment||"left",replacement:i.replacement
    })), name: g("tplName").trim(), documentNumber: g("tplDoc").trim(),
      author: g("tplAuthor").trim(), approvalDate: g("tplApproved").trim(),
      fields:authorValues(), subject: g("tplSubject"), bodyText: g("tplBody"), bodyRichHtml: richValue("tplBody"), repNotes: g("tplNotes"),
      ubsMode:document.getElementById("tplUbsMode")?.value||"auto",
      requiredMaterialFamilyIds: [...document.querySelectorAll(".tpl-family-req:checked")].map((x) => x.value),
      requiredDocumentIds: [...document.querySelectorAll(".tpl-req:checked")].map((x) => x.value),
      defaultAttachmentIds: [] };
  }

  async function runLint() {
    if (!editing || !document.getElementById("tplSave")) return;
    const t = collectTemplate();
    previewTemplate(t);
    document.querySelector(".chart-studio")?.syncSelection();
    const box = document.getElementById("tplLint");
    /* A sender field the ACCOUNT cannot fill blocks every batch this template
     * is ever used for, and the server reports it only at approval time as
     * "Resolve template fields: sender_title" -- by which point the rep is
     * looking at a refusal with no idea it is a profile setting. Said here
     * instead, next to the text that uses it.
     *
     * Not an error on the template: the template is correct and will work the
     * moment the profile is filled in. It is a fact about this account. */
    const gaps = unresolvedSenderFields(`${t.subject}
${t.bodyText}`);
    const LABEL = { sender_name: "display name", sender_title: "job title" };
    const gapHtml = gaps.map((key) =>
      `<p class="bad">&#9888; Your Microsoft 365 profile has no ${esc(LABEL[key])}, so
        <code>{{${esc(key)}}}</code> cannot be filled and this template will be
        refused at send. Ask IT to set it on your profile — nothing here needs changing.</p>`
    ).join("");
    try {
      const r = await api("lint_template", { subject: t.subject, bodyText: t.bodyText });
      box.innerHTML = gapHtml + ([...r.errors.map((e) => `<p class="bad">&#9888; ${esc(e.message)}</p>`),
        ...r.warnings.map((w) => `<p>&#9432; ${esc(w.message)}</p>`)].join("")
        || (gaps.length ? "" : `<p class="ok">&#10003; No problems found.</p>`));
    } catch (e) { box.innerHTML = `<p class="bad">${esc(e.message)}</p>`; }
  }

  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("That file could not be read."));
      // Strip the "data:application/pdf;base64," prefix; the server wants the
      // payload only, and decodes it to check the %PDF- header itself.
      reader.onload = () => resolve(String(reader.result || "").split(",", 2)[1] || "");
      reader.readAsDataURL(file);
    });
  }

  function messageLabel(m) {
    return m.bounceKind==="hard" ? "Hard bounce" : m.bounceKind==="soft" ? "Temporary deferral" : stateLabel(m.state);
  }
  function stateLabel(state) {
    return ({ editing: "Editing", invalid: "Needs attention", draft_pending: "Queued for draft",
      draft_creating: "Creating draft", draft_ambiguous: "Reconciling draft", draft_ready: "Outlook draft ready",
      send_scheduled: "Scheduled", scheduled: "Scheduled", schedule_held: "Held for review", sending: "Submitting", send_ambiguous: "Reconciling send",
      submitted: "Submitted — checking Sent Items", sent: "Sent · no known failure", auth_required: "Reconnect Microsoft 365",
      failed: "Failed", canceled: "Canceled", paused: "Paused", held: "Held for review", needs_review: "Needs review", action_required: "Action required", drafts_ready: "Drafts ready",
      completed: "Complete", partial_failure: "Completed with failures" })[state] || state;
  }

  function reviewView(message = "", bad = false) {
    reviewOpen = true;
    clearTimeout(pollTimer); clearInterval(tickTimer);
    const b = detail.batch;
    const statusText = { sent: "Sent in Outlook (not a delivery receipt)", draft: "Original draft found",
      not_found: "Not found; outcome unproven", unavailable: "Check unavailable", inconclusive: "Inconclusive" };
    document.getElementById("emailBody").innerHTML = `<section class="email-review-safety">
      <h3>Check status &amp; retry</h3>
      <p>Checking Outlook never sends mail. Separately composed replacement emails cannot be identified reliably.
        Mark those <b>Already sent manually</b>. This records your confirmation, not verified delivery.</p>
      <p>If work is active, pause it and wait for in-progress messages before handling anything manually.
        Cancellation cannot recall mail already submitted.</p>
      <div class="email-review-actions">
        <button type="button" class="ask-btn" data-email="review-check" ${reviewBusy ? "disabled" : ""}>Check sent status</button>
        <button type="button" class="ask-btn" data-email="review-retry" ${reviewBusy ? "disabled" : ""}>Retry selected</button>
        <button type="button" class="ask-btn" data-email="review-prepare" ${reviewBusy ? "disabled" : ""}>Prepare selected for retry</button>
        <button type="button" class="ask-btn" data-email="review-manual" ${reviewBusy ? "disabled" : ""}>Already sent manually</button>
        <button type="button" class="ask-btn" data-email="review-reload" ${reviewBusy ? "disabled" : ""}>Reload status</button>
        <button type="button" class="ask-btn" data-email="details" ${reviewBusy ? "disabled" : ""}>Back to messages</button>
      </div>
      <p role="status" aria-live="polite" class="${bad ? "bad" : ""}">${esc(message || "Select messages to check or mark manually. Select only eligible failures to retry; nothing is selected automatically.")}</p>
      <div class="email-review-table"><table><thead><tr><th scope="col">Select</th><th scope="col">Recipient</th><th scope="col">Application status</th><th scope="col">Outlook check</th><th scope="col">Retry eligibility</th></tr></thead><tbody>
        ${detail.messages.map(m => `<tr><td><input type="checkbox" name="emailReviewSelection" value="${esc(m.id)}"
          aria-label="Select ${esc(m.recipientName || m.recipientEmail)}" ${reviewSelected.has(m.id) ? "checked" : ""} ${reviewBusy ? "disabled" : ""}></td>
          <td>${esc(m.recipientName || m.recipientEmail)}<small>${esc(m.recipientEmail)}</small></td>
          <td>${esc(m.handledManuallyUtc ? "Handled manually" : messageLabel(m))}
            ${m.handledManuallyUtc ? `<small>Recorded ${esc(new Date(m.handledManuallyUtc).toLocaleString())}; not verified delivery</small>` : ""}
            ${m.bounceKind ? `<small class="bad">Bounced: ${esc(m.bounceKind)}</small>` : ""}</td>
          <td>${esc(statusText[m.outlookCheckStatus] || "Not checked")}${m.outlookCheckedUtc ? `<small>${esc(new Date(m.outlookCheckedUtc).toLocaleString())}</small>` : ""}</td>
          <td>${esc(m.retryEligibility?.reason || "Check status before retrying.")}
            <small>New review: ${esc(m.prepareRetryEligibility?.reason || "Check Outlook first.")}</small>
            ${m.retryBatchId ? `<button type="button" class="ask-btn" data-email="open-batch" data-id="${esc(m.retryBatchId)}">Open retry review</button>` : ""}</td></tr>`).join("")}
      </tbody></table></div>
      <p>For an expired sending day, use Prepare selected for retry. It checks Outlook and opens an unapproved review with a new delivery plan; it sends nothing. Original messages are retired from this batch. Missing alone is not proof of unsent; uncertain sends remain blocked.</p>
    </section>`;
  }

  async function reviewAction(action) {
    if (reviewBusy) return;
    const ids = [...reviewSelected].filter(id => detail.messages.some(m => m.id === id));
    if (action !== "review-reload" && (!ids.length || ids.length > 100))
      return reviewView("Select between 1 and 100 messages.", true);
    if (action === "review-prepare") return prepareSelectedRetry(detail.batch.id, ids);
    if (action === "review-retry") {
      const blocked = detail.messages.filter(m => ids.includes(m.id) && !m.retryEligibility?.phase);
      if (blocked.length) return reviewView("Some selected messages are not eligible. Check Outlook and select only eligible failures.", true);
      if (!confirm(`Retry only these ${ids.length} selected failures?\n\nI confirm I have NOT already sent these messages outside the app.\n\nEligible send-mode messages will be queued for sending; draft-only batches will only prepare drafts.`)) return;
    }
    if (action === "review-manual" && !confirm(`Mark ${ids.length} selected messages as already sent manually?\n\nThis permanently excludes them from sending in this batch. It does not verify delivery or recall mail already in progress.`)) return;
    reviewBusy = true;
    let report = "", bad = false;
    const batchId = detail.batch.id;
    try {
      if (action === "review-retry") {
        reviewView("Queuing selected retries...");
        detail = await api("retry_selected", { batchId, messageIds: ids, confirmNotSentElsewhere: true });
        const results = detail.retryResults || [];
        const accepted = results.filter(r => ["queued", "awaiting_recovery"].includes(r.result)).length;
        const uncertain = results.length - accepted;
        bad = uncertain > 0;
        report = `${accepted} accepted for retry; ${uncertain} require a status check. Reload status to see progress.${uncertain ? " Some requests may already be queued. Do not send replacements until their status is resolved." : ""}`;
        reviewSelected.clear();
      } else if (action !== "review-reload") {
        let ok = 0; const problems = [];
        for (let i = 0; i < ids.length; i++) {
          reviewView(`${action === "review-check" ? "Checking Outlook" : "Recording manual handling"}: ${i + 1} of ${ids.length}...`);
          try {
            detail = await api(action === "review-check" ? "check_status" : "handled_manually",
              { batchId, messageId: ids[i], confirmHandledManually: action === "review-manual" });
            ok++;
          } catch (e) { problems.push(e.message); }
        }
        bad = problems.length > 0;
        report = `${ok} of ${ids.length} processed. ${action === "review-check" ? "No emails were sent." : "Marked messages will not be sent by this batch."} ${[...new Set(problems)].join(" ")}`;
      } else report = "Stored status reloaded. No Outlook check or send was triggered.";
      detail = await api(`batch&id=${encodeURIComponent(batchId)}`, null, "GET");
    } catch (e) {
      report = e.message + (action === "review-retry"
        ? " The retry result could not be confirmed. Some messages may already be queued; reload status before taking further action."
        : " Reload status before taking further action.");
      bad = true;
    }
    finally { reviewBusy = false; reviewView(report, bad); }
  }

  async function prepareSelectedRetry(batchId, ids) {
    if (reviewBusy || !ids?.length) return;
    if (!confirm(`Prepare a new review for these ${ids.length} messages?\n\nI confirm I have NOT already sent them outside the app.\n\nNothing will send now. Retries of these originals will be disabled. Review the replacement messages and approve a fresh delivery plan before sending.`)) return;
    reviewBusy = true;
    try {
      detail = await api(`batch&id=${encodeURIComponent(batchId)}`, null, "GET");
      for (let i = 0; i < ids.length; i++) {
        reviewView(`Checking Outlook before preparation: ${i + 1} of ${ids.length}...`);
        detail = await api("check_status", { batchId, messageId: ids[i] });
      }
      reviewView("Preparing a new, unapproved review. Nothing is being sent...");
      const prepared = await api("prepare_retry", { batchId, messageIds: ids, confirmNotSentElsewhere: true });
      reviewSelected.clear();
      await openBatchById(prepared.batch.id, true);
    } catch (e) {
      reviewBusy = false;
      reviewView(e.message + " Nothing was authorized to send by this preparation request. Reload status or repeat the same selection to reopen or finish its review.", true);
    } finally { reviewBusy = false; }
  }

  // Terminal states used to leave the full editor on screen with a green label
  // buried in the recipient list, so a finished batch looked identical to a
  // working one. Show what happened, and what to do next, instead.
  const DONE = ["drafts_ready", "completed", "partial_failure", "canceled"];

  function doneView() {
    const b = detail.batch, counts = {};
    for (const m of detail.messages) counts[m.state] = (counts[m.state] || 0) + 1;
    const n = (k) => counts[k] || 0;
    const ready = n("draft_ready"), sent = n("sent") + n("submitted");
    const failed = n("failed"), manual = detail.messages.filter(m => m.handledManuallyUtc).length,
      moved = detail.messages.filter(m => m.retryBatchId && !m.handledManuallyUtc && m.state === "canceled").length,
      canceled = n("canceled") - manual - moved;
    const headline = { drafts_ready: "Drafts are in your Outlook",
      completed: "Batch complete", partial_failure: "Completed, with failures",
      canceled: "Batch canceled" }[b.status] || stateLabel(b.status);
    const rows = [
      ready ? [`${ready} draft${ready === 1 ? "" : "s"} created`, "good"] : null,
      sent ? [`${sent} sent`, "good"] : null,
      failed ? [`${failed} failed`, "bad"] : null,
      manual ? [`${manual} handled manually (not verified delivery)`, ""] : null,
      moved ? [`${moved} moved to a new retry review`, ""] : null,
      canceled ? [`${canceled} canceled`, ""] : null,
    ].filter(Boolean);
    document.getElementById("emailTitle").textContent = b.name || "Email batch";
    document.getElementById("emailBody").innerHTML = `<div class="email-done">
      <h3 class="${failed ? "bad" : "good"}">${esc(headline)}</h3>
      <ul class="email-tally">${rows.map(([label, tone]) =>
        `<li class="${tone}">${esc(label)}</li>`).join("")}</ul>
      ${b.status === "drafts_ready" ? `<p class="email-next">Open Outlook and go to
        <b>Drafts</b> to review and send. Nothing has been sent from this app.</p>` : ""}
      ${failed ? `<p class="email-next">Open the details below to see which recipients
        failed and why. Retrying only affects those.</p>` : ""}
      ${b.domainWarning?`<p class="email-next">${esc(b.domainWarning)}</p>`:""}
      <div class="email-done-actions">
        ${remainingAction(b)}
        ${bounceReviewButton(detail.messages)}
        ${document.body.classList.contains("field-app")?"":'<button type="button" class="ask-btn" data-email="history">← History</button>'}
        <button type="button" class="ask-btn" data-email="details">Review messages</button>
        ${b.status === "completed" && b.mode === "send" && !b.parentBatchId && !b.followUpSentUtc && sent
          ? `<button type="button" class="ask-btn primary" data-email="follow-up-open" data-id="${esc(b.id)}">Follow up with non-responders</button>` : ""}
        ${b.followUpBatchId ? `<button type="button" class="ask-btn" data-email="open-batch" data-id="${esc(b.followUpBatchId)}">Open follow-up batch</button>` : ""}
        <button type="button" class="ask-btn" data-email="review-safety">Check status &amp; retry</button>
        <button type="button" class="ask-btn primary" data-email="close">Close</button>
      </div></div>`;
  }


  // The recipient list used to occupy a third of a phone screen and clip after
  // two names. A pager and an honest tally do the same job in two lines.
  //
  // The wording here is deliberate and was got wrong first time round. The app
  // checks addresses, duplicates, merge fields, attachment versions and size.
  // It has no view on whether the template suited this advisor or whether the
  // merged sentence reads correctly -- so nothing may be labelled "ready".
  // "No automatic problems found" says what actually happened; "not yet opened"
  // is a fact about what the REP has done, and is the number that should feel
  // uncomfortable when it is large.
  function tally() {
    const all = (detail && detail.messages) || [];
    const blocked = all.filter((m) => (m.validation && m.validation.errors || []).length).length;
    const reviewed = all.filter((m) => m.reviewed).length;
    const behind = all.filter((m) => (m.validation && m.validation.warnings || [])
      .some((w) => w.code === "behind_common_text")).length;
    const failed = all.filter((m) => m.failureMessage).length;
    const bounced = all.filter((m) => m.bounceKind === "hard").length;
    return { total: all.length, blocked, reviewed, behind, failed, bounced,
             unopened: all.length - blocked - reviewed };
  }

  function identityLabel(message) {
    const tier = String((message && (message.recipientTier || message.contactTier)) || "").toLowerCase();
    const source = String((message && (message.recipientSource || message.contactSource)) || "");
    if (tier === "confirmed") return "ACT-confirmed CRD";
    if (tier === "high") return `High-confidence roster match${source ? " · " + source : ""}`;
    if (tier === "self_test") return "Connected mailbox test";
    return "Identity evidence unavailable";
  }

  function identitySummary(messages) {
    const counts = { confirmed: 0, high: 0, other: 0 };
    for (const message of messages || []) {
      const tier = String(message.recipientTier || message.contactTier || "").toLowerCase();
      if (tier === "confirmed") counts.confirmed += 1;
      else if (tier === "high") counts.high += 1;
      else counts.other += 1;
    }
    return [counts.confirmed ? `${counts.confirmed} ACT-confirmed` : "",
      counts.high ? `${counts.high} high-confidence` : "",
      counts.other ? `${counts.other} other/test` : ""]
      .filter(Boolean).join(" · ");
  }

  function tallyRow() {
    const c = tally();
    return `<div class="email-tally-row">
      <span class="count">${c.total} recipient${c.total === 1 ? "" : "s"}</span>
      <span class="identity">${esc(identitySummary(detail.messages))}</span>
      ${c.blocked ? `<button type="button" class="bad" data-email="next-problem">${c.blocked} blocked</button>` : ""}
      ${c.reviewed ? `<span class="good">${c.reviewed} reviewed by you</span>` : ""}
      ${c.unopened ? `<span class="warnish">${c.unopened} not yet opened</span>` : ""}
      ${c.behind ? `<button type="button" class="bad" data-email="next-behind">${c.behind} keep own wording</button>` : ""}
      ${c.failed ? `<button type="button" class="bad" data-email="next-failed">${c.failed} failed &mdash; see why</button>` : ""}
      ${c.bounced ? `<span class="bad">${c.bounced} bounced</span>` : ""}
    </div>`;
  }

  function pagerRow() {
    const m = detail.messages[cursor], n = detail.messages.length;
    const flag = m.bounceKind==="hard" || (m.validation && m.validation.errors || []).length ? "bad"
      : m.reviewed ? "good" : "warnish";
    return `<div class="email-pager">
      <button type="button" data-email="step" data-by="-1" ${cursor ? "" : "disabled"} aria-label="Previous recipient">&#9664;</button>
      <span class="email-pager-who"><b>${esc(m.recipientName || m.recipientEmail)}</b>
        <small>${esc(identityLabel(m))}</small>
        <small class="${flag}">${cursor + 1} of ${n} &middot; ${esc(messageLabel(m))}</small></span>
      <button type="button" data-email="step" data-by="1" ${cursor < n - 1 ? "" : "disabled"} aria-label="Next recipient">&#9654;</button>
      ${["editing", "invalid"].includes(detail.batch.status) && n > 1
        ? `<button type="button" class="email-drop" data-email="drop-recipient"
             data-id="${esc(m.id)}" data-name="${esc(m.recipientName || m.recipientEmail)}"
             aria-label="Remove this recipient from the batch" title="Remove from this batch">&times;</button>` : ""}
    </div>`;
  }


  function markDirty(on) {
    dirty = on;
    const tag = document.getElementById("emailSaveState");
    if (tag) {
      tag.textContent = saving ? "Saving…" : on ? "Unsaved changes" : "Saved";
      tag.className = `email-savestate ${saving ? "" : on ? "warnish" : "good"}`;
    }
  }


  // Swipe between recipients on a touch screen. Guarded fairly tightly: a
  // mostly-horizontal, deliberate movement, ignored when it starts inside a
  // text box or the preview, because those scroll and select in their own
  // right and stealing that gesture would make editing infuriating.
  function wireSwipe() {
    const area = document.getElementById("emailBody");
    if (!area || area._swipeWired) return;
    area._swipeWired = true;
    let x0 = 0, y0 = 0, live = false;
    area.addEventListener("touchstart", (e) => {
      if (e.touches.length !== 1) { live = false; return; }
      /* The preview is swipeable; the boxes you type in are not.
       *
       * .email-rendered used to be excluded alongside the text controls, on the
       * theory that it selects and scrolls in its own right. On a phone that
       * made the feature almost unreachable: the two textareas and the preview
       * cover nearly the whole screen, so only the thin gaps between them
       * responded, and swiping felt broken rather than absent.
       *
       * It is read-only, and the guard below already demands a deliberate,
       * mostly-horizontal 60px movement -- while selecting text on iOS starts
       * with a long press, which is a different gesture entirely. The text
       * controls stay excluded, because stealing a drag from somebody midway
       * through editing a sentence is a real cost with no upside.
       */
      const from = e.target.closest("input, textarea, select, .email-jump, [contenteditable], .field-mate-sheet");
      live = !from;
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY;
    }, { passive: true });
    area.addEventListener("touchend", async (e) => {
      if (!live || !detail || !detail.messages) return;
      live = false;
      const touch = e.changedTouches && e.changedTouches[0];
      if (!touch) return;
      const dx = touch.clientX - x0, dy = touch.clientY - y0;
      // Horizontal, decisive, and clearly not a scroll.
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.8) return;
      const next = cursor + (dx < 0 ? 1 : -1);
      if (next < 0 || next >= detail.messages.length) return;
      if (!await saveOne()) return;
      cursor = next;
      swipeFrom = dx < 0 ? "left" : "right";
      composerView();
    }, { passive: true });
  }

  let editVersion=0;
  function wireAutoSave() {
    for (const id of ["emailOneSubject", "emailOneBody"]) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.addEventListener("input", () => {editVersion++;markDirty(true);});
      el.addEventListener("blur", (e) => {
        if (dirty && !e.relatedTarget?.closest('.paper-cc, #personalizeTeammates, .paper-team, [data-email="close"]')) saveOne();
      });
    }
    markDirty(false);
  }

  // Returns true when it is safe to move on. Any navigation away from an edited
  // message goes through here first, so an edit cannot be silently discarded.
  async function saveOne(repaint = true) {
    if (saving) return false;
    if (!dirty || !detail) return true;
    if(global.navigator?.onLine===false){
      notice("Offline. Your edits are still here. Reconnect to save.",true);
      return false;
    }
    const m = detail.messages[cursor];
    const subject = document.getElementById("emailOneSubject");
    const body = document.getElementById("emailOneBody");
    if (!subject || !body) return true;
    saving = true; markDirty(true);
    try {
      const version=editVersion, batchId=detail.batch.id;
      const saved = await api("update_message", { batchId, messageId: m.id,
        subject: subject.value, bodyText: body.value, bodyRichHtml: richValue("emailOneBody"), reviewed: true });
      saving = false;
      if(!subject.isConnected||detail?.batch?.id!==batchId)return false;
      if(version!==editVersion){markDirty(true);return false;}
      detail=saved;
      markDirty(false);
      if (repaint) composerView();
      return true;
    } catch (e) {
      saving = false;
      markDirty(true);
      notice(`Not saved: ${e.message}`, true);
      return false;
    }
  }


  /* Make the preview show the actual charts.
   *
   * The message body carries <img src="cid:people@eicadvisormap">, which is
   * correct on the wire -- it resolves to the attached part once the mail client
   * has it. A browser cannot resolve cid: at all, so the screen whose whole job
   * is "this is exactly what they will receive" was drawing a broken-image icon
   * next to text claiming otherwise.
   *
   * Swapped for a URL that serves the same approved bytes. The message's own
   * inlineImages list supplies the mapping, so nothing is guessed from the
   * markup, and an unknown cid is left alone rather than pointed somewhere.
   */
  function previewWithImages(html, images, templateId, batchId, messageId) {
    if (!html || !(images || []).length) return html || "";
    const byCid = new Map((images || []).map((i) => [String(i.cid || "").toLowerCase(), i]));
    return String(html).replace(/src="cid:([^"]+)"/gi, (whole, cid) => {
      const image = byCid.get(String(cid).toLowerCase());
      if (!image) return whole;
      if (image.kind !== "signature-photo" && !templateId) return whole;
      const url = image.kind === "signature-photo"
        ? `/api/email?op=signature_photo&sha=${encodeURIComponent(image.sha256)}`
        : esc(chartUrl(templateId,image,batchId,messageId));
      return `src="${url}"`;
    });
  }


  /* Lint the rep's common text as they type.
   *
   * The administrator's template editor has done this since it was built; the
   * box a rep edits had nothing. Same endpoint, same rules -- the point is that
   * a single brace or a mistyped chart is caught before Apply, not at approval
   * after it has been copied onto sixty messages.
   *
   * Advisory only. The server lints again on update_common and refuses there;
   * this is the fast feedback, never the gate.
   */
  let commonLintTimer = null;
  function wireCommonLint() {
    const box = document.getElementById("emailCommonLint");
    if (!box) return;
    const run = async () => {
      const subject = document.getElementById("emailCommonSubject");
      const body = document.getElementById("emailCommonBody");
      if (!subject || !body) return;
      try {
        const r = await api("lint_template", { subject: subject.value, bodyText: body.value });
        const known = new Set((detail.templateImages || []).map((i) => String(i.id).toLowerCase()));
        const bad = [...`${subject.value}
${body.value}`.matchAll(/\{\{\s*image:([^}]+)\s*\}\}/gi)]
          .map((m) => String(m[1]).trim().toLowerCase()).filter((id) => !known.has(id));
        const errors = [...(r.errors || []),
          ...[...new Set(bad)].map((id) => ({ message: `No chart called "${id}" on this template.` }))];
        box.innerHTML = errors.map((e) => `<p class="bad">&#9888; ${esc(e.message)}</p>`).join("")
          + (r.warnings || []).map((w) => `<p>&#9432; ${esc(w.message)}</p>`).join("");
      } catch { /* advisory: the server checks again on Apply */ }
    };
    for (const id of ["emailCommonSubject", "emailCommonBody"]) {
      const el = document.getElementById(id);
      if (!el || el.disabled) continue;
      el.addEventListener("input", () => { clearTimeout(commonLintTimer); commonLintTimer = setTimeout(run, 350); });
    }
    run();
  }


  /* Direct send is decided by a server-authored delivery plan.
   *
   * A daily allowance is not a batch-size ceiling: a forty-person batch can be
   * a perfectly valid two-day plan. The browser therefore never reimplements
   * firm-domain policy or capacity arithmetic. It blocks only when the plan is
   * unavailable or cannot fit inside the seven-day approval horizon.
   */
  function sendBlockedReason(batch) {
    if (detail?.copyRetentionWarning) return detail.copyRetentionWarning;
    if (!catalog.policy.directSendAvailable) {
      return catalog.policy.directSendBlockedBy
        || "Direct sending is switched off for this application.";
    }
    if (deliveryPlanLoading && !deliveryPlan) return "Checking daily email capacity…";
    if (deliveryPlanError && !deliveryPlan) return `${deliveryPlanError} Outlook drafts are unaffected.`;
    if (!deliveryPlan) return "Daily email capacity has not been checked. Outlook drafts are unaffected.";
    const planProblem = planRemediation(deliveryPlan);
    if (planProblem) return planProblem;
    if (!deliveryPlan.hash) return "The daily delivery plan is incomplete. Refresh it before sending; Outlook drafts are unaffected.";
    return "";
  }


  /* Say whether the common edit has actually been applied.
   *
   * Typing in the common box changes nothing until Apply is pressed, and
   * nothing on screen said so -- a rep could rewrite the template, look at a
   * preview showing the OLD text, and send. The button now changes state the
   * moment the text diverges, and a line under the box says what is pending.
   *
   * Not auto-applied on a timer: applying resets every recipient's reviewed
   * flag, so an autosave would quietly undo review progress while somebody was
   * still typing.
   */
  let commonBaseline = null;

  function commonDirty() {
    const subject = document.getElementById("emailCommonSubject");
    const body = document.getElementById("emailCommonBody");
    if (!subject || !body || !commonBaseline) return false;
    return subject.value !== commonBaseline.subject || body.value !== commonBaseline.bodyText
      || richValue("emailCommonBody") !== commonBaseline.bodyRichHtml;
  }

  function paintApplyState() {
    const btn = document.getElementById("emailApply");
    const note = document.getElementById("emailApplyState");
    if (!btn) return;
    const dirty = commonDirty();
    const takers = detail.messages.filter((x) => !x.subjectOverridden && !x.bodyOverridden).length;
    btn.textContent = dirty ? `Apply to ${takers} of ${detail.messages.length}` : "Applied";
    btn.classList.toggle("primary", dirty);
    btn.disabled = !dirty;
    const overridden = detail.messages.length - takers;
    if (note) {
      note.hidden = !dirty;
      // Two different warnings, because they are two different problems. The
      // first is "you have not pressed the button". The second is "pressing it
      // will not be enough", which is the one a rep can miss entirely and send
      // stale wording to the people they took the most care over.
      note.className = `email-applystate${dirty && overridden ? " severe" : ""}`;
      note.innerHTML = !dirty ? ""
        : overridden
          ? `<b>Not applied, and ${overridden} of ${detail.messages.length} email`
            + `${overridden === 1 ? "" : "s"} will never take this change.</b> `
            + `Apply reaches the other ${takers}. The ${overridden} you edited individually `
            + `keep${overridden === 1 ? "s" : ""} the wording you gave `
            + `${overridden === 1 ? "it" : "them"}.`
          : `Not applied yet. These changes reach all ${takers} emails when you press Apply.`;
    }
    // The overwrite escape hatch only appears when there is something to
    // overwrite AND an unapplied change to overwrite it with.
    const force = document.getElementById("emailApplyAll");
    if (force) force.hidden = !(dirty && overridden);
  }

  function wireCommonApply() {
    const subject = document.getElementById("emailCommonSubject");
    const body = document.getElementById("emailCommonBody");
    if (!subject || !body) return;
    commonBaseline = { subject: subject.value, bodyText: body.value, bodyRichHtml: richValue("emailCommonBody") };
    for (const el of [subject, body]) el.addEventListener("input", paintApplyState);
    paintApplyState();
  }


  /* "Not yet opened" has to react to opening.
   *
   * reviewed was set only by saveOne(), which runs on an EDIT -- so a rep who
   * read every one of forty-eight messages carefully and changed none of them
   * still saw "48 not yet opened". The counter measured typing, while its label
   * promised reading.
   *
   * Marked after a short dwell rather than instantly: stepping through six
   * people to reach the seventh is not reading six emails, and counting it as
   * such would put the number back to being untrue in the other direction.
   */
  /* Marked on sight, with no dwell.
   *
   * There was a 1.2-second timer here on the theory that stepping through six
   * people to reach the seventh should not count as having read six emails.
   * In practice it mostly meant a rep who HAD read one still saw "not yet
   * opened" against it, which is the more damaging of the two errors: the
   * counter is there to find the messages nobody has looked at, and one that
   * cries wolf gets ignored. Approval does its own checking regardless. */
  const openingMessages=new WeakSet();
  function markOpened() {
    if (!detail || !detail.messages) return;
    const m = detail.messages[cursor];
    if (!m || m.reviewed) return;
    if (!["editing", "invalid"].includes(detail.batch.status)) return;
    if(openingMessages.has(m))return;
    openingMessages.add(m);
    const batch=detail, id=m.id;
    (async () => {
      try {
        const result=await api("update_message",{batchId:batch.batch.id,messageId:id,reviewed:true});
        // A late acknowledgement must never restore an old batch, undo a newer edit
        // or rebuild the focused recipient list. Merge only the acknowledged flag.
        if(detail!==batch || !result.messages?.some(x=>x.id===id && x.reviewed))return;
        m.reviewed=true;
        const grid=document.querySelector("#emailBody .email-grid");
        if(!grid)return;
        const counts=grid.querySelector(".email-tally-row");
        if(counts)counts.outerHTML=tallyRow();
        if(detail.messages[cursor]===m && !m.validation?.errors?.length){
          grid.querySelector(".email-pager-who .warnish")?.classList.replace("warnish","good");
        }
      } catch { /* advisory; approval still checks for itself */ }
      finally { openingMessages.delete(m); }
    })();
  }

  function placeTeammates(individual,m,b){
    const field=document.body.classList.contains("field-app");
    const to=individual.querySelector(field?".field-recipient":".mail-paper .paper-row:nth-child(2)");
    const picker=individual.querySelector(".email-mates");
    const limit=8; // MAX_TEAMMATE_CC in email-service
    const selected=new Set((m.teammateCc||[]).map(a=>a.toLowerCase()));
    const fixed=new Set((m.cc||[]).map(a=>a.toLowerCase()).filter(a=>!selected.has(a)));
    const people=new Map((m.teammatesAvailable||[]).filter(t=>t.email).map(t=>[t.email.toLowerCase(),t.name]));
    to.classList.add("paper-to");
    to.insertAdjacentHTML("afterend",'<div class="paper-row paper-cc"><span>Cc</span><div></div></div>');
    const cc=to.nextElementSibling;
    const paintCopies=()=>{
      cc.hidden=!fixed.size&&!selected.size;
      cc.lastElementChild.innerHTML=[...fixed,...selected].map(a=>{
        const name=people.get(a)||a;
        const remove=selected.has(a)&&picker? `<button type="button" data-remove-copy="${esc(a)}" aria-label="Remove ${esc(name)} from Cc">×</button>`:"";
        return `<span title="${esc(a+ccReason(a,m,b))}">${field?"<span>"+esc(name)+"</span>":esc(name)}${remove}</span>`;
      }).join("");
    };
    if(field){
      const strip=document.createElement("div");
      strip.className="field-copy-strip";
      to.append(strip);
      strip.append(cc);
      strip.insertAdjacentHTML("beforeend",'<span class="field-copy-empty">Cc</span>');
    }
    paintCopies();
    if(!picker){
      to.insertAdjacentHTML("beforeend",'<small title="No approved teammate email addresses are available for this recipient.">No eligible teammates</small>');
      return;
    }
    (field?to:cc).after(picker);
    picker.id="personalizeTeammates";
    picker.querySelector("summary").hidden=true;
    picker.open=matesOpen.has(m.id);
    let sheet;
    if(field){
      sheet=document.createElement("dialog");
      sheet.className="field-mate-sheet mail-paper";
      sheet.setAttribute("aria-label","Copy advisors");
      sheet.innerHTML='<header>Copy advisors<button type="button">Done</button></header>';
      picker.before(sheet);
      sheet.append(picker);
      sheet.querySelector("button").onclick=()=>sheet.close();
      sheet.onclose=()=>{
        if(!sheet.isConnected)return;
        matesOpen.delete(m.id);picker.open=false;paint();
        button.focus({preventScroll:true});
      };
    }
    const button=document.createElement("button");
    button.type="button";
    button.className="paper-team";
    button.setAttribute("aria-controls",picker.id);
    to.append(button);
    const list=picker.querySelector(".email-mates-list");
    const options=new Map();
    for(const box of list.querySelectorAll("input[data-address]")){
      const a=box.dataset.address;
      if(options.has(a)||fixed.has(a)){box.closest("label").remove();continue;}
      box.removeAttribute("data-email");
      options.set(a,box);
      box.onchange=()=>choose([a],box.checked);
    }
    list.before(document.createElement("div"));
    const tools=list.previousElementSibling;
    tools.className="mate-tools";
    tools.innerHTML=`<input type="search" placeholder="Search advisors or firms" aria-label="Search advisors or firms">
      <span role="status"></span><button type="button">Add all (${options.size})</button>`;
    const filter=tools.firstElementChild, all=tools.lastElementChild;
    const teamOptions=new Set(options.keys());
    const directory=new Map(), confirmed=new Set();
    const ids=new Map((m.teammateCc||[]).map((a,i)=>[a.toLowerCase(),m.teammateCcCrds?.[i]]));
    for(const t of m.teammatesAvailable||[])if(t.crd)ids.set(t.email.toLowerCase(),t.crd);
    const payload=addresses=>addresses.map(email=>ids.get(email)?{email,crd:ids.get(email)}:email);
    const feedback=document.createElement("small");
    feedback.className="mate-status";feedback.setAttribute("role","status");list.after(feedback);
    let version=0,timer,teamName="",pendingQuery=null;
    const heading=text=>`<strong class="mate-section">${text}</strong>`;
    async function findCopies(){
      const query=filter.value.trim();
      if(pendingQuery===query)return;
      const ticket=++version;
      if((!picker.open&&!selected.size)||!m.contactId)return;
      if(query.length===1){list.inert=false;list.hidden=true;feedback.textContent="Type at least two characters.";return;}
      list.hidden=false;
      pendingQuery=query;
      feedback.textContent=query||!options.size?"Searching...":"";
      // Keep the batch's known teammates usable while the directory refreshes.
      list.inert=!!query || !options.size;
      all.disabled=list.inert || [...teamOptions].every(a=>selected.has(a));
      try{
        const result=await api("advisor_cc_search",{batchId:b.id,messageId:m.id,query});
        if(ticket!==version||!picker.isConnected||filter.value.trim()!==query||(!picker.open&&!selected.size))return;
        if(!Array.isArray(result.people))throw Error("Search unavailable.");
        teamName=result.teamName||"";
        const rows=result.people.filter(t=>!fixed.has(t.email));
        for(const t of [...rows,...(result.copies||[])]){ids.set(t.email,t.crd);directory.set(t.email,t);people.set(t.email,t.name);}
        if(!query){
          teamOptions.clear();
          for(const t of rows)if(t.teammate)teamOptions.add(t.email);
          all.textContent="Add all ("+teamOptions.size+")";
        }
        const grouped=[[],[],[],[]];
        for(const t of rows)grouped[t.teammate?0:t.same?(t.sameBuilding?1:2):3].push(t);
        const scrollPosition=list.scrollTop;
        const rendered=grouped.map((group,i)=>group.length?heading(["Teammates","Same firm &amp; same building","Same firm","Other firms"][i])+group.map(t=>
          `<label class="email-mate"><input type="checkbox" data-address="${esc(t.email)}">
          <span class="email-mate-name">${esc(t.name)}${t.sameBuilding&&(!t.same||t.teammate)?' <small class="mate-office">Same building</small>':""}</span><span class="email-mate-addr">${esc([t.firm,t.city,t.state].filter(Boolean).join(" / "))}<br>${esc(t.email)}</span></label>`).join(""):"").join("");
        list.innerHTML=rendered;
        list.scrollTop=scrollPosition;
        options.clear();
        for(const box of list.querySelectorAll("[data-address]")){
          const a=box.dataset.address;options.set(a,box);
          box.onchange=()=>choose([a],box.checked);
        }
        feedback.textContent=rows.length?"":query?"No eligible advisors found.":"No teammates found. Search for an advisor.";
        paint();
      }catch(e){
        if(ticket===version)feedback.textContent="Could not refresh advisor choices. Try again.";
      }finally{
        if(ticket===version){pendingQuery=null;list.inert=false;paint();}
      }
    }
    const associate=document.createElement("div");
    associate.className="mate-associate";
    cc.after(associate);
    const inside=associate.cloneNode();
    tools.after(inside);
    function offerTeam(){
      associate.replaceChildren();inside.replaceChildren();
      for(const a of selected){
        const t=directory.get(a);
        if(!t?.same||t.teammate)continue;
        const row=document.createElement("div");
        const who=document.createElement("span");
        who.textContent=(t.name||a)+(t.sameBuilding?" \u00b7 Same building":"");
        const compact=field && !picker.open && selected.size===1;
        if(!compact)row.append(who);
        if(t.associate&&teamName&&window.ActQuality?.associate){
          const link=document.createElement("button");link.type="button";
          link.textContent=t.currentTeam?"Review team in ACT!":"+ Add as teammate";
          if(compact)link.textContent=t.currentTeam?"Review team":"+ Teammate";
          link.title="Review "+(t.name||a)+" for "+teamName+" in ACT!";
          link.onclick=()=>window.ActQuality.associate(t.crd,teamName,()=>{findCopies();});
          row.append(link);
        }else{
          const reason=document.createElement("small");
          reason.textContent=!teamName?"No team named for the primary advisor":
            !t.linked?"Link this contact to ACT! first":"Verify the team in ACT! first";
          if(!compact)row.append(reason);
        }
        if(row.childElementCount)(picker.open?inside:associate).append(row);
      }
    }
    if (/^\d{3,12}$/.test(m.contactId) && !b.parentBatchId) {
      const defaults=document.createElement("div");
      defaults.className="mate-defaults";
      defaults.innerHTML='<button type="button">Remember these Ccs</button><button type="button">Clear default</button><small role="status"></small>';
      tools.after(defaults);
      for (const btn of defaults.querySelectorAll("button")) btn.onclick=async()=>{
        const status=defaults.querySelector("small");
        if (busy || saving) {status.textContent="Still saving this email. Try again in a moment.";return;}
        const teammates=btn===defaults.firstElementChild?[...selected]:[];
        if (!teammates.length && btn===defaults.firstElementChild) {status.textContent="Choose teammates first.";return;}
        if (!confirm(teammates.length?"Copy these teammates on your future new batches to "+m.recipientName+" when eligible? Their separate messages will be removed.":"Clear your default copies for this advisor? This batch stays unchanged.")) return;
        status.textContent="Saving preference…";
        for (const el of defaults.querySelectorAll("button")) el.disabled=true;
        try {
          const result=await api("update_message_cc",{batchId:b.id,messageId:m.id,teammates:payload(teammates),saveDefault:true});
          status.textContent=result.saved?"Saved for future eligible batches. No send needed.":"Default cleared.";
        } catch(err){status.textContent=err.message;}
        finally{for (const el of defaults.querySelectorAll("button")) el.disabled=false;}
      };
    }

    let busy=false;
    const paint=()=>{
      paintCopies();
      const prefs=picker.querySelector(".mate-defaults");
      if(prefs){
        for(const el of prefs.querySelectorAll("button"))el.disabled=busy;
        const status=prefs.querySelector("small");
        if(busy)status.textContent="Saving this batch’s Ccs…";
        else if(status.textContent.startsWith("Saving this batch"))status.textContent="";
      }
      button.textContent=picker.open?"Done":selected.size?"Edit CC":"+ Add CC";
      button.setAttribute("aria-expanded",String(picker.open));
      const query=filter.value.trim().toLowerCase();
      let visible=0;
      for(const [a,box] of options){
        box.checked=selected.has(a);
        box.disabled=!box.checked&&selected.size>=limit;
        box.closest("label").hidden=!directory.has(a)&&!(a+" "+(people.get(a)||"").toLowerCase()).includes(query);
        if(!box.closest("label").hidden)visible++;
      }

      if(!busy)offerTeam();
      if(prefs){
        const oneOff=[...selected].some(a=>directory.get(a)?.same===false);
        prefs.querySelector("button").disabled=busy||oneOff;
        const tip=prefs.querySelector("small");
        if(oneOff)tip.textContent="Other firms can only be copied on this message.";
        else if(tip.textContent.startsWith("Other firms"))tip.textContent="";
      }
      all.hidden=!!query||teamOptions.size<2||new Set([...selected,...teamOptions]).size>limit;
      all.disabled=list.inert||[...teamOptions].every(a=>selected.has(a));
      tools.querySelector("span").textContent=(busy?"Saving… · ":"")+selected.size+" selected"+(options.size>limit?" · max "+limit:"");
    };
    filter.oninput=()=>{
      ++version;pendingQuery=null;list.inert=!!m.contactId && !!filter.value.trim();paint();clearTimeout(timer);
      if(m.contactId)timer=setTimeout(findCopies,250);
    };
    filter.onkeydown=e=>{if(e.key==="Enter")e.preventDefault();};
    all.onclick=()=>choose([...teamOptions],true);
    cc.onclick=e=>{
      const remove=e.target.closest("[data-remove-copy]");
      if(remove)choose([remove.dataset.removeCopy],false);
    };
    button.onmousedown=e=>e.preventDefault();
    button.onclick=()=>{
      picker.open=!picker.open;
      if(picker.open){
        matesOpen.add(m.id);
        findCopies();
        if(sheet)sheet.showModal();
        else (filter.hidden?button:filter).focus({preventScroll:true});
      }else{
        matesOpen.delete(m.id);
        document.querySelector(`.mail-desktop .email-jump [data-email="pick"][data-index="${cursor}"]`)?.focus({preventScroll:true});
      }
      paint();
    };
    paint();
    if(picker.open||selected.size)findCopies();
    if(sheet&&picker.open)sheet.showModal();

    function choose(addresses,add){
      if(saving&&!busy){paint();notice("Finishing your edit. Try again in a moment.");return;}
      const changes=addresses.filter(a=>selected.has(a)!==add);
      if(add && selected.size+changes.length>limit){paint();feedback.textContent="Choose up to eight advisors.";return;}
      for(const addr of changes){
        const t=directory.get(addr);
        if(add&&t&&!t.same){
          if(!confirm("Copy "+t.name+" at "+t.firm+" on this email to "+m.recipientName+"? They will see the addresses, message and attachments. This applies to this email only.")){paint();return;}
          confirmed.add(t.crd);
        }
      }
      const clashes=add?detail.messages.filter(x=>x.id!==m.id&&changes.includes(String(x.recipientEmail||"").toLowerCase())):[];
      if(clashes.length&&!confirm("Move "+clashes.map(x=>x.recipientName||x.recipientEmail).join(", ")+
        " to Cc? This removes their separate emails from this batch. Removing them from Cc later won’t restore those emails.")){
        paint();return;
      }
      for(const a of changes)if(add)selected.add(a);else selected.delete(a);
      if(busy)paint();else persist();
    }

    // Keep the picker live while saving. Serialize writes and combine rapid
    // selections into the latest envelope before allowing recipient changes.
    async function persist(){
      busy=true;paint();
      const blocked=[];
      for(let node=picker;node&&node.id!=="emailComposerBack";node=node.parentElement){
        for(const sibling of node.parentElement.children){
          if(sibling!==node&&sibling!==cc&&sibling!==to&&!sibling.inert){
            sibling.inert=true;blocked.push(sibling);
          }
        }
        if(node.id==="emailBody")break;
      }
      const removed=[],suppressed=[];
      let error="";
      try{
        if(!await saveOne(false))throw new Error("Finish saving your message and try copying teammates again.");
        saving=true;
        while(detail?.batch.id===b.id){
          const sent=[...selected];
          const r=await api("update_message_cc",{batchId:b.id,messageId:m.id,teammates:payload(sent),confirmedOtherFirms:[...confirmed]});
          if(detail?.batch.id!==b.id)return;
          detail=r;
          cursor=Math.max(0,r.messages.findIndex(x=>x.id===m.id));
          scheduleCapacityPlanRefresh(0,true);
          removed.push(...(r.ccRemovedRecipients||[]));
          suppressed.push(...(r.ccSuppressed||[]));
          for(const a of suppressed)selected.delete(a);
          const applied=new Set(r.ccApplied||r.messages[cursor].teammateCc||[]);
          const unchanged=sent.length===selected.size&&sent.every(a=>selected.has(a));
          if(unchanged||(applied.size===selected.size&&[...selected].every(a=>applied.has(a))))break;
        }
      }catch(e){error=e.message;}
      finally{
        saving=false;
        for(const node of blocked)node.inert=false;
        busy=false;
      }
      if(!picker.isConnected||detail?.batch.id!==b.id)return;
      if(dirty){selected.clear();for(const a of m.teammateCc||[])selected.add(a);paint();}
      else{
        const top=list.scrollTop,editorTop=individual.closest(".email-editor").scrollTop;
        const focus=document.activeElement, caret=filter.selectionStart;
        composerView();
        const next=document.getElementById("personalizeTeammates");
        if(next){
          const search=next.querySelector(".mate-tools input");
          if(filter.value){search.value=filter.value;search.oninput();}
          if(next.open){
            if(focus===filter){search.focus({preventScroll:true});search.setSelectionRange(caret,caret);}
            else if(focus.dataset.address)Array.from(next.querySelectorAll("[data-address]")).find(el=>el.dataset.address===focus.dataset.address)?.focus({preventScroll:true});
            next.querySelector(".email-mates-list").scrollTop=top;
          }
          next.closest(".email-editor").scrollTop=editorTop;
        }
      }
      const feedback=[removed.length?removed.join(", ")+" moved from separate messages to Cc.":"",
        suppressed.length?"Unsubscribed and skipped: "+suppressed.join(", "):"",error].filter(Boolean);
      if(feedback.length)notice(feedback.join(" "),!!error||!!suppressed.length);
    }
  }

  function desktopBatch(root,grid,b,m,count,own){
    const sidebar=grid.querySelector(".email-list"), editor=grid.querySelector(".email-editor");
    const individual=editor.querySelector(".email-individual"), footer=root.querySelector(".email-footer");
    const next=root.querySelector(".mail-next"), search=sidebar.querySelector(".mail-search");
    const title=b.sourceListName||workspace.source||b.name||"Selected recipients";
    const blocked=tally().blocked||0, ready=count-blocked, held=Number(b.heldCount??workspace.waiting?.length)||0;
    const excluded=(workspace.excluded||[]).length, suppressed=Number(b.suppressedCount)||0;
    const current=[],previous=[],invalid=[],edited=[];
    const older=new Set(workspace.older||[]);
    for(const x of detail.messages){
      const person={name:x.recipientName,email:x.recipientEmail,company:x.companyName,
        reason:x.validation?.errors?.map(e=>e.message||e.code||String(e)).join(", ")};
      if(x.validation?.errors?.length)invalid.push(person);
      else if(older.has(String(person.email).toLowerCase()))previous.push(person);
      else current.push(person);
      if(x.bodyOverridden||x.subjectOverridden)edited.push(person);
    }
    function inspect(node,rows,label){
      if(!rows.length)return;
      const button=document.createElement("button");
      button.type="button";
      button.className="inspect-count";
      button.setAttribute("aria-label","Review "+rows.length+" "+label);
      button.append(...node.childNodes);
      button.onclick=()=>recipientGroup(rows.length+" "+label,rows);
      node.append(button);
    }
    grid.classList.add("mail-desktop");
    document.getElementById("emailTitle").textContent="Prepare email";
    {
      const totals=document.createElement("div");
      totals.className="paper-counts";
      for(const [label,rows,n] of [[previous.length?"current":"ready",current,current.length],
        ["older",previous,previous.length],["held",workspace.waiting||[],held],["blocked",invalid,blocked],
        ["excluded",workspace.excluded||[],excluded],["suppressed",[],suppressed]]){
        if(!n)continue;
        const part=document.createElement(rows===current?"b":"span");
        part.textContent=n+" "+label;
        if(n===rows.length)inspect(part,rows,label);
        totals.append(part);
      }
      totals.append((count+held+excluded+suppressed)+" total");
      (workspace.stage===2?footer:next).prepend(totals);
    }
    if(workspace.stage===0){
      const common=grid.querySelector(".email-common");
      mailPaper(common,b.graphMailbox||catalog?.connection?.mailbox,title,"emailCommonSubject","emailCommonBody",
        (b.attachmentSummary||[]).map(x=>x.name),previewWithImages(m.signatureHtml||"",m.inlineImages,b.templateId));
      return;
    }
    if(workspace.stage===1){
      next.lastElementChild.insertAdjacentHTML("beforebegin",'<button type="button" data-return="0" class="paper-back">Back</button>');
      const jump=sidebar.querySelector(".email-jump");
      search.insertAdjacentHTML("afterbegin",`<div class="mail-heading"><h3>Recipients</h3><div>
        <button type="button" aria-label="Previous recipient">↑</button> <button type="button" aria-label="Next recipient">↓</button></div></div>
        <small>${esc(title)}</small>`);
      search.querySelector("input[type=search]").placeholder="Find a recipient or firm";
      const toggle=search.querySelector("label");
      toggle.lastChild.textContent=" Edited "+own;
      toggle.insertAdjacentHTML("beforebegin",`<button type="button" class="paper-all">All ${count}</button>`);
      search.querySelector(".paper-all").onclick=()=>{if(workspace.edited)toggle.querySelector("input").click();};
      search.querySelectorAll(".mail-heading button").forEach((button,i)=>button.onclick=()=>
        sidebar.dispatchEvent(new KeyboardEvent("keydown",{key:i?"ArrowDown":"ArrowUp"})));
      jump.querySelectorAll("li").forEach((li,i)=>{
        const x=detail.messages[i], pick=li.querySelector("[data-email=pick]");
        pick.dataset.initials=(x.recipientName||x.recipientEmail).trim().split(/\s+/).map(p=>p[0]).filter(Boolean).slice(0,2).join("").toUpperCase();
        pick.title=pick.querySelector("small").textContent;
        pick.querySelector("small").textContent=x.companyName||x.recipientEmail;
        if(["editing","ready"].includes(x.state)){
          const tag=pick.querySelector("em");
          if(x.subjectOverridden||x.bodyOverridden){tag.textContent="Edited";tag.classList.add("edited-tag");}
          else tag.hidden=true;
        }
      });
      jump.insertAdjacentHTML("afterend",`<div class="paper-position">${cursor+1} of ${count}<span>↑ ↓ to browse</span></div>`);
      const heading=individual.querySelector("h3");
      heading.textContent="Individual email";
      individual.querySelector(".email-rich-toolbar").insertAdjacentHTML("beforeend",`<small class="editing-who">Editing only ${esc(m.recipientName||m.recipientEmail)}</small>`);
      const reset=individual.querySelector('[data-email="reset-one"]');
      if(reset){heading.after(reset);individual.querySelector(".email-override").remove();}
      else heading.insertAdjacentHTML("afterend","<small>Using shared message</small>");
      individual.querySelector(".email-label").hidden=true;
      const signature=individual.querySelector(".mail-signature");
      const html=signature.innerHTML;
      signature.remove();
      individual.querySelector(".mail-files").remove();
      mailPaper(individual,b.graphMailbox||catalog?.connection?.mailbox,[m.recipientName,m.recipientEmail].filter(Boolean).join("  ·  "),
        "emailOneSubject","emailOneBody",(m.attachments||[]).map(x=>x.name),html);
      placeTeammates(individual,m,b);
      const preview=editor.querySelector(".email-preview");
      const exact=document.createElement("details");
      exact.className="paper-exact";
      exact.innerHTML="<summary>Final preview and delivery details</summary>";
      individual.after(exact);exact.append(preview);
      return;
    }
    const summary=editor.querySelector(".send-summary"), schedule=footer.querySelector(".email-schedule");
    const review=document.createElement("aside");
    review.className="paper-review-panel";
    grid.prepend(review);
    review.innerHTML=`<h3>Review batch</h3><div class="paper-card"><strong>${esc(title)}</strong>
      <small>${esc(b.templateName||b.commonSubject||b.name)} · ${esc(b.graphMailbox||catalog?.connection?.mailbox)}</small>
      <div class="paper-totals"><div><b>${ready}</b>Ready</div><div><b>${held}</b>Held</div><div><b>${own}</b>Edited</div>
      <div><b>${(b.attachmentSummary||[]).length}</b>Materials</div></div></div>
      <h3>Send through Advisor Map</h3>`;
    const cells=review.querySelectorAll(".paper-totals div");
    inspect(cells[0],current.concat(previous),"ready");
    if(held===workspace.waiting?.length)inspect(cells[1],workspace.waiting,"held");
    inspect(cells[2],edited,"edited");
    review.append(schedule,footer.querySelector(".email-other"));
    review.insertAdjacentHTML("beforeend",'<div class="paper-card"><strong>Before approval</strong><small>Check recipients, attachments and daily limits before approving.</small></div>');
    editor.prepend(editor.querySelector("#emailDeliveryPlan"));
    editor.insertAdjacentHTML("afterbegin",'<h3>Estimated sending schedule</h3>');
    summary.querySelector("h3").textContent="Recipients and materials";
    summary.querySelector(".email-fine").textContent="Held and excluded contacts won’t receive this send.";
    summary.querySelectorAll("p")[1].textContent=title+" · From "+(b.graphMailbox||catalog?.connection?.mailbox||"");
    summary.querySelector("p").textContent=ready+" ready · "+held+" waiting for materials · "+blocked+" blocked";
    if(held&&workspace.waiting?.length)summary.insertAdjacentHTML("beforeend",`<details><summary>Review ${held} held for materials</summary>
      ${workspace.waiting.map(x=>`<p>${esc(x.name||x.email)} · ${esc(channelLabel(x.channel))}</p>`).join("")}</details>`);
    if(excluded)summary.insertAdjacentHTML("beforeend",`<details><summary>${excluded} need contact review</summary>
      ${workspace.excluded.map(x=>`<p>${esc(x.name||x.email||x.crd)} · ${esc(x.reason||x.reasonCode||"Verify contact")}</p>`).join("")}</details>`);
    for(const n of sidebar.querySelectorAll(".email-suppressed"))summary.append(n);
    summary.insertAdjacentHTML("beforeend",'<button class="paper-link" type="button" data-stage="1">← Check individual messages</button>');
    const reason=footer.querySelector("#emailSendoff"), status=footer.querySelector(".email-footer-status");
    if(reason){
      const notice=status.querySelector("#emailNotice");
      if(reason.textContent&&notice.textContent===reason.textContent)notice.textContent="";
      status.append(reason);
    }
    footer.lastElementChild.insertAdjacentHTML("afterbegin",'<button type="button" class="paper-back" data-return="1">Back</button>');
  }

  let fieldReviewId="",fieldPagerObserver;
  function fieldEmailSteps(b){
    const body=document.getElementById("emailBody"),footer=body.querySelector(".email-footer");
    const review=fieldReviewId===b.id;
    body.querySelector(".email-grid").dataset.fieldEmail=review?"review":"personalize";
    body.insertAdjacentHTML("afterbegin",stages(review?2:1));
    const action=document.createElement("button");
    action.type="button";
    action.className="ask-btn field-step"+(review?"":" primary");
    action.textContent=review?"Back to Personalize":"Review & send →";
    action.onmousedown=e=>e.preventDefault();
    action.onclick=async()=>{
      if(commonDirty())return notice("Apply your shared edits before continuing.",true);
      if(!await saveOne()||detail?.batch?.id!==b.id)return;
      fieldReviewId=review?"":b.id;
      body.scrollTop=0;
      body.querySelector(".email-editor").scrollTop=0;
      composerView();
    };
    footer.prepend(action);
  }

  let workspace={};
  function messageWorkspace(b,m,locked,listScroll){
    const root=document.getElementById("emailBody"), grid=root.querySelector(".email-grid");
    if(locked || !grid) return;
    if(document.body.classList.contains("field-app")){
      if(!b.parentBatchId && m.signatureHtml)grid.querySelector(".email-individual").insertAdjacentHTML("beforeend",
        '<div class="mail-signature">'+previewWithImages(m.signatureHtml,m.inlineImages,b.templateId,b.id,m.id)+'</div>');
      return;
    }
    if(workspace.id!==b.id) workspace={id:b.id,stage:1,query:"",edited:false};
    grid.dataset.stage=workspace.stage;
    grid.insertAdjacentHTML("beforebegin",stages(workspace.stage,true));
    const sidebar=grid.querySelector(".email-list"), jump=sidebar.querySelector(".email-jump");
    jump.open=true;
    jump.insertAdjacentHTML("beforebegin",`<div class="mail-search"><input type="search" placeholder="Find a recipient" aria-label="Find a recipient" value="${esc(workspace.query)}"><label><input type="checkbox" ${workspace.edited?"checked":""}> Edited only</label></div>`);
    const find=sidebar.querySelector('[type="search"]'), edited=sidebar.querySelector('.mail-search [type="checkbox"]');
    const rows=[...jump.querySelectorAll("li")];
    jump.insertAdjacentHTML("beforeend",'<p class="email-fine" hidden>No matching recipients</p>');
    function filter(){
      workspace.query=find.value;workspace.edited=edited.checked;
      rows.forEach((li,i)=>{
        const x=detail.messages[i];
        li.hidden=(workspace.edited && !x.bodyOverridden && !x.subjectOverridden) ||
          ![x.recipientName,x.recipientEmail,x.companyName].join(" ").toLowerCase().includes(find.value.trim().toLowerCase());
      });
      jump.lastElementChild.hidden=rows.some(row=>!row.hidden);
    }
    filter();find.oninput=edited.onchange=filter;
    sidebar.onkeydown=event=>{
      if(!["ArrowDown","ArrowUp"].includes(event.key)) return;
      event.preventDefault();event.stopPropagation();
      const dir=event.key==="ArrowDown"?1:-1;
      let i=rows[cursor].hidden?(dir===1?0:rows.length-1):cursor+dir;
      while(rows[i]?.hidden)i+=dir;
      const target=rows[i]?.querySelector('[data-email="pick"]');
      if(target)target.click();
    };
    const count=detail.messages.length, own=detail.messages.filter(x=>x.bodyOverridden||x.subjectOverridden).length;
    const common=grid.querySelector(".email-common"), individual=grid.querySelector(".email-individual");
    common.querySelector("h3").textContent="Shared message";
    common.insertAdjacentHTML("afterbegin",`<p class="email-fine">Recipients and materials are set for this batch. Applying changes preserves individual edits.</p>`);
    const preview=grid.querySelector(".email-preview");
    individual.insertAdjacentHTML("beforeend",`<div class="mail-signature">${previewWithImages(m.signatureHtml||"",m.inlineImages,b.templateId)}</div>
      <div class="mail-files">${(m.attachments||[]).map(x=>esc(x.name)).join(" · ")||"No attachments"}</div>`);
    preview.insertAdjacentHTML("beforebegin",`<section class="send-summary"><h3>Review &amp; send</h3>
      <p><b>${count}</b> recipients · <b>${own}</b> personalized · <b>${b.heldCount||0}</b> waiting for materials</p>
      <p>${esc(b.sourceListName||b.name)} · From ${esc(b.graphMailbox)}</p>
      <p>${esc((b.attachmentSummary||[]).map(x=>x.name).join(" · ")||"No attachments")}</p>
      ${b.followUpDays?`<p>Follow up after ${Number(b.followUpDays)} days without a reply</p>`:""}
      <p class="email-fine">Select a recipient to check their final message. Sending through Advisor Map requires approval.</p></section>`);
    const footer=root.querySelector(".email-footer");
    footer.insertAdjacentHTML("beforebegin",`<div class="mail-next"><span></span><button type="button" class="ask-btn primary" data-stage="${workspace.stage+1}">${workspace.stage===0?"Personalize":"Review &amp; send"} →</button></div>`);
    const next=root.querySelector(".mail-next");
    if(workspace.stage===0 && /\[\[/.test([detail.approvedText?.subject,detail.approvedText?.bodyText].join(" ")))
      common.querySelector('[data-email="restore-common"]')?.remove();
    root.querySelectorAll('.email-list button').forEach(btn=>btn.onmousedown=e=>e.preventDefault());
    if(workspace.stage!==2) {next.firstChild.append(document.getElementById("emailNotice"));footer.hidden=true;}
    else next.hidden=true;
    desktopBatch(root,grid,b,m,count,own);
    for(const btn of root.querySelectorAll("[data-return]")){
      btn.onmousedown=e=>e.preventDefault();
      btn.onclick=()=>root.querySelector('.mail-steps [data-stage="'+btn.dataset.return+'"]').click();
    }
    for(const btn of root.querySelectorAll("button[data-stage]")){
      btn.onmousedown=e=>e.preventDefault();
      btn.onclick=async()=>{
        if(saving) return notice("Finishing your edit. Try again in a moment.");
        if(commonDirty()) return notice("Apply the shared changes before continuing.",true);
        if(!await saveOne())return;
        workspace.stage=Number(btn.dataset.stage);composerView();
        document.querySelector(".email-editor").scrollTop=0;
      };
    }
    if(workspace.stage===1){
      // Focus before the next key event, even when held arrows outrun animation frames.
      jump.scrollTop=listScroll;
      const active=rows[cursor];
      const target=active.hidden?find:active.querySelector('[data-email="pick"]');
      target.focus({preventScroll:true});
      if(!active.hidden){
        const top=active.getBoundingClientRect().top-jump.getBoundingClientRect().top;
        jump.scrollTop+=top<0?top:Math.max(0,top+active.offsetHeight-jump.clientHeight);
      }
    }
  }

  function bounceReviewButton(messages){
    const count=messages.filter(m=>m.bounceKind==="hard").length;
    return count ? `<button type="button" class="ask-btn" data-email="review-bounces">Review ${count} bounced address${count===1?"":"es"}</button>` : "";
  }

  function remainingAction(b){
    if(b.replacementBatchId) return `<button type="button" class="ask-btn" data-email="open-batch" data-id="${esc(b.replacementBatchId)}">Open remaining review</button>`;
    if(b.mode!=="send" || !b.approvedUtc || b.discardedUtc || b.templateTest || b.parentBatchId ||
       !["drafting","sending","paused","canceled"].includes(b.status) || Number(b.sentCount)>=Number(b.recipientCount)) return "";
    return `<button type="button" class="ask-btn" data-email="edit-remaining" data-id="${esc(b.id)}">${b.status==="canceled"?"Prepare remaining emails":"Edit remaining"}</button>`;
  }

  async function editRemaining(button){
    const batchId=button.dataset.id;
    clearTimeout(pollTimer);
    clearInterval(tickTimer);
    button.disabled=true;
    const label=button.textContent;
    button.textContent="Checking remaining…";
    try {
      let result;
      for(let i=0;i<5;i++){
        if(i) await new Promise(resolve=>setTimeout(resolve,1500));
        if(!button.isConnected || shell().hidden) return;
        result=await api("edit_remaining",{batchId});
        if(!result.waiting) break;
      }
      if(!button.isConnected || shell().hidden) return;
      if(result.waiting) global.alert("Sending is paused. An email is still processing. Try Edit remaining again shortly.");
      else if(!result.recipients.length) global.alert("No confirmed unsent recipients remain. Check status in History for uncertain deliveries.");
      else {
        const rows=result.recipients;
        const message=rows.length+" of "+result.originalCount+" messages are available for review. Sent, submitted and uncertain deliveries are excluded. Remove anyone emailed separately."+
          (result.drafts?" Do not send the "+result.drafts+" original Outlook draft(s).":"")+
          (result.sourceList.personalized?" Individual edits carry over only for the same template version.":"")+
          " Check materials and reselect any Cc recipients. Nothing sends until you approve.";
        if(confirm(message)){
          rows.sourceList=result.sourceList;
          return await open(rows);
        }
      }
    } catch(error) {
      if(!button.isConnected || shell().hidden) return;
      global.alert(error.message+" Check the batch status before continuing.");
    } finally {
      button.disabled=false;
      button.textContent=label;
      refreshBatchAlerts();
    }
    await openBatchById(batchId,true);
  }

  function pauseSummary(batch,messages){
    const submitted=messages.filter(m=>["sent","submitted"].includes(m.state)).length;
    const reason=batch.pauseReason==="manual" ? "Paused manually." : batch.warningMessage||"Review the remaining recipients before resuming.";
    return `<strong class="batch-paused" role="status">Sending paused · ${submitted} of ${messages.length} submitted</strong>${esc(reason)}`;
  }

  function composerView() {
    reviewOpen = false;
    if (detail?.batch?.status === "building" && detail.batch.retrySourceBatchId) {
      clearTimeout(pollTimer); clearInterval(tickTimer);
      document.getElementById("emailTitle").textContent = "Retry preparation incomplete";
      document.getElementById("emailBody").innerHTML = '<p>No send has been authorized. Finish preparation to review the messages and choose a new delivery plan.</p><button type="button" class="ask-btn" data-email="review-prepare-finish">Finish retry preparation</button>';
      return;
    }
    if (!detail || !detail.messages || !detail.messages.length) return;
    // The countdown has to stop here too. Cancelling inside the send window
    // ended the batch but left the ticker running, so the screen went on
    // promising a send that had already been called off.
    if (DONE.includes(detail.batch.status) && !forceDetail) {
      clearTimeout(pollTimer); clearInterval(tickTimer); return doneView();
    }
    cursor = Math.max(0, Math.min(cursor, detail.messages.length - 1));
    const b = detail.batch, m = detail.messages[cursor], locked = !["editing", "invalid"].includes(b.status);
    if (b.templateTest) sendTiming="now";
    const persistedPlan = storedCapacityPlan(b);
    if (locked && persistedPlan) deliveryPlan = persistedPlan;
    const errors = m.validation && m.validation.errors || [], warnings = m.validation && m.validation.warnings || [];
    const attachments = m.attachments || [];
    ensureScheduleDefaults();
    const schedule = scheduleCheck(b);
    const minParts = easternParts(new Date());
    const maxDate = new Date(Date.UTC(Number(minParts.year), Number(minParts.month) - 1,
      Number(minParts.day) + 7, 12));
    const scheduleMin = `${minParts.year}-${minParts.month}-${minParts.day}`;
    const scheduleMax = maxDate.toISOString().slice(0, 10);
    const timingProblem = schedule.error || schedule.quarter
      || (sendTiming === "now" ? dailyStartTimeProblem(continuationTime) : "");
    const timingStatus = timingProblem || (sendTiming === "later"
      ? scheduleDisplayText(schedule, true)
      : `Starts as soon as approved. Any later delivery days begin at ${continuationTime} Eastern.`);
    const scheduleHtml = locked ? "" : b.templateTest ? `<p class="email-next">Test to ${esc(b.graphMailbox)} only · No copies or follow-up</p>` : `<fieldset class="email-schedule"><legend>Delivery timing</legend>
      <div class="email-timing-options">
        <label class="${sendTiming === "now" ? "selected" : ""}"><input type="radio" name="emailTiming" value="now"
          ${sendTiming === "now" ? "checked" : ""}><span><b>Start as soon as approved</b>
          <small>Uses the cancellation window, then begins with the earliest available capacity.</small></span></label>
        <label class="${sendTiming === "later" ? "selected" : ""}"><input type="radio" name="emailTiming" value="later"
          ${sendTiming === "later" ? "checked" : ""}><span><b>Schedule the batch</b>
          <small>Choose the first date and the Eastern start time used on every delivery day.</small></span></label>
      </div>
      <div class="email-schedule-fields email-continuation-fields" ${sendTiming === "now" ? "" : "hidden"}>
        <label>Later-day start <input id="emailContinuationTime" type="time" min="07:30" max="19:29"
          step="60" aria-describedby="emailScheduleHelp emailScheduleError" value="${esc(continuationTime)}"></label>
        <small id="emailScheduleHelp">Eastern Time. This time applies only if the batch continues on another weekday.</small>
      </div>
      <div class="email-schedule-fields" ${sendTiming === "later" ? "" : "hidden"}>
        <label>First date <input id="emailScheduleDate" type="date" min="${scheduleMin}" max="${scheduleMax}"
          aria-describedby="emailScheduleHelpLater emailScheduleError" value="${esc(scheduleDate)}"></label>
        <label>Daily start <input id="emailScheduleTime" type="time" min="07:30" max="19:29" step="60"
          aria-describedby="emailScheduleHelpLater emailScheduleError" value="${esc(scheduleTime)}"></label>
        <small id="emailScheduleHelpLater">Eastern Time. The same start time is used on every delivery day; weekends are skipped.</small>
      </div>
      <p id="emailScheduleError" class="${timingProblem ? "bad" : "good"}" role="alert">${esc(timingStatus)}</p>
    </fieldset>`;
    // The poll below re-renders every three seconds while a batch is working.
    // Replacing innerHTML resets scroll, which threw the rep back to the top of
    // a long recipient list mid-read. Keep where they were.
    const sendBlocked = locked ? "" : sendBlockedReason(b);
    const overridden = detail.messages.filter((x) => x.subjectOverridden || x.bodyOverridden).length;
    const takers = detail.messages.length - overridden;
    const lockedNotice = ["held", "needs_review", "schedule_held"].includes(b.status)
      ? "This scheduled batch is held. Review it before choosing a new send time."
      : b.status === "paused" ? "This batch is paused. It will not continue until you resume it."
      : ["drafting", "sending", "scheduled"].includes(b.status)
        ? (b.mode === "send"
          ? "Queued on the server - safe to close this window; sending continues in Microsoft 365."
          : "Draft creation is queued on the server - safe to close this window.")
        : "";
    const supportReference = b.status === "schedule_held" && b.scheduleLastErrorId
      ? ` Support reference: ${b.scheduleLastErrorId}.` : "";
    /* Two different elements scroll, depending on the layout.
     *
     * On a phone .email-grid is display:block and #emailBody is the scroller.
     * On the desktop .email-editor carries overflow:auto and does the
     * scrolling, so restoring #emailBody's scrollTop restored a zero -- which
     * is why stepping to the next recipient jumped to the top of the page on a
     * desktop and behaved correctly on a phone.
     */
    const keepScroll = {
      recipients:document.querySelector('.mail-desktop[data-stage="1"] .email-jump')?.scrollTop||0,
      body: (document.getElementById("emailBody") || {}).scrollTop || 0,
      editor: (document.querySelector(".email-editor") || {}).scrollTop || 0,
    };
    document.getElementById("emailTitle").textContent = b.name || "Email batch";
    document.getElementById("emailBody").innerHTML = `<div class="email-grid">
      <aside class="email-list">${b.suppressedNote
        ? `<p class="email-suppressed">${esc(b.suppressedNote)}</p>` : ""}${b.copiedInsteadNote
        ? `<p class="email-suppressed">${esc(b.copiedInsteadNote)}</p>` : ""}${tallyRow()}${pagerRow()}
        <details class="email-jump"${jumpOpen() ? " open" : ""}><summary>Jump to someone</summary>
        <ol>${detail.messages.map((x, i) => {
          const over = x.subjectOverridden || x.bodyOverridden;
          return `<li class="${i === cursor ? "on" : ""}">
          <button type="button" data-email="pick" data-index="${i}">
            <span>${esc(x.recipientName || x.recipientEmail)}</span>
            <small>${esc(x.recipientEmail)} &middot; ${esc(identityLabel(x))}</small>
            <em class="state-${esc(x.state)}">${esc(messageLabel(x))}${
              over ? ` &middot; own wording` : ""}</em></button>
          ${!locked && detail.messages.length > 1
            ? `<button type="button" class="email-row-drop" data-email="drop-recipient"
                 data-id="${esc(x.id)}" data-name="${esc(x.recipientName || x.recipientEmail)}"
                 title="Remove ${esc(x.recipientName || x.recipientEmail)} from this batch"
                 aria-label="Remove ${esc(x.recipientName || x.recipientEmail)}">&times;</button>` : ""}
          </li>`;
        }).join("")}</ol></details></aside>
      <main class="email-editor">
        ${b.parentBatchId ? `<nav class="email-followup-tools" aria-label="Follow-up options">
          <button type="button" class="ask-btn ghost" data-email="follow-up-options" data-id="${esc(b.parentBatchId)}">Follow-up options</button>
          ${!locked && !b.mode && !b.approvedUtc ? `<button type="button" class="ask-btn ghost" data-email="follow-up-discard" data-id="${esc(b.id)}" data-parent="${esc(b.parentBatchId)}">Discard draft</button>` : ""}
        </nav>` : ""}
        <section class="email-common"><div class="email-section-head">
          <div><p class="eyebrow">Step 1 &middot; edit all</p><h3>Common template</h3></div>
          ${locked ? "" : `<div class="email-head-acts">
            <button type="button" class="email-small ghost" data-email="restore-common" ${b.parentBatchId ? "hidden" : ""}
              title="Replace the common text with the approved template wording">Restore approved</button>
            <button type="button" class="email-small" id="emailApply" data-email="save-common">Apply to ${
              takers} of ${detail.messages.length}</button></div>`}</div>
          <label class="email-label">${b.parentBatchId ? "Original thread subject (inherited for each recipient)" : "Subject template"}<input id="emailCommonSubject" maxlength="500" value="${esc(b.parentBatchId ? m.subject : b.commonSubject)}" ${b.parentBatchId ? "readonly" : ""} ${locked ? "disabled" : ""}></label>
          <label class="email-label email-grow">Body template<textarea id="emailCommonBody" rows="10" maxlength="50000" ${locked ? "disabled" : ""}>${esc(b.commonBodyText)}</textarea></label>
          <div id="emailCommonLint" class="email-lint"></div>
          <p id="emailApplyState" class="email-applystate" hidden></p>
          <p class="email-applyall" id="emailApplyAll" hidden>
            <button type="button" class="email-small grave" data-email="apply-all"
              >Apply to all ${detail.messages.length}, replacing individual edits</button></p>
          <p class="email-fine">Safe fields: {{first_name}}, {{last_name}}, {{company_name}}, {{sender_name}}, {{sender_title}}.
            ${(detail.templateImages || []).length ? `Charts: ${detail.templateImages.map((i) =>
              `<code>{{image:${esc(i.id)}}}</code>`).join(" ")}.` : ""}
            ${overridden ? `${overridden} email${overridden === 1 ? " keeps its" : "s keep their"} own wording and will not take this change.` : ""}</p></section>
        <section class="email-individual${m.subjectOverridden || m.bodyOverridden ? " overridden" : ""}">
          <div class="email-section-head">
            <div><p class="eyebrow">Step 2 &middot; edit one &middot; ${cursor + 1} of ${detail.messages.length}</p>
            <h3>${esc(m.recipientName || m.recipientEmail)}</h3>
            <p class="email-fine">${esc(identityLabel(m))}</p></div>
            ${locked ? "" : `<span id="emailSaveState" role="status" class="email-savestate good">Saved</span>`}</div>
          ${m.subjectOverridden || m.bodyOverridden ? `<p class="email-override">
            <b>This email keeps its own wording.</b> Changes to the shared message are
            not applied to it.${locked ? "" : ` <button type="button" class="email-small ghost"
              data-email="reset-one">Revert to shared message</button>`}</p>` : ""}
          <label class="email-label">To<input value="${esc(m.recipientEmail)}" disabled></label>
          ${teammatePicker(m, b, locked)}
          <label class="email-label">Final subject<input id="emailOneSubject" maxlength="500" value="${esc(m.subject)}" ${b.parentBatchId ? "readonly" : ""} ${locked ? "disabled" : ""}></label>
          <label class="email-label email-grow">Final body<textarea id="emailOneBody" rows="12" maxlength="50000" ${locked ? "disabled" : ""}>${esc(m.bodyText)}</textarea></label>
          <div class="email-checks">${errors.map((v) => `<p class="bad">&#9888; ${esc(v.message)}</p>`).join("")}${warnings.map((v) => `<p>&#9432; ${esc(v.message)}</p>`).join("")}</div>
          ${m.bounceKind === "hard" ? `<div class="email-failure">
            <p class="email-failure-head">&#9888; This address bounced</p>
            <p class="email-failure-why">${esc(m.recipientEmail)} was permanently rejected by the
              recipient's mail server${m.bounceReason ? ` (${esc(m.bounceReason)})` : ""}.
              It is now suppressed and will be excluded from future batches.</p>
          </div>` : ""}
          ${m.failureMessage ? `<div class="email-failure">
            <p class="email-failure-head">&#9888; This message needs review</p>
            <p class="email-failure-why">${esc(m.failureMessage)}</p>
            ${m.failureCode ? `<p class="email-fine">Code: <code>${esc(m.failureCode)}</code>${
              m.graphRequestId ? ` &middot; Microsoft request id <code>${esc(m.graphRequestId)}</code>` : ""}</p>` : ""}
          </div>` : ""}
        </section>
        <section class="email-preview"><div class="email-section-head">
          <div><p class="eyebrow">Step 3 &middot; check</p><h3>Exactly what they receive</h3></div></div><div class="email-envelope"><p><b>From:</b> ${esc(b.graphMailbox)}</p><p><b>To:</b> ${esc(m.recipientEmail)}</p>${(m.cc || []).length
            ? `<p><b>Cc:</b> ${(m.cc || []).map((a) => `${esc(a)}<span class="env-note">${
                esc(ccReason(a, m, b))}</span>`).join(", ")}</p>` : ""}${(m.bcc || []).length
            ? `<p><b>Bcc:</b> ${(m.bcc || []).map((a) => `${esc(a)}<span class="env-note">${
                esc(bccReason(a, b))}</span>`).join(", ")}</p>` : ""}
          <p><b>Subject:</b> ${esc(m.subject)}</p><p><b>Attachments:</b> ${attachments.length ? attachments.map((a) => `${esc(a.name)} (${bytes(a.size)})`).join(", ") : "None"}</p></div>
          <div class="email-rendered">${previewWithImages((m.bodyHtml || "") + (m.signatureHtml || ""), m.inlineImages, b.templateId,b.id,m.id)}
          ${b.parentBatchId ? originalEmailHtml((detail.originals || []).find((o) => o.graphMessageId === m.followUpOfGraphId), b.graphMailbox) : ""}</div></section>
        <aside id="emailDeliveryPlan" class="email-plan${deliveryPlan && deliveryPlan.fit === false ? " cannot-fit" : ""}">
          ${capacityPlanCardHtml(deliveryPlan, b, locked)}</aside>
      </main></div>
      <footer class="email-footer">${scheduleHtml}<p class="email-footer-status">
        ${b.status==="paused"?pauseSummary(b,detail.messages):""}
        ${b.domainWarning?`<span class="batch-paused">${esc(b.domainWarning)}</span>`:""}
        <span id="emailCapacityCompact">${esc(compactCapacityPlan(deliveryPlan))}</span>
        <span id="emailNotice" class="email-notice${sendBlocked ? " bad" : ""}">${esc(((!locked && sendBlocked) ? sendBlocked
          : b.status==="paused" ? "" : (b.warningMessage || (locked ? lockedNotice : ""))) + supportReference)}</span></p><div>
        ${b.status === "completed" && b.mode === "send" && !b.parentBatchId && !b.followUpSentUtc
          ? `<button type="button" class="ask-btn" data-email="follow-up-open" data-id="${esc(b.id)}">Follow up on no reply</button>` : ""}
        ${b.status === "action_required" ? `<button type="button" class="ask-btn" data-email="connect">Reconnect Microsoft 365</button>` : ""}
        ${locked ? bounceReviewButton(detail.messages) : ""}
        ${locked ? `<button type="button" class="ask-btn" data-email="review-safety">Check status &amp; retry</button>` : ""}
        ${["held", "needs_review", "schedule_held"].includes(b.status) ? `<button type="button" class="ask-btn primary" data-email="review-reschedule">Review &amp; reschedule</button>` : ""}
        ${locked ? remainingAction(b) : ""}
        ${locked && b.mode === "send" && ["drafting","sending","paused"].includes(b.status) ? `<button type="button" class="ask-btn" data-email="pause">${b.status === "paused" ? "Resume remaining" : "Pause remaining"}</button>` : ""}
        ${locked && !["completed", "canceled", "drafts_ready"].includes(b.status) ? `<button type="button" class="ask-btn ghost" data-email="cancel">Cancel remaining</button>` : ""}
        ${locked ? "" : `<button type="button" class="ask-btn primary" data-email="approve-send"
            ${sendBlocked ? "disabled" : ""} title="${esc(sendBlocked)}">${approvalButtonLabel(deliveryPlan)}</button>
          <span id="emailSendoff" class="email-sendoff" ${sendBlocked ? "" : "hidden"}>${esc(sendBlocked)}</span>
          <details class="email-other">
            <summary class="ask-btn email-other-trigger" aria-label="Other sending options" title="Other sending options">More delivery options</summary>
            <div class="email-other-menu">
              <button type="button" class="ask-btn" data-email="approve-drafts">Create Outlook drafts</button>
              <p>Nothing is sent. You send the drafts manually from Outlook.</p>
            </div>
          </details>`}
      </div></footer>`;
    // requestAnimationFrame, not a straight assignment: immediately after
    // innerHTML the new content has no layout yet, so scrollTop is clamped to
    // whatever height exists at that instant -- usually zero. That is why
    // stepping to the next recipient jumped back to the top.
    requestAnimationFrame(() => {
      const b2 = document.getElementById("emailBody");
      const e2 = document.querySelector(".email-editor");
      if (b2 && keepScroll.body) b2.scrollTop = keepScroll.body;
      if (e2 && keepScroll.editor) e2.scrollTop = keepScroll.editor;
    });
    wireRichEditor("emailCommonBody", b.commonBodyRichHtml);
    wireRichEditor("emailOneBody", m.bodyRichHtml);
    for(const id of ["emailOneBodyEditor","emailCommonBodyEditor"])
      illustrate(document.getElementById(id),b.templateId,m.inlineImages,b.id,m.id);
    messageWorkspace(b,m,locked,keepScroll.recipients);
    fieldPagerObserver?.disconnect();
    if(!locked&&document.body.classList.contains("field-app")){
      fieldEmailSteps(b);
      const individual=document.querySelector("#emailBody .email-individual");
      const original=individual.querySelector(".email-label");
      individual.querySelector(".eyebrow")?.remove();
      const recipient=document.createElement("div");
      recipient.className="field-recipient";
      const grid=individual.closest(".email-grid"),pager=grid.querySelector(".email-pager");
      const who=pager.querySelector(".email-pager-who");
      const identity=who.querySelector("small");
      identity.classList.add("email-fine");
      const statusRow=individual.querySelector(".email-section-head");
      statusRow.classList.add("field-recipient-status");
      statusRow.firstElementChild.replaceWith(identity);
      identity.title=identity.textContent;
      who.title=[m.recipientName,m.recipientEmail].filter(Boolean).join(" / ");
      if(m.recipientName)who.querySelector("b").insertAdjacentHTML("afterend",
        `<small class="email-pager-address">${esc(m.recipientEmail)}</small>`);
      for(const arrow of pager.querySelectorAll("[data-by]")){
        const path=arrow.dataset.by==="-1"?"M15 5l-7 7 7 7":"M9 5l7 7-7 7";
        arrow.innerHTML=`<svg aria-hidden="true" width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
      }
      const remove=pager.querySelector(".email-drop");
      if(remove){
        remove.textContent="Remove";
        remove.title="Remove this recipient from the batch";
        statusRow.append(remove);
      }
      grid.prepend(pager);
      fieldPagerObserver=new ResizeObserver(()=>grid.style.setProperty("--recipient-height",pager.offsetHeight+"px"));
      fieldPagerObserver.observe(pager);
      original.replaceWith(recipient);
      const override=individual.querySelector(".email-override");
      if(override){
        const reset=override.querySelector("button");
        override.textContent="Personalized";
        if(reset)override.append(reset);
      }else if(detail.messages.some(x=>x.subjectOverridden||x.bodyOverridden)){
        recipient.before(Object.assign(document.createElement("p"),{className:"email-override",textContent:"Shared message"}));
      }
      placeTeammates(individual,m,b);
      const common=individual.previousElementSibling;
      if(common?.matches(".email-common")){
        const fold=document.createElement("details");
        fold.className="field-common";
        fold.innerHTML="<summary>Edit shared message</summary>";
        common.before(fold);fold.append(common);
      }
    }
    const individualHost=document.querySelector("#emailBody .email-individual");
    if(individualHost && !b.parentBatchId && detail.messages.some(row=>row.commentaryReason)){
      const hostAnchor=individualHost.querySelector(".field-recipient") || individualHost.querySelector(".mate-associate") || individualHost.querySelector(".paper-cc");
      const bar=document.createElement("div");
      bar.className="ubs-bar";
      if(hostAnchor)hostAnchor.after(bar);else individualHost.prepend(bar);
      if(!m.commentaryReason){
        const files=m.attachments?.map(d=>d.name).join(", ")||"No attachments";
        bar.innerHTML='<span>Materials<small>'+esc(files)+'</small></span>';
        bar.title=files;
      }else{
      const section=document.createElement("label");
      section.className="ubs-line";
      const current=m.materialStrategies?.length===1?m.materialStrategies[0]:"both";
      section.innerHTML='<span>Materials<small>'+esc(m.commentaryReason)+'</small></span><select aria-label="Material strategy" '+(locked?"disabled":"")+'>'+commentaryOptions(current,false,m.routing?.limit?.only)+(m.routing?.defaultChoice && m.commentaryReason==="Selected for this recipient" ? '<option value="default">Batch default</option>':'')+'</select>';
      bar.title=m.commentaryReason;
      section.querySelector("select").title=(m.attachments||[]).map(d=>d.name).join(", ");
      bar.append(section);
      section.onchange=async e=>{
        e.stopPropagation();
        const control=e.target, choice=control.value, id=b.id;
        control.disabled=true;
        try{
          if(saving || (dirty && !(await saveOne(false))))throw Error("Finish saving the message before changing attachments.");
          if(detail?.batch?.id!==id||!control.isConnected)return;
          const result=await api("update_message",{batchId:id,messageId:m.id,ubsChoice:choice});
          if(detail?.batch?.id===id){detail=result;composerView();}
        }catch(error){control.value=current;notice(error.message,true);}
        finally{control.disabled=locked;}
      };
      }
    }
    if(individualHost && (document.body.classList.contains("field-app") || (individualHost.querySelector(".ubs-bar") && workspace?.stage===1))){
      const host=document.getElementById("emailBody"),editor=individualHost.closest(".email-editor");
      host.style.overflowAnchor="none";
      host.scrollTop=keepScroll.body;
      if(editor){editor.style.overflowAnchor="none";editor.scrollTop=keepScroll.editor;}
    }
    wireAutoSave();
    if(document.querySelector(".email-grid")?.dataset.stage!=="0") markOpened();
    wireCommonApply();
    wireCommonLint();
    wireSwipe();
    announceSwipe();
    startCountdown();
    schedulePoll();
    if (!locked && !deliveryPlanLoading) scheduleCapacityPlanRefresh(0);
  }

  // Which side the last swipe came from, consumed once by announceSwipe(). Null
  // for every other kind of navigation -- tapping the arrows or picking from the
  // jump list is already an explicit act and needs no confirmation of itself.
  let swipeFrom = null;

  function announceSwipe() {
    if (!swipeFrom) return;
    const side = swipeFrom; swipeFrom = null;
    const host = document.getElementById("emailBody");
    const m = detail.messages[cursor];
    if (!host) return;
    host.classList.remove("email-swipe-left", "email-swipe-right");
    // Forces a reflow so the animation restarts on a repeat swipe in the same
    // direction; without it the class is already present and nothing replays.
    void host.offsetWidth;
    host.classList.add(`email-swipe-${side}`);
    const toast = document.createElement("div");
    toast.className = "email-swipe-toast";
    toast.setAttribute("role", "status");          // announced by VoiceOver too
    toast.innerHTML = `${esc(m.recipientName || m.recipientEmail)}`
      + `<small>${cursor + 1} of ${detail.messages.length}</small>`;
    host.appendChild(toast);
    setTimeout(() => toast.remove(), 1000);
  }

  // Desktop opens the list; a phone does not. On a wide screen it is a sidebar
  // that costs nothing and saves a click. On a phone it is a full-height list
  // pushing the actual editor below the fold, which is what it was collapsed
  // for in the first place.
  function jumpOpen() {
    return global.matchMedia && global.matchMedia("(min-width: 761px)").matches;
  }

  // While a send is inside its cancellation window the batch is simply "working"
  // on screen, which is the moment a rep most needs to know they can still stop
  // it. Count it down visibly, once a second, updating only the banner text so
  // the rest of the view does not flicker.
  function startCountdown() {
    clearInterval(tickTimer);
    const until = detail && detail.batch && detail.batch.sendNotBeforeUtc;
    if (!until || detail.batch.status==="paused") return;
    const target = new Date(until).getTime();
    if (!target || target <= Date.now()) return;
    if (!document.getElementById("emailNotice")) return;
    const paint = () => {
      // Re-read the element each tick. Holding the original reference kept the
      // ticker writing into a node that had been replaced, so a cancelled batch
      // still looked like it was counting down to a send.
      const host = document.getElementById("emailNotice");
      if (!host || !detail || !detail.batch.sendNotBeforeUtc) { clearInterval(tickTimer); return; }
      const left = Math.ceil((target - Date.now()) / 1000);
      if (left <= 0) {
        clearInterval(tickTimer);
        host.innerHTML = `<span class="email-countdown gone">Sending now — the window has closed.</span>`;
        return;
      }
      host.innerHTML = `<span class="email-countdown"><b>${left}s</b> to cancel before
        ${detail.batch.recipientCount} email${detail.batch.recipientCount === 1 ? "" : "s"} send.
        Use <b>Cancel remaining</b> below to stop. The batch is stored on the server;
        you may close this window and sending will continue.</span>`;
    };
    paint();
    tickTimer = setInterval(paint, 1000);
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (!detail || ["editing", "invalid", "drafts_ready", "completed", "partial_failure", "canceled", "action_required"].includes(detail.batch.status)) return;
    pollTimer = setTimeout(async () => {
      const expected=detail;
      if(!expected||shell().hidden)return;
      try {
        const result = await api(`batch&id=${encodeURIComponent(expected.batch.id)}`, null, "GET");
        if (reviewOpen || detail!==expected || shell().hidden || !document.querySelector("#emailBody .email-grid")
            || document.querySelector('#emailBody [data-email="edit-remaining"]:disabled')) return;
        const paused=result.batch.status==="paused";
        if(paused && expected.batch.status==="paused" && result.batch.etag && result.batch.etag===expected.batch.etag){
          schedulePoll();return;
        }
        detail = result; composerView();
        if(paused!==(expected.batch.status==="paused"))refreshBatchAlerts();
      }
      catch { schedulePoll(); }
    }, 3000);
  }

  async function open(selected, {onClose=null}={}) {
    if (preparationWriting) return;
    returnToLists=onClose;
    returnToHistory=null;
    sourceList = selected && selected.sourceList || null;
    materialReviewSnapshot = "";
    excluded = new Set(); openDomain = null;
    clearTimeout(deliveryPlanTimer);
    deliveryPlanSequence += 1;
    deliveryPlan = null; deliveryPlanKey = ""; deliveryPlanError = ""; deliveryPlanLoading = false;
    /* A WHITELIST, and it silently ate a feature.
     *
     * This rebuilds each recipient into a known shape rather than forwarding
     * whatever the caller handed over -- right instinct, since the map's row
     * objects carry plenty the emailer has no business posting. But teammates
     * and teammatesFull were never added to it, so the per-message "copy
     * someone on their team" picker had nothing to offer: the map computed all
     * eleven of Regina Stuzin's teammates, and three lines later they were
     * gone.
     *
     * The picker hides itself when the list is empty, so the feature simply
     * never appeared and nothing anywhere reported a problem.
     *
     * Same failure as the Graph field whitelist in email-store.js: a hand-kept
     * list of names, in a language with no compiler to notice the omission.
     * Anything added to AdvisorEmailData has to be added HERE too.
     */
    // Existing saved queues can predate the UI-level review guard. Refuse those
    // snapshots here; the server independently resolves every remaining CRD.
    const selectionSummary = selected && selected.eligibilitySummary;
    const reasons = {identity:"Verify the advisor identity and primary email.",
      email:"Missing email address.", stale:"Reopen the list to refresh contact details.",
      "email-changed":"Email changed. Verify the primary address before sending."};
    savedListExclusions = [...(selectionSummary?.excludedContacts || []),
      ...(selected || []).filter((r) => r && r.unconfirmed).map((row) =>
        ({ crd: row.contactId || row.crd, name: row.name, email: row.email, reasonCode: "identity" }))]
      .map(row => ({...row, reason:row.reason || (!row.email && row.reasonCode === "identity"
        ? reasons.email : reasons[row.reasonCode])}));
    recentActChecks=new Map();
    recipients = (selected || []).filter((r) => r && !r.unconfirmed).map((r) => ({ contactId: r.contactId || r.crd || "", name: r.name || "",
      email: r.email || "", firm: r.firm || r.companyName || "", firstName: r.firstName || "", lastName: r.lastName || "",
      unconfirmed: !!r.unconfirmed,
      contactTier: r.contactTier || "",
      contactSource: r.contactSource || "",
      materialStrategies: Array.isArray(r.materialStrategies) ? r.materialStrategies.filter((value) => value === "acv" || value === "lcv") : [],
      identityLabel: r.identityLabel || (global.Dial
        ? global.Dial.identityTierLabel(r.contactTier, r.contactSource) : ""),
      teammates: Array.isArray(r.teammates) ? r.teammates : [],
      teammatesFull: Array.isArray(r.teammatesFull) ? r.teammatesFull : [] }));
    if (!recipients.length && !savedListExclusions.length) return;
    detail = null; cursor = 0; forceDetail = false; clearTimeout(pollTimer); clearInterval(tickTimer);
    const back = shell(); back.hidden = false;
    document.getElementById("emailTitle").textContent = "Prepare email";
    if (!recipients.length) {
      document.getElementById("emailBody").innerHTML = `<div class="email-setup mail-compose">${stages(0)}<div class="mail-columns"><aside class="mail-options"><h3>Recipients &amp; materials</h3>
        <p id="emailNotice" class="email-notice" role="status"></p>
        <div id="emailPreparationReview" class="email-material-review email-preparation-review"></div></div>`;
      showPreparationReview({ selected: savedListExclusions.length, blocked: savedListExclusions, eligible: [], preview: null });
      document.querySelector("#emailPreparationReview h4").focus();
      return;
    }
    document.getElementById("emailBody").innerHTML = `<p class="email-loading">Loading Microsoft 365 email tools…</p>`;
    try { await loadCatalog(); if (!catalog.connection.connected) connectView(); else setupView(); }
    catch (e) { connectView(e.message); }
  }


  /* THE FOLLOW-UP SCREEN.
   *
   * Shows the arithmetic before it shows the compose box, because the number
   * that matters is "22 of 25 never answered" and the rep should see how it was
   * arrived at -- including who came OFF the list and why. A screen that just
   * said "22 recipients" would be asking them to trust a filter they cannot
   * inspect.
   */
  let followUp = null;
  let followUpChild = null;

  function originalEmailHtml(original, senderMail = "") {
    if (!original) return '<p class="email-notice bad">Original message unavailable. Open the original batch before proceeding.</p>';
    const sent = original.sentUtc ? new Date(original.sentUtc) : null;
    const body = previewWithImages((original.bodyHtml
      || `<div class="email-followup-text">${esc(original.bodyText || "Original text unavailable.")}</div>`)
      + (original.signatureHtml || ""), original.inlineImages, original.templateId, original.batchId, original.messageId);
    return `<blockquote class="email-thread-quote" aria-label="Quoted original message">
      <div class="email-thread-header">
        <div><b>From:</b> ${esc(original.senderMail || senderMail)}</div>
        ${sent && Number.isFinite(sent.getTime()) ? `<div><b>Sent:</b> ${esc(sent.toLocaleString())}</div>` : ""}
        <div><b>To:</b> ${esc(original.name || original.email || "")}${original.name && original.email ? ` &lt;${esc(original.email)}&gt;` : ""}</div>
        <div><b>Subject:</b> ${esc(original.subject || "(Subject unavailable)")}</div>
      </div>
      <div class="email-thread-body">${body}</div>
    </blockquote>`;
  }


  async function openFollowUp(batchId){
    materialReviewSnapshot = "";
    clearTimeout(pollTimer); clearInterval(tickTimer);
    clearTimeout(deliveryPlanTimer);
    const back = shell(); back.hidden = false;
    document.getElementById("emailTitle").textContent = "Follow up";
    document.getElementById("emailBody").innerHTML = `<p class="email-loading">Working out who never replied…</p>`;
    try {
      await loadCatalog();
      followUp = await api(`follow_up_candidates&id=${encodeURIComponent(batchId)}`, null, "GET");
      followUpChild = followUp.followUpBatchId
        ? (await api(`batch&id=${encodeURIComponent(followUp.followUpBatchId)}`, null, "GET")).batch : null;
      followUpView();
    } catch (e) { document.getElementById("emailBody").innerHTML =
      `<p class="email-notice bad">${esc(e.message)}</p>`; }
  }

  function followUpView(){
    const f = followUp, existingChild = followUpChild, rows = f.originalMessages || [];
    const currentDocs = seriesPicker().filter(materialSendable);
    const families = [...new Map(currentDocs.filter((doc) => doc.familyId)
      .map((doc) => [doc.familyId, doc.familyName || doc.name])).entries()]
      .sort((a, b) => a[1].localeCompare(b[1]));
    const standalone = currentDocs.filter((doc) => !doc.familyId)
      .sort((a, b) => a.name.localeCompare(b.name));
    const child = existingChild?.status === "canceled" && !existingChild.mode && !existingChild.approvedUtc
      ? null : existingChild;
    const b = { id: f.batchId, templateName: f.templateName, name: f.batchName,
      sourceListName: f.sourceListName, sourceRecipientName: f.sourceRecipientName,
      recipientCount: rows.length, commonSubject: rows[0]?.subject || "", status: "completed", sentCount: f.counts.sent };
    const canDiscard = child && ["editing", "invalid"].includes(child.status) && !child.mode && !child.approvedUtc;
    document.getElementById("emailTitle").textContent = "Follow up";
    document.getElementById("emailBody").innerHTML = `<div class="email-setup email-followup">
      <p class="email-history-heading"><span class="email-history-chip sent">SENT</span><b>${esc(f.templateName || f.batchName || "Email batch")}</b></p>
      ${batchSummaryHtml(b, rows)}
      <p><b>${f.counts.remaining}</b> eligible for follow-up.
        ${f.counts.replied} replied, ${f.counts.bounced} bounced, ${f.counts.suppressed} opted out.</p>
      <p class="email-fine">Only eligible non-responders are prepared. Replies and opt-outs are checked again before sending.</p>
      ${child ? `<p>Follow-up: ${esc(historyState(child))}</p>
        <button type="button" class="ask-btn primary" data-email="open-batch" data-id="${esc(child.id)}">Open follow-up</button>
        ${canDiscard ? `<div class="email-followup-tools">
          <button type="button" class="ask-btn" data-email="follow-up-discard" data-restart="1">Change attachment choice</button>
          <button type="button" class="ask-btn ghost" data-email="follow-up-discard">Discard follow-up draft</button>
          <p class="email-fine">Changing attachments starts a new draft. You will confirm before any draft edits are discarded.</p>
        </div>` : ""}`
        : `<fieldset class="email-docs"><legend>Attachments for this follow-up</legend>
          <label class="email-check"><input type="checkbox" id="followUpAttach"><span>Reattach the exact original PDFs</span></label>
          <p class="email-fine">Off by default. The original files remain in the quoted thread, even if a newer edition is now available. Reattaching never replaces Q2 with Q3.</p>
          <details class="email-followup-materials"><summary>Add currently approved material</summary>
            <p class="email-fine">Choose a series to route the current client-group version to each recipient, or an individual PDF to attach to everyone. Exact choices appear in Step 3 before approval. For Raymond James, saved ACV/LCV strategy evidence is reused when available; otherwise the existing LCV default applies.</p>
            ${families.length ? `<div class="email-followup-doc-list"><b>Material series</b>${families.map(([id, name]) =>
              `<label><input type="checkbox" class="follow-up-family" value="${esc(id)}"> <span>${esc(name)}</span></label>`).join("")}</div>` : ""}
            ${standalone.length ? `<div class="email-followup-doc-list"><b>Individual PDFs</b>${standalone.map((doc) =>
              `<label><input type="checkbox" class="follow-up-document" value="${esc(doc.id)}"> <span>${esc(doc.name)}</span><small>${bytes(doc.size)}</small></label>`).join("")}</div>` : ""}
            ${!families.length && !standalone.length ? '<p>No currently approved material is available to add.</p>' : ""}
          </details>
        </fieldset>
        <div id="emailMaterialReview" class="email-material-review" hidden></div>
        <button type="button" class="ask-btn primary" data-email="follow-up-create" ${f.counts.remaining ? "" : "disabled"}>Prepare follow-up</button>`}
      <p id="emailNotice" class="email-notice" role="status">Preparing a draft does not send anything.</p></div>`;
  }

  const FOLLOW_UP_DEFAULT = "Just following up on the note below in case it reached you at a busy moment.";

  function batchScheduleText(batch) {
    const plan = storedCapacityPlan(batch);
    if (plan && (plan.days || []).length) {
      const sent = Number(batch.sentCount) || 0;
      const total = Number(plan.recipientCount) || Number(batch.recipientCount) || 0;
      const scheduled = Math.max(0, (Number(plan.scheduledCount) || total) - sent);
      if (["held", "needs_review", "schedule_held"].includes(batch.status))
        return `${scheduled} unsent · held for review`;
      if (batch.status === "completed") return `${sent || total} sent`;
      const next = (plan.days || []).map(dateFromPlanDay)
        .find((date) => date && date.getTime() >= Date.now() - 60000);
      const progress = `${sent} of ${total} sent · ${scheduled} scheduled`;
      return next ? `${progress} · Next: ${shortEasternDateTime(next)}` : progress;
    }
    const raw = batch.scheduledForUtc || (["held", "needs_review"].includes(batch.status) ? batch.sendNotBeforeUtc : "");
    const date = raw && new Date(raw);
    return date && !Number.isNaN(date.getTime()) ? `Scheduled for ${easternLabel(date)}` : "";
  }

  function emailUrl(batchId, connected) {
    const url = new URL(location.href);
    for (const key of ["email", "message"]) url.searchParams.delete(key);
    if (batchId) url.searchParams.set("emailBatch", batchId); else url.searchParams.delete("emailBatch");
    if (connected) url.searchParams.set("email", "connected");
    return `${url.pathname}${url.search}${url.hash}`;
  }

  function cleanEmailUrl() { history.replaceState(null, "", emailUrl("", false)); }

  let viewRequest=0;
  // The document-level email click handler runs before History's own handlers.
  // Close the native modal only once navigation has passed the editing guards.
  function showBatchWorkspace(){
    const historyDrawer=document.querySelector("#activityDrawer[open]");
    if(historyDrawer) historyDrawer.close();
    const back=shell();
    back.hidden=false;
    if(historyDrawer){
      emailOpener=document.getElementById("activityHistory");
      back.querySelector(".email-head button").focus({preventScroll:true});
    }
    return back;
  }

  async function openBatchById(id, pushUrl) {
    if(!leaveTemplate()) return;
    const request=++viewRequest;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(id || ""))) {
      const back = showBatchWorkspace();
      document.getElementById("emailTitle").textContent = "Email batch unavailable";
      document.getElementById("emailBody").innerHTML = `<div class="email-history-error"><p>This email batch is unavailable.</p><button type="button" class="ask-btn primary" data-email="history">Open email activity</button></div>`;
      return;
    }
    const back = showBatchWorkspace();
    document.getElementById("emailTitle").textContent = "Loading email batch…";
    document.getElementById("emailBody").innerHTML = "";
    try {
      await loadCatalog();
      if(request!==viewRequest)return;
      const opened=await api(`batch&id=${encodeURIComponent(id)}`, null, "GET");
      if(request!==viewRequest)return;
      detail=opened;
      deliveryPlan = storedCapacityPlan(detail.batch);
      deliveryPlanKey = ""; deliveryPlanError = "";
      if (["editing", "invalid"].includes(detail.batch.status)) await requestCapacityPlan();
      if(request!==viewRequest)return;
      cursor = 0; forceDetail = false;
      if (pushUrl && new URL(location.href).searchParams.get("emailBatch") !== id)
        history.pushState({ emailBatch: id }, "", emailUrl(id, false));
      composerView();
    } catch (_) {
      if(request!==viewRequest)return;
      document.getElementById("emailTitle").textContent = "Email batch unavailable";
      document.getElementById("emailBody").innerHTML = `<div class="email-history-error"><p>This email batch is unavailable.</p><button type="button" class="ask-btn primary" data-email="history">Open email activity</button></div>`;
    }
  }

  let historyBatches = [];
  const batchPreviewCache = new Map();

  function batchAudience(b, messages = []) {
    if (Number(b.recipientCount) === 1) return b.sourceRecipientName
      || messages[0]?.recipientName || messages[0]?.name || messages[0]?.recipientEmail || messages[0]?.email || "1 recipient";
    return b.sourceListName || `${Number(b.recipientCount) || 0} recipients`;
  }

  function batchSummaryHtml(b, messages = []) {
    return `<div class="email-batch-summary">
      <div><span><b>Subject:</b> ${esc(b.commonSubject || (b.parentBatchId ? "Replies in the original thread" : "See sent message"))}</span>
        <details data-batch-expand="${esc(b.id)}" data-kind="message"><summary>Show original email</summary><div class="email-batch-expansion"></div></details></div>
      <div><span><b>Sent to:</b> ${esc(batchAudience(b, messages))}${b.sourceListName && Number(b.recipientCount) > 1 ? ` &middot; ${b.recipientCount} recipients` : ""}</span>
        <details data-batch-expand="${esc(b.id)}" data-kind="recipients"><summary>Show list emails</summary><div class="email-batch-expansion"></div></details></div>
    </div>`;
  }

  document.addEventListener("toggle", async (event) => {
    const disclosure = event.target;
    if (!disclosure.open || !disclosure.dataset?.batchExpand) return;
    const host = disclosure.querySelector(".email-batch-expansion");
    if (!host || host.dataset.loaded) return;
    host.textContent = "Loading saved batch...";
    const id = disclosure.dataset.batchExpand;
    try {
      if (!batchPreviewCache.has(id))
        batchPreviewCache.set(id, api(`batch&id=${encodeURIComponent(id)}`, null, "GET"));
      const saved = await batchPreviewCache.get(id), rows = saved.messages || [];
      if (!host.isConnected) return;
      if (disclosure.dataset.kind === "recipients") {
        host.innerHTML = rows.map((m) => `<p><b>${esc(m.recipientName || m.recipientEmail)}</b> &lt;${esc(m.recipientEmail)}&gt;
          <small>${esc(messageLabel(m))}${m.sentUtc ? " - " + esc(new Date(m.sentUtc).toLocaleString()) : ""}</small></p>`).join("") || "No saved recipients.";
      } else {
        host.innerHTML = `<p class="email-fine">Saved message from this batch, not today's template. Individual messages may differ.</p>
          <label class="email-label">Message for <select>${rows.map((m, i) => `<option value="${i}">${esc(m.recipientName || m.recipientEmail)}</option>`).join("")}</select></label><div class="email-saved-message"></div>`;
        const paint = (i) => { const m = rows[i]; host.querySelector(".email-saved-message").innerHTML = m
          ? `<b>${esc(m.subject)}</b><div class="email-followup-text">${esc(m.bodyText)}</div>`
          : "Saved text unavailable."; };
        host.querySelector("select").onchange = (e) => paint(Number(e.target.value));
        paint(0);
      }
      host.dataset.loaded = "1";
    } catch (e) { batchPreviewCache.delete(id); host.textContent = `Could not load: ${e.message}. Close and reopen to retry.`; }
  }, true);
  let historyShowDiscarded = false;

  function historyState(b) {
    const sent = Number(b.sentCount) || 0;
    if (["editing", "invalid"].includes(b.status)) return "Not sent - editing";
    if (b.status === "drafts_ready") return "Outlook drafts created - not sent by this app";
    if (b.status === "completed") return sent ? `${sent} sent` : "Completed - none sent";
    if (b.status === "partial_failure") return `${sent} sent - some need review`;
    if (b.status === "canceled") return sent ? `${sent} sent - remaining canceled` : "Discarded - none sent";
    return sent ? `${sent} sent - ${stateLabel(b.status)}` : stateLabel(b.status);
  }

  function historyFollowUp(parent, byId) {
    if (!parent.followUpBatchId) return "";
    const child = byId.get(parent.followUpBatchId);
    if (!child) return "Follow-up linked - open the original batch for details";
    if (["editing", "invalid"].includes(child.status)) return "Follow-up prepared - awaiting review";
    if (child.status === "completed") return Number(child.sentCount)
      ? `Follow-up sent to ${child.sentCount}` : "Follow-up completed - none sent";
    if (child.status === "canceled") return "Follow-up canceled";
    return `Follow-up: ${historyState(child)}`;
  }

  function historyChip(b) {
    const sent = Number(b.sentCount) || 0;
    if (b.status === "completed" && sent) return ["SENT", "sent"];
    if (b.status === "partial_failure") return ["PARTIAL", "review"];
    if (["editing", "invalid"].includes(b.status)) return ["DRAFT", "draft"];
    if (b.status === "drafts_ready") return ["OUTLOOK DRAFT", "draft"];
    if (b.status === "canceled") return ["CANCELED", "muted"];
    if (["held", "needs_review", "schedule_held", "action_required"].includes(b.status))
      return ["NEEDS REVIEW", "review"];
    if (["sending", "drafting", "scheduled", "paused"].includes(b.status))
      return ["IN PROGRESS", "progress"];
    return ["NO SEND", "muted"];
  }

  function historyRow(b, byId, child = false, field = false) {
    const canFollow = b.status === "completed" && b.mode === "send"
      && !b.parentBatchId && !b.followUpSentUtc && Number(b.sentCount) > 0;
    const canDiscard = ["editing", "invalid"].includes(b.status) && !b.mode && !b.approvedUtc;
    const created = new Date(b.createdUtc);
    const stamp = batchScheduleText(b) || (field && Number.isFinite(created.getTime())
      ? shortEasternDateTime(created) : b.createdUtc || "");
    const [chipText, chipTone] = historyChip(b);
    return `<div class="email-history-row${child ? " is-follow-up" : ""}">
      <button type="button" class="email-history-open" data-email="open-batch" data-id="${esc(b.id)}">
        <span class="email-history-heading"><span class="email-history-chip ${chipTone}">${chipText}</span>
          <b>${esc(b.templateName || b.name || "Email batch")}${child ? " - Follow-up" : ""}</b></span>
        <span>${esc(historyState(b))} &middot; ${Number(b.recipientCount) || 0} recipient${Number(b.recipientCount) === 1 ? "" : "s"}</span>
        <small>${esc(stamp)}${!child && b.followUpDays ? ` &middot; Reminder after ${b.followUpDays} days` : ""}</small>
        ${!child && b.followUpBatchId ? `<small class="email-history-follow">${esc(historyFollowUp(b, byId))}</small>` : ""}
      </button>${batchSummaryHtml(b)}<div class="email-history-actions">
        ${canFollow ? `<button type="button" class="ask-btn" data-email="follow-up-open" data-id="${esc(b.id)}">Follow up with non-responders</button>` : ""}
        ${!child && b.followUpBatchId ? `<button type="button" class="ask-btn" data-email="follow-up-open" data-id="${esc(b.id)}">Follow-up options</button>` : ""}
        ${b.parentBatchId ? `<button type="button" class="ask-btn" data-email="follow-up-open" data-id="${esc(b.parentBatchId)}">Follow-up options</button>` : ""}
        ${canDiscard ? `<button type="button" class="ask-btn ghost" data-email="history-discard" data-id="${esc(b.id)}">Discard draft</button>` : ""}
      </div></div>`;
  }

  // The history directory reads saved snapshots. Only the existing batch flow can retry or send.
  function historyAction(b) {
    const sent=Number(b.sentCount)||0;
    if (!sent && ["editing","invalid"].includes(b.status) && !b.mode && !b.approvedUtc) return "Discard batch";
    if (!sent && ["scheduled","schedule_held"].includes(b.status)) return "Cancel and discard";
    if (["paused","sending","drafting"].includes(b.status) && sent<Number(b.recipientCount)) return "Cancel remaining recipients";
    return "";
  }
  function batchMenu(b) {
    const action=historyAction(b);
    if(!action || action==="Cancel remaining recipients")return "";
    const label=action==="Cancel and discard" ? "Cancel and discard scheduled batch" : "Discard unsent batch";
    return `<button type="button" class="batch-discard" data-email="history-discard" data-id="${esc(b.id)}"
      title="${label}" aria-label="${label} ${esc(b.sourceListName||b.name||"")}">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>
      </svg></button>`;
  }
  function historyStatus(b) {
    const sent=Number(b.sentCount)||0, total=Number(b.recipientCount)||0;
    const stopped=sent>0 && sent<total && ["completed","partial_failure","canceled"].includes(b.status);
    if (stopped) return ["Partially sent","attention"];
    if (b.status==="completed" && total>0 && sent===total) return ["Fully sent","sent"];
    if (b.status==="canceled" && !sent && (b.discardedUtc || (!b.approvedUtc && !b.mode))) return ["Discarded","discarded"];
    return ({
      editing:["Draft","draft"],invalid:["Needs review","attention"],drafts_ready:["Outlook drafts","draft"],
      canceled:["Canceled","stopped"],scheduled:["Scheduled","scheduled"],sending:["Sending","active"],
      drafting:["Creating drafts","active"],paused:["Paused","attention"],partial_failure:["Failed","attention"],
      completed:["None sent","attention"],failed:["Failed","attention"]
    })[b.status] || ["Needs review","attention"];
  }

  const historyFilter={query:"",kind:"all",days:0,oldest:false};
  function historyDate(value){
    const d=new Date(value);
    return value && Number.isFinite(+d) ? d.toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric",timeZone:"America/New_York"}) : "";
  }
  function historyTitle(b){
    if(b.campaignId) return "Remaining · "+(b.sourceListName||b.templateName||b.name);
    return b.sourceListName || b.sourceRecipientName ? batchAudience(b) : b.name || b.templateName || batchAudience(b);
  }
  function reminderDate(b){
    if (b.status!=="completed" || b.mode!=="send" || !b.followUpDays || b.parentBatchId || b.followUpBatchId || b.followUpSentUtc) return 0;
    // For list sends the worker records the last submission, even across multiple days.
    return Date.parse(b.listLastSentUtc)+Number(b.followUpDays)*86400000 || 0;
  }
  function historySubject(b){
    return (b.heldCount ? b.heldCount+" held at preparation · " : "") + (b.commonSubject || b.templateName || (b.parentBatchId?"Reply in original thread":"Subject varies by recipient"));
  }
  function deskHistory(target){
    const dueDates=new Map();
    const dueFor=b=>reminderDate(b)||dueDates.get(b.id)||0;
    let checking=false, checked=false, failed=false;
    const byId=new Map(historyBatches.map(b=>[b.id,b]));
    const children=new Map();
    for (const b of historyBatches) if (b.parentBatchId && byId.has(b.parentBatchId)){
      if (!children.has(b.parentBatchId)) children.set(b.parentBatchId,[]);
      children.get(b.parentBatchId).push(b);
    }
    const missingDates=historyBatches.some(b=>b.followUpDays && b.mode==="send" && b.status==="completed" &&
      !b.parentBatchId && !b.followUpSentUtc && !b.followUpBatchId && !reminderDate(b));
    const tabs={all:"All",attention:"Needs attention",active:"Sending",scheduled:"Scheduled",sent:"Sent",draft:"Drafts",follow:"Follow-ups",due:"Follow-up due",discarded:"Discarded"};
    target.innerHTML=`<section class="eh">
      <div class="eh-tools"><input type="search" aria-label="Search recent batches" placeholder="Search lists, names, subjects or templates" value="${esc(historyFilter.query)}">
        <select aria-label="Batch creation date">${[0,7,30,60,90,180,365].map(n=>`<option value="${n}" ${historyFilter.days===n?"selected":""}>${n?"Last "+n+" days":"All recent dates"}</option>`).join("")}</select>
        <button type="button" data-order></button><button type="button" data-email="history">Refresh</button></div>
      <div class="eh-tabs"></div><div class="eh-count" role="status"></div><div class="eh-body"></div></section>`;
    const root=target.querySelector(".eh"), body=root.querySelector(".eh-body");
    function row(b){
      const [label,tone]=historyStatus(b), sent=Number(b.sentCount)||0,total=Number(b.recipientCount)||0;
      const parent=byId.get(b.parentBatchId);
      const due=dueFor(b);
      const follow=due ? (due<=Date.now()?"Follow-up due · ":"Follow up ")+historyDate(due) : b.followUpBatchId ? historyFollowUp(b,byId) : b.followUpSentUtc ? "Follow-up sent "+historyDate(b.followUpSentUtc)
        : b.followUpDays && tone==="sent" ? "Reminder after "+b.followUpDays+" days" : "";
      const schedule=["scheduled","active"].includes(tone)?batchScheduleText(b):"";
      return `<article class="eh-row"><button type="button" class="eh-open" aria-expanded="false" data-batch="${esc(b.id)}">
        <span><strong>${b.parentBatchId?"↳ Follow-up · ":""}${esc(historyTitle(parent||b))}</strong>
        <span>${esc(historySubject(b))}</span>
        <small>${esc([b.templateName!==historySubject(b)&&b.templateName,schedule,follow,b.domainWarning].filter(Boolean).join(" · "))}</small></span>
        <span class="eh-progress"><b class="eh-chip ${tone}">${label}</b>
          <small>${!sent && ["draft","scheduled","discarded"].includes(tone)?total+" recipients":sent+" of "+total+(["completed","partial_failure"].includes(b.status)?" sent":" submitted")}${b.hardBounceCount?" · "+Number(b.hardBounceCount)+" hard bounce"+(b.hardBounceCount===1?"":"s"):""}</small>
          ${sent && sent<total?`<progress value="${sent}" max="${total}"></progress>`:""}</span>
        <time title="Created">${esc(historyDate(b.createdUtc))}</time><span class="eh-arrow">›</span></button>
        <div class="eh-inspect" hidden></div>${batchMenu(b)}</article>`;
    }
    function draw(){
      const f=historyFilter, query=f.query.toLowerCase().trim();
      const pool=historyBatches.filter(b=>{
        const p=byId.get(b.parentBatchId);
        return (!f.days || Date.parse(b.createdUtc)>=Date.now()-f.days*86400000) &&
          [b.name,b.templateName,b.sourceListName,b.sourceRecipientName,b.commonSubject,p?.sourceListName,p?.commonSubject]
            .some(v=>String(v||"").toLowerCase().includes(query));
      }).sort((a,b)=>(Date.parse(a.createdUtc)-Date.parse(b.createdUtc))*(f.oldest?1:-1));
      function matches(b,k){
        const tone=historyStatus(b)[1];
        if(k==="all") return tone!=="discarded";
        if(k==="due") return tone!=="discarded" && !!dueFor(b) && dueFor(b)<=Date.now();
        if(k==="follow") return tone!=="discarded" && !!(b.parentBatchId||b.followUpBatchId||b.followUpDays||b.followUpSentUtc);
        if(k==="attention") return tone==="attention" || Number(b.hardBounceCount)>0;
        return tone===k || (k==="draft" && b.status==="invalid");
      }
      const rows=pool.filter(b=>matches(b,f.kind));
      const ids=new Set(rows.map(b=>b.id));
      root.querySelector("[data-order]").textContent=f.oldest?"Oldest first ↑":"Newest first ↓";
      root.querySelector(".eh-tabs").innerHTML=Object.entries(tabs).map(([k,name])=>
        `<button type="button" data-kind="${k}" aria-pressed="${k===f.kind}">${name} <small>${k==="due" && !checked && missingDates ? "" : pool.filter(b=>matches(b,k)).length}</small></button>`).join("");
      root.querySelector(".eh-count").textContent=rows.length+" shown · Searching "+historyBatches.length+" recent batches · Dates show when created · Sent counts don’t confirm delivery";
      body.innerHTML=rows.filter(b=>!ids.has(b.parentBatchId)).map(b=>{
        const group=(children.get(b.id)||[]).filter(c=>ids.has(c.id));
        return row(b)+(group.length?`<details class="eh-children" ${f.kind==="follow"||query?"open":""}><summary>Follow-up history (${group.length})</summary>${group.map(row).join("")}</details>`:"");
      }).join("") || '<p class="eh-empty">No batches match these filters.</p>';
      if (f.kind==="due" && (checking || failed)) root.querySelector(".eh-count").textContent=checking
        ? "Checking reminders…" : "Some reminders are unavailable. Select Follow-up due to check again.";
      body.scrollTop=0;
    }
    async function checkReminders(){
      if(!missingDates||checked||checking||historyFilter.kind!=="due") return;
      checking=true;draw();
      try{
        const work=await api("queue_work",null,"GET");
        for(const item of work.entries||[]) if(item.reason==="batch_followup_due") dueDates.set(item.batchId,Date.parse(item.dueAt));
        checked=true;failed=false;
      } catch { failed=true; }
      finally { checking=false; if(root.isConnected && historyFilter.kind==="due") draw(); }
    }
    root.querySelector("input").oninput=e=>{historyFilter.query=e.target.value;draw();};
    root.querySelector("select").onchange=e=>{historyFilter.days=Number(e.target.value);draw();};
    root.querySelector("[data-order]").onclick=()=>{historyFilter.oldest=!historyFilter.oldest;draw();};
    root.querySelector(".eh-tabs").onclick=e=>{
      const btn=e.target.closest("[data-kind]");
      if(btn){historyFilter.kind=btn.dataset.kind;draw();checkReminders();root.querySelector('[aria-pressed=true]').focus();}
    };
    body.onclick=async e=>{
      const btn=e.target.closest("[data-batch]");
      if(!btn) return;
      const panel=btn.nextElementSibling, opening=panel.hidden;
      for(const other of body.querySelectorAll(".eh-open[aria-expanded=true]")){
        other.setAttribute("aria-expanded","false");
        other.nextElementSibling.hidden=true;
      }
      if(!opening) return;
      btn.setAttribute("aria-expanded","true");
      panel.hidden=false;
      panel.textContent="Loading saved messages…";
      btn.scrollIntoView({block:"start"});
      const ticket=panel.ticket=(panel.ticket||0)+1;
      try{
        const saved=await api("batch&id="+encodeURIComponent(btn.dataset.batch),null,"GET");
        if(panel.isConnected && panel.ticket===ticket && !panel.hidden){
          inspectHistory(panel,saved);
          btn.scrollIntoView({block:"start"});
        }
      }catch(err){if(panel.ticket===ticket) panel.textContent="Could not load saved messages. Close this row and try again.";}
    };
    draw();
    checkReminders();
  }
  function inspectHistory(panel,{batch:b,messages=[]}){
    const groups={all:"All",sent:"Sent",remaining:"Canceled",draft:"Outlook drafts",bounce:"Bounced",failed:"Failed",review:"Check status",manual:"Handled",pending:"Pending"};
    function group(m){
      if(m.bounceKind) return "bounce";
      if(m.handledManuallyUtc||m.retryBatchId) return "manual";
      if(m.state==="sent") return "sent";
      if(m.state==="failed") return "failed";
      if(m.state==="canceled") return "remaining";
      if(m.state==="draft_ready") return "draft";
      if(["submitted","send_ambiguous","draft_ambiguous","auth_required","needs_review","held","action_required","schedule_held","invalid"].includes(m.state)) return "review";
      return "pending";
    }
    const status=m=>m.bounceKind ? m.bounceKind+" bounce" : m.handledManuallyUtc ? "Handled manually" :
      m.retryBatchId ? "Moved to retry review" : stateLabel(m.state);
    const docs=m=>(m.attachments||[]).map(a=>a.name).filter(Boolean).join(", ");
    const count=k=>messages.filter(m=>k==="all"||group(m)===k).length;
    const canFollow=b.status==="completed" && b.mode==="send" && !b.parentBatchId && !b.followUpSentUtc && Number(b.sentCount)>0;
    const discard=["editing","invalid"].includes(b.status) && !b.mode && !b.approvedUtc;
    const guidance=b.replacementBatchId ? "The original batch is stopped. Open the remaining review to see its progress." : b.scheduleHoldMessage || b.warningMessage ||
      (b.status==="drafts_ready" ? "Check Outlook Drafts and Sent Items before sending separately." :
      b.status==="canceled" ? "Sending stopped. Check Outlook for separate sends before preparing any remaining messages." :
      count("review") || count("failed") ? "Check Outlook status before retrying uncertain messages." :
      count("bounce") ? "Review bounced addresses before contacting these recipients again." : "");
    const cancelRemaining=historyAction(b)==="Cancel remaining recipients";
    panel.innerHTML=`<div class="eh-actions">
      ${remainingAction(b)}
      ${cancelRemaining?`<button type="button" data-email="history-discard" data-id="${esc(b.id)}">Cancel remaining recipients</button>`:""}
      <button type="button" class="eh-primary" data-email="open-batch" data-id="${esc(b.id)}">${discard?"Continue editing":b.status==="scheduled"?"Review schedule":b.status==="paused"?"Review paused batch":DONE.includes(b.status)?"View messages":"Manage batch"}</button>
      ${DONE.includes(b.status) && (count("review")+count("remaining")+count("failed")+count("draft"))?'<button type="button" data-check>Check status &amp; retry</button>':""}
      ${canFollow||b.followUpBatchId||b.parentBatchId?`<button type="button" data-email="follow-up-open" data-id="${esc(b.parentBatchId||b.id)}">${b.followUpBatchId||b.parentBatchId?"Follow-up options":"Follow up with non-responders"}</button>`:""}

      </div><p class="eh-guidance">${esc(guidance)}</p>
      <div class="eh-breakdown">${Object.keys(groups).filter(k=>k!=="all" && count(k)).map(k=>
        `<button type="button" class="eh-state ${k}" data-group="${k}">${count(k)} ${groups[k]}</button>`).join("")}</div>
      <div class="eh-tools"><input type="search" aria-label="Search saved recipients" placeholder="Find a name or email address">
      <button type="button" data-everyone>All recipients</button>
      <button type="button" data-export>CSV</button></div>
      <small data-tally role="status"></small><div class="eh-people"></div>`;
    const people=panel.querySelector(".eh-people"), search=panel.querySelector("input"), filter={value:"all"};
    let shown=[];
    function draw(){
      const q=search.value.trim().toLowerCase();
      shown=messages.filter(m=>(filter.value==="all"||filter.value===group(m)) &&
        [m.recipientName,m.recipientEmail].some(v=>String(v||"").toLowerCase().includes(q)));
      panel.querySelector("[data-tally]").textContent=shown.length+" of "+messages.length+" recipients · Expand a recipient for the saved message and attachments.";
      for(const button of panel.querySelectorAll("[data-group]")) button.setAttribute("aria-pressed",String(button.dataset.group===filter.value));
      panel.querySelector("[data-everyone]").hidden=!q && filter.value==="all";
      const csv=panel.querySelector("[data-export]");
      csv.disabled=!shown.length;
      csv.title="Download "+shown.length+" shown recipients and their statuses";
      people.innerHTML=shown.map((m,i)=>`<details><summary><span>${esc(m.recipientName||m.recipientEmail)}<small>${esc(m.recipientEmail)}</small></span>
        <span class="eh-state ${group(m)}">${esc(status(m))}</span></summary><div data-msg="${i}"></div></details>`).join("") || '<p>No matching recipients.</p>';
      people.scrollTop=0;
    }
    people.addEventListener("toggle",event=>{
      const node=event.target.lastElementChild;
      if(!event.target.open||!node||node.childNodes.length) return;
      const m=shown[Number(node.dataset.msg)];
      if(!m) return;
      node.innerHTML=`<p>${esc(m.subject||"No saved subject")}</p>
        <small>${m.sentUtc?"Sent "+esc(shortEasternDateTime(new Date(m.sentUtc)))+" · ":""}Attachments · ${esc(docs(m)||"None recorded")}</small>
        <p class="eh-guidance">${esc([m.failureMessage,m.retryEligibility?.reason].filter(Boolean).join(" "))}</p>
        <div class="eh-text email-rendered">${m.bodyHtml?previewWithImages(m.bodyHtml,m.inlineImages,b.templateId,b.id,m.id):esc(m.bodyText||"Saved text unavailable.").replace(/\n/g,"<br>")}${!b.parentBatchId&&m.signatureHtml?previewWithImages(m.signatureHtml,m.inlineImages,b.templateId,b.id,m.id):""}</div>`;
    },true);
    panel.querySelector(".eh-breakdown").onclick=e=>{
      const group=e.target.closest("[data-group]");
      if(group){filter.value=filter.value===group.dataset.group?"all":group.dataset.group;draw();}
    };
    search.oninput=draw;
    panel.querySelector("[data-everyone]").onclick=()=>{filter.value="all";search.value="";draw();};
    panel.querySelector("[data-export]").onclick=()=>{
      const rows=[["Recipient","Email","Status","Sent UTC","Subject","Attachments","Failure"],
        ...shown.map(m=>[m.recipientName,m.recipientEmail,status(m),m.sentUtc,m.subject,docs(m),m.failureMessage])];
      const cell=v=>'"'+String(v||"").replace(/^(?=\s*[=+@-])/,"'").replace(/"/g,'""')+'"';
      const a=document.createElement("a");
      a.href=URL.createObjectURL(new Blob(["\ufeff"+rows.map(r=>r.map(cell).join(",")).join("\r\n")],{type:"text/csv;charset=utf-8"}));
      a.download="email-recipients-"+b.id+".csv";
      a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),30000);
    };
    const check=panel.querySelector("[data-check]");
    if(check) check.onclick=async()=>{
      await openBatchById(b.id,true);
      if(detail?.batch?.id===b.id && document.querySelector("#emailBody .email-done")){
        reviewSelected.clear(); reviewView();
      }
    };
    draw();
  }

  function historyView(target = document.getElementById("emailBody")) {
    if(target.id==="emailBody" && !document.body.classList.contains("field-app")) return deskHistory(target);
    const field = target.hasAttribute("data-field-email-history");
    const byId = new Map(historyBatches.map((b) => [b.id, b]));
    const discardedOnly = target.dataset.fieldEmailHistory === "discarded";
    const visible = historyBatches.filter(b => discardedOnly ? historyStatus(b)[1]==="discarded" : historyShowDiscarded || historyStatus(b)[1]!=="discarded");
    const children = new Map();
    for (const b of visible) if (b.parentBatchId && byId.has(b.parentBatchId)) {
      const group = children.get(b.parentBatchId) || [];
      group.push(b); children.set(b.parentBatchId, group);
    }
    const originals = visible.filter((b) => !b.parentBatchId || !byId.has(b.parentBatchId));
    const sections = [
      ["Needs attention", originals.filter((b) => !["editing", "invalid", "completed", "partial_failure", "drafts_ready", "canceled"].includes(b.status))],
      ["Sent batches", originals.filter((b) => ["completed", "partial_failure"].includes(b.status) && Number(b.sentCount) > 0)],
      ["Drafts in progress", originals.filter((b) => ["editing", "invalid"].includes(b.status))],
      ["Other activity", originals.filter((b) => ["drafts_ready", "canceled"].includes(b.status)
        || (["completed", "partial_failure"].includes(b.status) && !Number(b.sentCount)))],
    ];
    target.innerHTML = `<div class="email-history">
      ${discardedOnly ? "" : `<div class="email-history-top"><p>Recent email batches &middot; ${historyBatches.length} shown</p>
        <button type="button" class="ask-btn ghost" data-email="history-toggle-discarded">${historyShowDiscarded ? "Hide" : "Show"} discarded</button></div>`}
      ${sections.filter(([, rows]) => rows.length).map(([label, rows]) => `<section class="email-history-section">
        <h3>${label} <span>${rows.length}</span></h3>${rows.map((b) =>
          historyRow(b, byId, false, field) + (children.get(b.id) || []).map((item) => historyRow(item, byId, true, field)).join(""))
          .join("")}</section>`).join("") || "<p>No email batches in this view.</p>"}
    </div>`;
  }

  async function loadFieldHistory(target) {
    target.innerHTML = '<p class="email-loading" role="status">Loading email activity…</p>';
    try {
      const data = await api("batches", null, "GET");
      historyBatches = data.batches || [];
      historyView(target);
    } catch (error) {
      target.innerHTML = `<p class="email-error">${esc(error.message)}</p>
        <button type="button" class="ask-btn" data-email="history-retry">Try again</button>`;
    }
  }

  async function openHistory() {
    const request=++viewRequest;
    batchPreviewCache.clear();
    clearTimeout(pollTimer); clearInterval(tickTimer);
    returnToHistory=null;
    const back = showBatchWorkspace();
    document.getElementById("emailTitle").textContent = "Email history";
    document.getElementById("emailBody").innerHTML = '<p role="status" class="email-loading">Loading email history…</p>';
    try {
      const data = await api("batches", null, "GET");
      if(request!==viewRequest || back.hidden)return;
      historyBatches = data.batches || [];
      historyView();
    } catch (e) { if(request!==viewRequest || back.hidden)return; document.getElementById("emailBody").innerHTML = `<p class="email-error">${esc(e.message)}</p>`; }
  }

  /* The Needs attention queue can point directly at a broken Microsoft 365
   * connection. Recheck before drawing: the timer may have recovered between
   * the alert and the click, in which case opening normal activity is clearer
   * than asking for an unnecessary second consent. */
  async function openMailboxConnection() {
    const back = shell(); back.hidden = false;
    document.getElementById("emailTitle").textContent = "Microsoft 365";
    document.getElementById("emailBody").innerHTML =
      `<p class="email-loading">Checking your Microsoft 365 connection…</p>`;
    try {
      await loadCatalog();
      const connection = catalog && catalog.connection || {};
      if (connection.connected && !connection.needsReconnect) return openHistory();
      connectView(connection.needsReconnect
        ? "Microsoft 365 needs to be reconnected before mailbox activity tracking can continue."
        : "Connect Microsoft 365 to enable email activity tracking.");
    } catch (error) { connectView(error.message || "The connection status could not be checked."); }
  }

  async function act(button) {
    if(button.dataset.email==="edit-remaining" && !preparationWriting) return editRemaining(button);
    const action = button.dataset.email;
    if (preparationWriting) return;
    if (action === "cap-save") return saveMailboxLimit(button, "cap");
    if (action === "interval-save") return saveMailboxLimit(button, "interval");
    if (action === "material-preview-close") { closeMaterialPreview(); return; }
    if (action === "material-preview-queue") {
      const row = materialQueue[Number(button.dataset.index)];
      if (!row || !row.file) return docsView("That queued PDF is no longer available. Choose it again.", true);
      const objectUrl = URL.createObjectURL(row.file);
      openMaterialPreview(row.file.name, objectUrl, objectUrl);
      return;
    }
    if (action === "material-preview-doc") {
      const id = String(button.dataset.id || "");
      button.disabled = true;
      try {
        const doc = ((catalog && catalog.documents) || []).find((item) => item.id === id) || {};
        const response = await fetch(`/api/email?op=document_preview&id=${encodeURIComponent(id)}&v=${encodeURIComponent(doc.sha256 || "")}`,
          { credentials: "same-origin", cache: "no-store" });
        if (!response.ok) {
          let detail = "";
          try { detail = (await response.json()).error || ""; } catch { /* Error body was not JSON. */ }
          throw new Error(detail || `PDF preview failed (${response.status}).`);
        }
        const blob = await response.blob();
        if (blob.type && blob.type !== "application/pdf") throw new Error("The preview response was not a PDF.");
        const objectUrl = URL.createObjectURL(blob);
        openMaterialPreview(button.dataset.name || doc.name || "Material preview", objectUrl, objectUrl);
      } catch (error) {
        docsView(error.message || "The PDF could not be previewed.", true);
      }
      return;
    }
    if (action === "doc-file-preview") {
      const input = document.getElementById("docFile"), file = input && input.files && input.files[0];
      if (!file) return docsView("Choose a replacement PDF to preview.", true);
      const objectUrl = URL.createObjectURL(file);
      openMaterialPreview(file.name, objectUrl, objectUrl);
      return;
    }
    if (action === "approval-cancel") {
      if (approvalSubmitting) {
        const error = document.getElementById("emailApprovalError");
        if (error) error.textContent = "Final approval is being submitted. Wait for the result before closing.";
        return;
      }
      closeApprovalReview();
      paintCapacityPlanNodes();
      notice("Approval was not submitted. The batch remains in review.");
      return;
    }
    if (action === "approval-confirm") return submitApproval(button);
    if (action === "close") {
      if (reviewBusy || !leaveTemplate()) return;
      viewRequest++;
      if (approvalPending || approvalPreparing || approvalSubmitting)
        return notice("Please wait for the approval check to finish.", true);
      if(saving)return notice("Saving your edits. Close once Saved appears.");
      if(dirty && !await saveOne(false))return;
      if(hasUnfinishedEdits()&&!confirm("Close and discard unapplied edits? Saved messages will remain in History."))return;
      closeApprovalReview();
      shell().hidden = true;
      clearTimeout(pollTimer); clearInterval(tickTimer); clearTimeout(deliveryPlanTimer);
      forceDetail = false; cleanEmailUrl();
      const restoreLists=returnToLists;
      returnToLists=null;
      if(returnToHistory){
        const restore=returnToHistory;
        returnToHistory=null;
        await openHistory();
        const row=[...document.querySelectorAll(".eh-open")].find(n=>n.dataset.batch===restore.id);
        if(row){
          row.closest(".eh-children")?.setAttribute("open","");
          row.focus({preventScroll:true});
          row.closest(".eh-body").scrollTop=restore.top;
        }
      }else if(restoreLists)await restoreLists();
      else emailOpener?.focus?.({preventScroll:true});
      return;
    }
    if (reviewBusy) return;
    if (action === "review-safety" || action === "retry") { reviewSelected.clear(); reviewView(); return; }
    if (["review-check", "review-retry", "review-prepare", "review-manual", "review-reload"].includes(action)) return reviewAction(action);
    if (action === "review-prepare-finish") return prepareSelectedRetry(detail.batch.retrySourceBatchId, detail.batch.retrySourceMessageIds);
    if (action === "details") { forceDetail = true; composerView(); return; }
    // ---- recipient domain grouping ----
    // Every one of these re-renders the setup screen, which would otherwise
    // discard the template and attachment choices made above it. Capture and
    // restore them rather than moving the picker somewhere it fits worse.
    if (["dom-toggle", "dom-open", "dom-all", "dom-none", "person-toggle"].includes(action)) {
      const tplEl = document.getElementById("emailTemplate");
      const keepMode=document.getElementById("batchMaterialMode")?.value;
      const keepTemplate = tplEl ? tplEl.value : "";
      const currentOnly=document.querySelector(".mail-compose")?.dataset.waitCurrent;
      const keepDocs = [...document.querySelectorAll("#emailDocs input:checked")].map((x) => x.value);
      const keepFamilies = [...document.querySelectorAll(".email-family:checked")].map((x) => x.value);
      const keepCopy = document.getElementById("ccColleague")?.value;
      const keepFollowUp = document.getElementById("followUpDays")?.value;
      const addrIn = (domain) => recipients.filter((r) => domainOf(r) === domain)
        .map((r) => String(r.email || "").toLowerCase());

      if (action === "dom-open") {
        openDomain = openDomain === button.dataset.domain ? null : button.dataset.domain;
      } else if (action === "dom-all") {
        excluded = new Set();
      } else if (action === "dom-none") {
        excluded = new Set(recipients.map((r) => String(r.email || "").toLowerCase()));
      } else if (action === "dom-toggle") {
        const list = addrIn(button.dataset.domain);
        // Mixed goes to fully-included on the next click, not fully-excluded --
        // the rep is reaching for "all of these", and losing the ones already
        // ticked would be a surprising way to answer that.
        const anyKept = list.some((a) => !excluded.has(a));
        const allKept = list.every((a) => !excluded.has(a));
        if (allKept) list.forEach((a) => excluded.add(a));
        else if (anyKept) list.forEach((a) => excluded.delete(a));
        else list.forEach((a) => excluded.delete(a));
      } else {
        const addr = button.dataset.address;
        if (excluded.has(addr)) excluded.delete(addr); else excluded.add(addr);
      }

      /* Ticking a domain re-renders the whole setup view, which puts the
       * scroll position back to the top -- so a rep working down a list of
       * fifteen domains loses their place on every click and has to find it
       * again. Captured before the re-render and restored after, on whichever
       * ancestor is actually doing the scrolling. */
      const scroller = scrollParent(button);
      const wasAt = scroller ? scroller.scrollTop : 0;
      const sharedNodes=["emailSetupPreview","senderFields"].map(id=>document.getElementById(id));
      const custom=document.getElementById("customDays")?.value;
      setupView();
      if(currentOnly)document.querySelector(".mail-compose").dataset.waitCurrent=currentOnly;
      if (scroller) scroller.scrollTop = wasAt;
      const tplBack = document.getElementById("emailTemplate");
      if (tplBack && keepTemplate) {
        tplBack.value = keepTemplate;
        tplBack.dispatchEvent(new Event("change"));
      }
      if(keepMode)document.getElementById("batchMaterialMode").value=keepMode;
      for (const box of document.querySelectorAll("#emailDocs input"))
        if (!box.disabled) box.checked = keepDocs.includes(box.value);
      for (const box of document.querySelectorAll(".email-family")) box.checked = keepFamilies.includes(box.value);
      document.querySelector(".email-family, #emailDocs input")?.dispatchEvent(new Event("change"));
      const copy = document.getElementById("ccColleague"), remind = document.getElementById("followUpDays");
      if (copy && keepCopy !== undefined) copy.value = keepCopy;
      if (remind && keepFollowUp !== undefined) {remind.value = keepFollowUp; remind.onchange?.();}
      if(custom)document.getElementById("customDays").value=custom;
      for(const n of sharedNodes) if(n)document.getElementById(n.id).replaceWith(n);
      document.querySelector(".mail-compose").dispatchEvent(new Event("refresh-files"));
      document.querySelector(".mail-settings").open=true;
      return;
    }
    if (action === "mates-open") {
      // `open` still holds the PRE-click value here; the browser flips it after.
      const details = button.parentElement;
      if (details && details.open) matesOpen.delete(button.dataset.id);
      else matesOpen.add(button.dataset.id);
      return;
    }
    if (action === "mate-toggle") {
      const m = detail.messages[cursor];
      if(button.checked&&button.closest(".clash")&&!confirm("Copying this teammate removes their separate email from this batch. Continue?")){
        button.checked=false;return;
      }
      matesOpen.add(m.id);
      const on = new Set((m.teammateCc || []).map((a) => String(a).toLowerCase()));
      const a = button.dataset.address;
      if (button.checked) on.add(a); else on.delete(a);
      const batchId=detail.batch.id;
      const picker=button.closest(".email-mates");
      picker.inert=true;
      try {
        if(!await saveOne()||detail?.batch?.id!==batchId){button.checked=!button.checked;return;}
        const r = await api("update_message_cc",
          { batchId, messageId: m.id, teammates: [...on] });
        if(detail?.batch?.id!==batchId)return;
        const current=detail.messages[cursor]?.id;
        detail = r;
        cursor=Math.max(0,r.messages.findIndex(x=>x.id===current));
        // An advisor teammate is part of the external delivery envelope and
        // can consume another daily unit. Never leave the old plan visible
        // after that decision, even when the batch's primary-recipient count
        // did not change.
        deliveryPlan = null; deliveryPlanKey = ""; deliveryPlanError = "";
        await requestCapacityPlan();
        composerView();
        if (r.ccRemovedRecipients && r.ccRemovedRecipients.length)
          notice(`${r.ccRemovedRecipients.join(", ")} ${
            r.ccRemovedRecipients.length === 1 ? "is" : "are"} now copied here `
            + `instead of receiving their own email.`);
        else if (r.ccSuppressed && r.ccSuppressed.length)
          notice(`${r.ccSuppressed.join(", ")} could not be copied — unsubscribed.`, true);
      } catch (e) { button.checked=!button.checked; notice(e.message, true); }
      finally {picker.inert=false;}
      return;
    }
    if (action === "docs") { clearTimeout(pollTimer); return docsView(); }
    if (action === "health") { clearTimeout(pollTimer); return openHealth(); }
    if (action === "health-days") { healthDays = Number(button.dataset.days) || 90; return openHealth(); }
    if (action === "health-group") {
      healthGrouping = button.dataset.group === "domain" ? "domain" : "sender";
      return healthView(healthData);
    }
    if (action === "templates") { clearTimeout(pollTimer); return templatesView(); }
    if (action === "tpl-new") {
      return startTemplate({id:"",name:"",subject:"",bodyText:"", images:[],
        requiredMaterialFamilyIds:[],requiredDocumentIds:[]});
    }
    if (action === "tpl-edit") {
      const selected=(catalog.templates||[]).find(t=>t.id===button.dataset.id);
      return selected ? startTemplate(selected) : templatesView("That template could not be loaded.",true);
    }
    /* Send this template to yourself.
     *
     * The people who manage templates and approved PDFs are not advisors, so
     * they have no CRD and cannot be picked as recipients anywhere in the app.
     * Without this the only way for a template author to see their own work
     * arrive was to borrow a real advisor from a list and mail them -- which is
     * exactly the accident every other control here exists to prevent.
     *
     * The recipient is the connected mailbox itself, taken from the server's
     * catalog rather than typed, so this cannot be aimed at anyone else. It is
     * an ordinary batch of one: same rendering, same attachments, same
     * signature, same guardrails.
     */
    if (action === "tpl-test") {
      if(templateBusy)return;
      if(document.getElementById("tplSave") && templateDirty())return alert("Save the template before testing it. It can stay unpublished.");
      const mailbox = catalog.connection && catalog.connection.mailbox;
      if (!mailbox) return alert("Connect your Microsoft 365 mailbox before testing a template.");
      const name = button.dataset.name || "this template";
      if (!confirm(`Prepare a test of "${name}" for ${mailbox}?

`
        + `Only you can receive this test. Review the saved message and inline charts before sending. No PDFs or copies are included.`)) return;
      button.disabled = true;
      try {
        busyTemplate(true);
        const testTemplate=catalog.templates.find(t=>t.id===button.dataset.id);
        const fieldValues={};
        for(const f of messageFields(testTemplate)){
          const value=prompt(f.label+(f.type==="date"?" (YYYY-MM-DD)":f.type==="time"?" (HH:MM)":f.type==="choice"?" ("+f.choices+")":""));
          if(value===null){button.disabled=false;return;}
          fieldValues[f.key]=value;
        }
        detail = await api("test_template", {fieldValues, mailbox, templateId:testTemplate.id,version:testTemplate.version || 1});
        sendTiming="now"; scheduleDate=""; continuationTime="07:30";
        deliveryPlan=null; deliveryPlanKey=""; deliveryPlanError=""; forceDetail=false;
        clearTimeout(lintTimer);
        editing = null;
        cursor = 0;
        composerView();
      } catch (e) { button.disabled = false; alert(e.message); }
      finally { busyTemplate(false); }
      return;
    }
    if (action === "tpl-back") { if (leaveTemplate()) templatesView(); return; }
    if (action === "tpl-publish") {
      // The checkbox has already flipped by the time a click reaches here, so
      // .checked is the state being asked for, not the one being left.
      const wanted = button.checked === true;
      const name = button.dataset.name || button.dataset.id;
      try {
        const r = await api("publish_template", { id: button.dataset.id, published: wanted });
        catalog.templates = r.templates || catalog.templates || [];
        templatesView(wanted
          ? `"${name}" is live. The sales team can now choose it.`
          : `"${name}" is held. It stays in this library and the team cannot see it.`);
      } catch (e) {
        // Put the checkbox back: leaving it showing a state the server refused
        // is how an administrator comes to believe a template is live when it
        // is not.
        button.checked = !wanted;
        templatesView(e.message, true);
      }
      return;
    }
    if (action === "tpl-delete") {
      const name = button.dataset.name || button.dataset.id;
      if (!confirm(`Remove the template "${name}"?\n\nReps will no longer be able to choose it. Batches already created are unaffected.`)) return;
      try { const r = await api("delete_template", { id: button.dataset.id }); catalog.templates = r.templates; templatesView(`Removed ${name}.`); }
      catch (e) { templatesView(e.message, true); }
      return;
    }
    if (action === "tpl-save") {
      if (templateBusy) return;
      const draft=collectTemplate();
      keepDraft(draft);
      busyTemplate(true);
      reportTemplate("Saving…");
      try {
        const r=await api("put_template",{...draft,images:undefined});
        const saved=r.templates?.find(t=>t.id===r.saved?.id);
        if (!saved) throw new Error("Save could not be verified. Check your templates before retrying.");
        if (!button.isConnected) return;
        catalog.templates=r.templates;
        editing=saved;
        forgetDraft(draft);
        templateEditView("Saved · Version "+r.saved.version+(saved.published===false?" · Unpublished":" · Live"));
      } catch(e) {
        if(button.isConnected) reportTemplate(e.message+" Your edits are still here.",true);
      } finally { busyTemplate(false); }
      return;
    }
    if (action === "tpl-img-insert") {
      // Put the placeholder where the cursor is, rather than making an
      // administrator hand-type a token that must match exactly.
      const box = document.getElementById("tplBody");
      const token = `{{image:${button.dataset.id}}}`;
      if (box._insertRichText) { box._insertRichText(token); runLint(); return; }
      const at = box.selectionStart == null ? box.value.length : box.selectionStart;
      box.value = `${box.value.slice(0, at)}${token}${box.value.slice(at)}`;
      box.focus();
      box.selectionStart = box.selectionEnd = at + token.length;
      runLint();
      return;
    }
    if (action === "tpl-img-delete") {
      if(templateDirty())return alert("Save your template edits before removing a chart from the library.");
      if(!confirm("Remove this chart from the template library?"))return;
      try {
        busyTemplate(true);
        const r = await api("delete_template_image", { templateId: editing.id, imageId: button.dataset.id });
        catalog.templates = r.templates;
        editing = r.templates.find((x) => x.id === editing.id) || editing;
        savedSnapshot=templateFingerprint(editing);
        templateEditView("Chart removed.");
      } catch (e) { reportTemplate(e.message, true); }
      finally { busyTemplate(false); }
      return;
    }
    if (action === "tpl-img-upload") {
      if(templateDirty())return alert("Save your template edits before uploading another chart.");
      const input = document.getElementById("tplImgFile");
      const file = input && input.files && input.files[0];
      const name = (document.getElementById("tplImgName").value || "").trim();
      if (!file) return reportTemplate("Choose an image file.", true);
      if (!name) return reportTemplate("Give the chart a name first.", true);
      busyTemplate(true);
      button.disabled = true;
      try {
        const dataBase64 = await readAsBase64(file);
        const original=new Image();
        original.src="data:"+file.type+";base64,"+dataBase64;
        await original.decode();
        const r = await api("put_template_image", { templateId: editing.id, imageId: name, name, dataBase64, naturalWidth:original.naturalWidth });
        catalog.templates = r.templates;
        editing = r.templates.find((x) => x.id === editing.id) || editing;
        savedSnapshot=templateFingerprint(editing);
        templateEditView(`Added ${name}. Click Insert, then select the image in the preview to size it.`);
      } catch (e) { button.disabled = false; reportTemplate(e.message, true); }
      finally { busyTemplate(false); }
      return;
    }
    // Both admin list views use docs-back. Opened from Settings there is no
    // batch behind them, so falling through to setupView() would show a
    // recipient list that does not exist -- go back where we came from instead.
    if (action === "docs-back" && !detail) {
      if (document.querySelector(".bounce-review [data-edited]") && !confirm("Discard unsaved review changes?")) return;
      closeMaterialPreview(false);
      shell().hidden = true;
      if (adminReturn) { const back = adminReturn; adminReturn = null; back(); }
      return;
    }
    if (action === "docs-back") { closeMaterialPreview(false); return detail ? composerView() : setupView(); }

    if (action === "material-queue-remove") {
      materialQueue.splice(Number(button.dataset.index), 1); return docsView();
    }
    if (action === "materials-upload") {
      reconcileMaterialQueue();
      const candidates = materialQueue.filter((row) => !["done", "invalid"].includes(row.status));
      const pending = candidates.filter((row) => row.status === "ready");
      if (!pending.length) return docsView("Nothing was published. Remove duplicate rows or use Replace PDF on the existing material.", true);
      button.disabled = true;
      let next = 0;
      const worker = async () => {
        while (next < pending.length) {
          const row = pending[next++];
          if (!row.name || !row.familyName || !row.familyId) { row.status = "error"; row.error = "Display name, family name, and family ID are required."; continue; }
          row.status = "uploading"; docsView();
          try {
            const dataBase64 = await readAsBase64(row.file);
            const result = await api("put_document", { id: row.logicalId,
              name: row.name, fileName: row.file.name, dataBase64, familyId: row.familyId, familyName: row.familyName,
              category: row.category, channel: row.channel, audience: row.audience, strategy: row.strategy,
              periodKind: row.periodKind,
              periodKey: row.periodKey, asOfDate: row.asOfDate, freshness: "current" });
            catalog.documents = result.documents || catalog.documents;
            row.status = "done";
          } catch (error) { row.status = "error"; row.error = error.message; }
          docsView();
        }
      };
      await Promise.all([worker(), worker()]);
      try { await loadCatalog(); }
      catch (error) { return docsView("Publishing finished, but the refreshed library could not be loaded: " + error.message, true); }
      return docsView(pending.some((row) => row.status === "error")
        ? "Some PDFs could not be published. Correct the marked rows and try those again."
        : "Published " + pending.length + " approved PDF" + (pending.length === 1 ? "." : "s."),
        pending.some((row) => row.status === "error"));
    }
    if (action === "material-save") {
      const box = button.closest(".email-material-version");
      const value = (name) => ((box.querySelector('[data-material-field="' + name + '"]') || {}).value || "").trim();
      button.disabled = true;
      try {
        const result = await api("update_document", { id: button.dataset.id, name: value("name"),
          familyId: value("familyId"), familyName: value("familyName"), category: value("category"), channel: value("channel"),
          audience: value("audience"), strategy: value("strategy"),
          periodKind: value("periodKind"), periodKey: value("periodKey"), asOfDate: value("asOfDate"),
          freshness: value("freshness") });
        catalog.documents = result.documents || catalog.documents;
        return docsView("Material details saved.");
      } catch (error) { button.disabled = false; return docsView(error.message, true); }
    }
    if (action === "route-add") {
      const set = catalog.materialRoutes || (catalog.materialRoutes = { rules: [] });
      set.rules.push({ domain: "", channel: "ubs", source: "manual",
        evidenceCount: 0, status: "active", disabled: false }); return docsView();
    }
    if (action === "route-remove") {
      const rules = (((catalog || {}).materialRoutes || {}).rules || []);
      const row = rules.find((r) => r.domain === button.dataset.domain);
      if (row) { row.disabled = true; row.status = "disabled"; }
      return docsView("Route removed locally. Save routing rules to publish the change.");
    }
    if (action === "route-restore") {
      const rules = (((catalog || {}).materialRoutes || {}).rules || []);
      const row = rules.find((r) => r.domain === button.dataset.domain);
      if (row) { row.disabled = false; row.status = "active"; }
      return docsView("Route restored. Save routing rules to publish it.");
    }
    if (action === "routes-save") {
      const routePolicy = (catalog && catalog.materialRoutes) || {};
      const routeRows = (routePolicy.rules || []).map((row) => ({
        domain: String(row.domain || "").trim().toLowerCase(),
        channel: row.channel || "ubs",
        source: row.source,
        evidenceCount: row.evidenceCount,
        status: row.status,
        disabled: row.disabled === true,
      })).filter((row) => row.domain);
      button.disabled = true;
      try {
        const result = await api("put_material_routes", { rules: routeRows, strategyLimits:routePolicy.strategyLimits||{},
          seedVersion: routePolicy.seedVersion,
          etag: routePolicy.etag || "" });
        catalog.materialRoutes = result.materialRoutes;

        return docsView("Recipient routing rules saved.");
      } catch (error) { button.disabled = false; return docsView(error.message, true); }
    }
    if (action === "doc-delete") {
      const name = button.dataset.name || button.dataset.id;
      if (!confirm(`Withdraw "${name}" from the approved catalog?\n\nReps will no longer be able to attach it. Batches already carrying it will fail validation.`)) return;
      button.disabled = true;
      try { const r = await api("delete_document", { id: button.dataset.id }); catalog.documents = r.documents; docsView(`Withdrew ${name}.`); }
      catch (e) { docsView(e.message, true); }
      return;
    }
    if (action === "doc-replace") {
      replacing = { id: button.dataset.id, name: button.dataset.name };
      docsView();
      const nameBox = document.getElementById("docName");
      if (nameBox) nameBox.value = replacing.name;
      const file = document.getElementById("docFile");
      if (file) { file.focus(); file.scrollIntoView({ block: "center" }); }
      return;
    }
    if (action === "doc-replace-cancel") { replacing = null; return docsView(); }
    if (action === "doc-upload") {
      const input = document.getElementById("docFile");
      const file = input && input.files && input.files[0];
      const name = (document.getElementById("docName").value || "").trim();
      if (!file) return docsView("Choose a PDF to publish.", true);
      if (!name) return docsView("Give the document a display name.", true);
      // Checked here for a fast, clear message; the server checks the actual
      // bytes, which is the check that counts -- a renamed file passes this one.
      if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf")
        return docsView("Only PDF files can be approved as attachments.", true);
      button.disabled = true;
      try {
        const dataBase64 = await readAsBase64(file);
        // The ID is what keeps a replacement in place. Taken from the row being
        // replaced, NOT from the display name -- an administrator who edits the
        // name while replacing would otherwise publish a second document and
        // leave the template pointing at the old one.
        const target = replacing ? replacing.id : name;
        // The name on disk, sent as well as the display name. The advisor gets
        // the file called what it is actually called; the display name stays a
        // label for the picker in this app and nothing more.
        const r = await api("put_document", { id: target, name, fileName: file.name, dataBase64 });
        catalog.documents = r.documents;
        const saved = r.saved;
        const was = replacing;
        replacing = null;
        docsView(was
          ? `Replaced ${esc(was.name)} — now version ${saved.version}. Templates requiring it are unchanged.`
          : `Published ${saved.name} as version ${saved.version}.`);
      } catch (e) { docsView(e.message, true); }
      return;
    }
    /* Awaited, because the FIELD app resolves teammates from a practice file it
     * may still have to fetch. The desk returns a plain array and awaiting that
     * costs nothing -- one contract, both apps. */
    if (action === "open-list") {
      if (button.disabled) return;
      const label = button.textContent;
      button.disabled = true;
      button.textContent = "Loading contacts…";
      try {
        const selected = global.AdvisorEmailData ? await global.AdvisorEmailData.list() : [];
        const reviewed=global.AdvisorEmailData?.reviewTerritory?await global.AdvisorEmailData.reviewTerritory(selected):selected;
        if(reviewed)return await open(reviewed);
      } catch (error){
        global.alert(error.message || "Contact data is unavailable. Please click Email list again to retry.");
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    }
    if (action === "history") {
      if(saving||dirty&&!await saveOne(false))return;
      if(hasUnfinishedEdits()&&!confirm("Discard unapplied edits and open History?"))return;
      cleanEmailUrl();return openHistory();
    }
    if (action === "history-retry") return loadFieldHistory(button.closest("[data-field-email-history]"));
    if (action === "history-toggle-discarded") {
      historyShowDiscarded = !historyShowDiscarded;
      historyView(button.closest("[data-field-email-history]") || undefined);
      return;
    }
    if (action === "history-discard") {
      const fieldRow=button.closest("#fieldHistoryEvents");
      const batch = fieldRow ? fieldRow.batchRows?.get(button.dataset.id) : historyBatches.find(b=>b.id===button.dataset.id);
      if(!batch || !historyAction(batch))return;
      const schedule=["scheduled","schedule_held"].includes(batch.status);
      const draft=["editing","invalid"].includes(batch.status);
      const warning=draft||schedule?"Nothing will be sent. You can still inspect this batch under Discarded.":
        "Submitted emails cannot be recalled. Outlook drafts may still exist. Check Drafts and Sent Items before sending separately.";
      const name=batch.name||batch.sourceListName||"Email batch";
      const question=draft?'Discard batch "'+name+'"?':schedule?'Cancel and discard "'+name+'"?':'Cancel remaining recipients for "'+name+'"?';
      if(!confirm(question+" "+warning))return;
      button.disabled = true;
      const fieldHistory = button.closest("[data-field-email-history]");
      try {
        if(draft)await api("discard_draft", { batchId: batch.id });
        else await api("cancel",{batchId:batch.id,discardScheduled:schedule});
        batchPreviewCache.delete(batch.id);
        if(fieldRow)return fieldRow.refreshBatches();
        await (fieldHistory ? loadFieldHistory(fieldHistory) : openHistory());
      } catch (e) {
        button.disabled = false;
        if(fieldRow)return alert(e.message);
        if (fieldHistory) {
          const status = document.createElement("p");
          status.className = "email-error";
          status.textContent = e.message;
          fieldHistory.prepend(status);
        }
        else notice(e.message, true);
      }
      return;
    }
    if (action === "follow-up-options") {
      if (saving) { notice("Please wait for your edit to finish saving."); return; }
      if (commonDirty() && !confirm("The shared wording has unapplied changes. Leave without applying those changes?")) return;
      if (!await saveOne()) return;
      return openFollowUp(button.dataset.id);
    }
    if (action === "follow-up-open") { return openFollowUp(button.dataset.id); }
    if (action === "follow-up-create") {
      button.disabled = true; notice("Preparing an unsent follow-up...");
      try {
        const materialFamilyIds = [...document.querySelectorAll(".follow-up-family:checked")].map((el) => el.value);
        const attachmentIds = [...document.querySelectorAll(".follow-up-document:checked")].map((el) => el.value);
        let messageIds, expectedMaterialSignatures = null, waiting = [], minimum = {};
        if (materialFamilyIds.length) {
          const remaining = (followUp.remaining || []).map((row) => ({
            ...row, materialStrategies: row.materialStrategies?.length ? row.materialStrategies
              : (row.attachments || []).map((doc) => doc.strategy).filter((value) => value === "acv" || value === "lcv"),
          }));
          const preview = await api("preview_materials", { recipients: remaining, materialFamilyIds });
          const key = materialReviewKey(preview, remaining, materialFamilyIds, attachmentIds);
          const needsReview = preview.olderCount || preview.unavailableCount
            || preview.rows.some((row) => row.documents.some((doc) => doc.freshness === "stale"));
          const choice = button.dataset.materialChoice || "";
          if (needsReview && (!choice || materialReviewSnapshot !== key)) {
            showFollowUpMaterialReview(preview, key);
            button.disabled = false;
            notice("Review the material periods and choose how to continue.");
            return;
          }
          const held = preview.rows.filter((row) => row.unavailable.length
            || (choice === "newer" && olderEdition(row)));
          const holdEmails = new Set(held.map((row) => row.email.toLowerCase()));
          const ready = remaining.filter((row) => !holdEmails.has(row.email.toLowerCase()));
          if (!ready.length) throw new Error("No non-responders have the selected material available. Nothing was prepared.");
          messageIds = ready.map((row) => row.messageId);
          expectedMaterialSignatures = Object.fromEntries(preview.rows
            .filter((row) => !holdEmails.has(row.email.toLowerCase()))
            .map((row) => [row.email.toLowerCase(), row.signature]));
          waiting=remaining.filter(r=>holdEmails.has(r.email.toLowerCase()));
          if(choice==="newer") minimum=preview.newestPeriods;
        }
        detail = await api("create_follow_up", {
          batchId: followUp.batchId, text: FOLLOW_UP_DEFAULT,
          includeAttachments: !!document.getElementById("followUpAttach")?.checked,
          materialFamilyIds, attachmentIds, messageIds, expectedMaterialSignatures, held:waiting, minimum, waitForCurrent:button.dataset.materialChoice==="newer",
        });
        sendTiming = "now"; scheduleDate = ""; scheduleTime = "07:30"; continuationTime = "07:30";
        deliveryPlan = null; deliveryPlanKey = ""; deliveryPlanError = "";
        cursor = 0; forceDetail = false; commonBaseline = null; dirty = false;
        await requestCapacityPlan();
        composerView();
        if(waiting.length) notice(waiting.length+" waiting. "+waitingNotice);
      } catch (e) { button.disabled = false; notice(`Nothing has been sent. ${e.message}`, true); }
      return;
    }
    if (action === "follow-up-discard") {
      const childId = button.dataset.id || followUpChild?.id;
      const parentId = button.dataset.parent || followUp?.batchId;
      if (saving) { notice("Please wait for your edit to finish saving."); return; }
      const message = button.dataset.restart
        ? "Discard this unapproved follow-up and return to attachment selection? Its wording edits and recipient selections will be lost. The original sent email is kept."
        : "Discard this unapproved follow-up draft and its edits? The original sent email is kept. You will return to attachment selection and can prepare a replacement.";
      if (!childId || !parentId || !confirm(message)) return;
      button.disabled = true;
      try {
        await api("discard_draft", { batchId: childId });
        dirty = false; commonBaseline = null; batchPreviewCache.delete(childId);
        await openFollowUp(parentId);
      }
      catch (e) { button.disabled = false; notice(e.message, true); }
      return;
    }
    if (action === "connect") {
      button.disabled = true;
      try { const batchId = new URL(location.href).searchParams.get("emailBatch") || (detail && detail.batch && detail.batch.id) || ""; const r = await api("connect", { returnTo: emailUrl(batchId, true) }); location.assign(r.authorizeUrl); }
      catch (e) { connectView(e.message); }
      return;
    }
    if (action === "material-review-cancel") {
      const panel = document.getElementById("emailMaterialReview");
      if (panel) { panel.hidden = true; panel.innerHTML = ""; }
      materialReviewSnapshot = "";
      return;
    }
    if (action === "remove-review-contact") {
      const review = preparationReview, list = sourceList, crd = button.dataset.crd;
      const row = review?.blocked.find((item) => String(item.crd) === crd);
      if (preparationBusy || !list?.id || !row || !global.Dial?.removeFromList) return;
      if (!global.confirm(`Remove ${row.name || "this contact"} from "${list.name || "saved list"}"?`)) return;
      const newerOnly = waitForCurrent();
      preparationBusy = true;
      button.disabled = true;
      try {
        await global.Dial.removeFromList(list.id, crd, list.ownerId);
        if (sourceList !== list || !button.isConnected) return;
        const keep = (item) => String(item.contactId || item.crd) !== crd;
        recipients = recipients.filter(keep);
        savedListExclusions = savedListExclusions.filter(keep);
        const count = document.getElementById("emailKeptCount");
        if (count) count.textContent = keptRecipients().length+savedListExclusions.length;
        const domains = document.getElementById("emailDomainPicker");
        if (domains) domains.innerHTML = domainPicker();
        paintMixed();
        showPreparationReview({ ...review, selected: review.selected - 1, blocked: review.blocked.filter(keep),
          key: JSON.stringify(preparationInputs()) }, newerOnly);
        notice(`Removed ${row.name || "the contact"} from "${list.name || "saved list"}".`);
      } catch (error) {
        if (button.isConnected) notice(error.message, true);
      } finally {
        button.disabled = false;
        preparationBusy = false;
      }
      return;
    }
    if (action === "review-preparation") return prepareEmail(button, false);
    if (action === "prepare-reviewed") return prepareEmail(button, true);
    if (action === "edit-preparation") {
      if (!recipients.length) { shell().hidden = true; return; }
      clearPreparationReview();
      notice("");
      document.getElementById("emailCreateButton").focus();
      return;
    }
    if (action === "pick") {
      if (!await saveOne()) return;
      cursor = Number(button.dataset.index) || 0; composerView(); return;
    }
    if (action === "step") {
      if (!await saveOne()) return;
      const next = cursor + (Number(button.dataset.by) || 0);
      if (next >= 0 && next < detail.messages.length) { cursor = next; composerView(); }
      return;
    }
    if (action === "drop-recipient") {
      const name = button.dataset.name;
      if (!confirm(`Remove ${name} from this batch?

They stay on your call list and keep their history — this only takes them out of this email.`)) return;
      if (!await saveOne()) return;
      try {
        detail = await api("remove_recipient", { batchId: detail.batch.id, messageId: button.dataset.id });
        deliveryPlan = null; deliveryPlanKey = ""; deliveryPlanError = "";
        await requestCapacityPlan();
        cursor = Math.min(cursor, detail.messages.length - 1);
        composerView();
      } catch (e) { notice(e.message, true); }
      return;
    }
    if (action === "next-failed") {
      // Walks the messages that actually failed to send, wrapping, so pressing
      // it repeatedly steps through them instead of sticking on the first.
      forceDetail = true;
      const n = detail.messages.length;
      for (let step = 1; step <= n; step++) {
        const i = (cursor + step) % n;
        if (detail.messages[i].failureMessage) { cursor = i; composerView(); return; }
      }
      composerView();
      return;
    }
    if (action === "next-behind") {
      if (!await saveOne()) return;
      const n = detail.messages.length;
      for (let step = 1; step <= n; step++) {
        const i = (cursor + step) % n;
        if ((detail.messages[i].validation && detail.messages[i].validation.warnings || [])
            .some((w) => w.code === "behind_common_text")) { cursor = i; composerView(); return; }
      }
      return;
    }
    if (action === "next-problem") {
      if (!await saveOne()) return;
      // Wrap from wherever they are, so pressing it repeatedly walks the
      // blocked messages rather than sticking on the first one.
      const n = detail.messages.length;
      for (let step = 1; step <= n; step++) {
        const i = (cursor + step) % n;
        if ((detail.messages[i].validation && detail.messages[i].validation.errors || []).length) {
          cursor = i; composerView(); return;
        }
      }
      return;
    }
    /* Back to the wording compliance approved.
     *
     * The safety net that makes the rest of this bearable. A rep who is nervous
     * about touching the common text is a rep who works around the tool; one
     * click back to the published template makes experimenting cheap, which is
     * usually better than making it hard.
     *
     * The text comes from the SERVER's copy of the template, not from anything
     * the page is holding, so "approved" means approved.
     */
    if (action === "restore-common") {
      const approved = detail.approvedText;
      if (!approved) return notice("The approved wording for this template could not be loaded.", true);
      if (!confirm("Replace the common subject and body with the approved template wording?"
        + String.fromCharCode(10, 10)
        + "Emails you edited individually keep their own text.")) return;
      try {
        notice("Restoring…");
        detail = await api("update_common", { batchId: detail.batch.id,
          subject: approved.subject, bodyText: approved.bodyText, bodyRichHtml: approved.bodyRichHtml || "" });
        composerView();
        notice("Restored to the approved wording.");
      } catch (e) { notice(e.message, true); }
      return;
    }
    /* Force the common wording onto everybody, individual edits included.
     *
     * Destructive and irreversible, so it is confirmed by COUNT and by name --
     * "overwrite 2 emails" is answered yes reflexively, while seeing whose
     * wording is about to be discarded is not.
     */
    if (action === "apply-all") {
      const own = detail.messages.filter((x) => x.subjectOverridden || x.bodyOverridden);
      const names = own.map((x) => x.recipientName || x.recipientEmail);
      if (!own.length) return;
      if (!confirm(`Replace the wording on all ${detail.messages.length} emails?`
        + String.fromCharCode(10, 10)
        + `${own.length} email${own.length === 1 ? " was" : "s were"} edited individually and `
        + `will LOSE that wording: ${names.slice(0, 6).join(", ")}`
        + `${names.length > 6 ? `, and ${names.length - 6} more` : ""}.`
        + String.fromCharCode(10, 10) + `This cannot be undone.`)) return;
      try {
        notice("Applying to everybody…");
        detail = await api("update_common", { batchId: detail.batch.id, overwriteAll: true,
          subject: document.getElementById("emailCommonSubject").value,
          bodyText: document.getElementById("emailCommonBody").value, bodyRichHtml: richValue("emailCommonBody") });
        composerView();
        notice(`Applied to all ${detail.messages.length}. ${own.length} individual `
          + `edit${own.length === 1 ? " was" : "s were"} replaced.`);
      } catch (e) { notice(e.message, true); }
      return;
    }
    if (action === "save-common") {
      try {
        notice("Applying common edits…");
        detail = await api("update_common", { batchId: detail.batch.id,
          subject: document.getElementById("emailCommonSubject").value,
          bodyText: document.getElementById("emailCommonBody").value, bodyRichHtml: richValue("emailCommonBody") });
        composerView();
        // Naming them is the point. "Applies to non-overridden emails" is true
        // and unreadable; "Chen, Whitfield and Okafor kept their own wording"
        // is the same fact in a form a rep will act on.
        // A deletion is the mistake a spell-checker cannot see, and the likelier
        // one: tidy up the greeting, lose {{first_name}}, and every email in the
        // batch now opens "Hi ,".
        const gone = detail.removedTokens || [];
        if (gone.length) {
          notice(`Heads up — your edit removed ${gone.map((t) => `{{${t}}}`).join(", ")}`
            + ` from the approved wording. That is fine if you meant it.`, true);
        }
        const kept = detail.keptOwnText || [];
        if (kept.length) notice(`${kept.length} kept their own wording and did NOT get this change: `
          + kept.slice(0, 3).map((k) => k.name).join(", ") + (kept.length > 3 ? `, +${kept.length - 3} more` : ""), true);
      } catch (e) { notice(e.message, true); } return;
    }
    if (action === "reset-one") {
      if(!confirm("Revert to the shared message? This replaces your edits for this person.")) return;
      const m = detail.messages[cursor];
      try { detail = await api("update_message", { batchId: detail.batch.id, messageId: m.id,
        resetSubject: true, resetBody: true, reviewed: false }); composerView(); }
      catch (e) { notice(e.message, true); } return;
    }
    // "Check batch" was removed. It re-ran exactly the validation that approval
    // runs -- approval refuses on any error -- so it could not catch anything,
    // and every edit already re-validates on its way back from the server. Two
    // buttons in this footer also fit a phone; three did not.
    //
    // The server op remains, reachable as ?op=validate, for diagnosing a batch
    // that looks stuck without having to approve it to find out why.
    if (action === "approve-drafts" || action === "approve-send") {
      if(saving||dirty)return notice("Save the edited message before approving this batch.",true);
      // Unapplied common edits are the one way to send text nobody meant to
      // send: the box shows the new wording, the messages carry the old, and
      // the preview agrees with the messages. Refused rather than warned about,
      // because a warning at this point is one more thing to click past.
      if (commonDirty()) {
        return notice("You have unapplied changes to the common template. "
          + "Press Apply first, or restore the approved wording.", true);
      }
      const mode = action === "approve-send" ? "send" : "drafts", b = detail.batch;
      if (mode === "send") {
        if (approvalPreparing) return;
        approvalPreparing = true;
        button.disabled = true;
        button.textContent = "Preparing approval…";
        notice("Refreshing the daily delivery plan…");
        try { await requestCapacityPlan({ force: true }); }
        finally {
          approvalPreparing = false;
          // requestCapacityPlan paints while this flag is still true. Paint
          // once more after releasing it so a timeout/error/cancel can never
          // leave the underlying button labelled "Preparing approval…".
          paintCapacityPlanNodes();
        }
        const capacityProblem = sendBlockedReason(b);
        if (capacityProblem) {
          button.disabled = false;
          return notice(capacityProblem, true);
        }
        notice("");
      }
      const timing = mode === "send" ? scheduleCheck(b) : { date: null, error: "", quarter: "" };
      if (timing.error || timing.quarter) return notice(timing.error || timing.quarter, true);
      openApprovalReview(mode, b, timing);
      button.disabled = false;
      return;
    }
    if (action === "review-reschedule") {
      try {
        const previousTime = detail.batch.scheduledForUtc || detail.batch.sendNotBeforeUtc;
        detail = await api("review_schedule", { batchId: detail.batch.id });
        deliveryPlan = null; deliveryPlanKey = ""; deliveryPlanError = "";
        sendTiming = "later";
        if (previousTime) {
          const p = easternParts(new Date(previousTime));
          scheduleDate = `${p.year}-${p.month}-${p.day}`; scheduleTime = `${p.hour}:${p.minute}`;
        }
        composerView();
      } catch (e) { notice(e.message, true); }
      return;
    }
    if(action==="review-bounces"){
      const rows=detail.messages.filter(m=>m.bounceKind==="hard").map(m=>({
        name:m.recipientName,email:m.recipientEmail,reason:m.bounceReason||"Hard bounce"
      }));
      return recipientGroup("Bounced addresses · "+rows.length,rows);
    }
    if (["pause", "cancel", "retry"].includes(action)) {
      const actual = action === "pause" && detail.batch.status === "paused" ? "resume" : action;
      const reviewedHardBounces=detail.messages.filter(m=>m.bounceKind==="hard").length;
      if(actual==="resume" && !confirm((reviewedHardBounces?reviewedHardBounces+" hard bounce"+(reviewedHardBounces===1?"":"s")+" recorded. ":"")+
        "Resume only the remaining approved emails? Already submitted messages will not be resent. Suppressed addresses are excluded."))return;
      if (actual === "cancel" && !confirm("Cancel every email that has not already been submitted? Sent emails will not be recalled.")) return;
      // Stop the ticker before the round trip, not after. Cancelling inside the
      // send window used to leave it counting down for another second or two,
      // which is precisely the moment a rep needs to be told it stopped.
      if (actual === "cancel") { clearInterval(tickTimer); notice("Cancelling…"); }
      clearTimeout(pollTimer);
      const before=detail;
      button.disabled=true;
      try {
        const result=await api(actual,{batchId:before.batch.id,...(actual==="resume"?{reviewedHardBounces}:{})});
        refreshBatchAlerts();
        if(detail===before&&!shell().hidden){detail=result;composerView();}
      } catch (e) {
        if(detail===before&&!shell().hidden){notice(e.message,true);schedulePoll();}
      } finally {button.disabled=false;}
      return;
    }
    if (action === "open-batch") {
      const body=button.closest(".eh-body");
      if(body)returnToHistory={id:button.dataset.id,top:body.scrollTop};
      await openBatchById(button.dataset.id, true);
    }
  }


  document.addEventListener("change", (event) => {
    if (event.target.name === "emailReviewSelection") {
      if (event.target.checked) reviewSelected.add(event.target.value);
      else reviewSelected.delete(event.target.value);
      return;
    }
    if (event.target.name === "emailTiming") {
      sendTiming = event.target.value === "later" ? "later" : "now";
      deliveryPlanSequence += 1;
      deliveryPlan = null; deliveryPlanKey = ""; deliveryPlanError = "";
      deliveryPlanLoading = false;
      composerView();
      const first = document.getElementById("emailScheduleDate");
      if (sendTiming === "later" && first) first.focus();
      return;
    }
    if (["emailScheduleDate", "emailScheduleTime", "emailContinuationTime"].includes(event.target.id)) {
      // Do not rebuild the composer here. Native date/time controls emit
      // change while their segmented editor is still active; replacing their
      // DOM at that moment discards focus and whichever segment the rep was
      // typing. Update state and the validation sentence in place instead.
      syncScheduleInputs(); return;
    }
    if (event.target.id === "docFiles") {
      for (const file of [...(event.target.files || [])]) {
        const row = suggestMaterial(file);
        if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
          row.status = "invalid"; row.error = "Only PDF files can be published.";
        }
        materialQueue.push(row);
      }
      reconcileMaterialQueue();
      docsView();
      const first = document.querySelector(".email-material-upload input");
      if (first) first.focus();
      return;
    }
    if(event.target.matches(".strategy-policy select[data-limit]")){
      const policy=catalog.materialRoutes??={rules:[]};
      (policy.strategyLimits??={})[event.target.dataset.limit]=event.target.value;
      return;
    }
    const routeRow = event.target.closest(".email-route-row");
    if (routeRow && event.target.dataset.routeField) {
      const rules = (((catalog || {}).materialRoutes || {}).rules || []);
      const rule = rules.find((item) => String(item.domain || "") === String(routeRow.dataset.routeKey || ""));
      if (rule) {
        if (event.target.dataset.routeField === "domain") {
          rule.domain = event.target.value.trim().toLowerCase(); routeRow.dataset.routeKey = rule.domain;
          const remove = routeRow.querySelector('[data-email="route-remove"]');
          if (remove) remove.dataset.domain = rule.domain;
        } else rule.channel = event.target.value;
      }
      return;
    }
    const row = event.target.closest("[data-upload-row]");
    if (row && event.target.dataset.uploadField) {
      const item = materialQueue[Number(row.dataset.uploadRow)];
      if (item) {
        item[event.target.dataset.uploadField] = event.target.value;
        reconcileMaterialQueue();
        docsView();
      }
    }
  }, true);

  document.addEventListener("input", (event) => {
    if (["emailScheduleDate", "emailScheduleTime", "emailContinuationTime"].includes(event.target.id)) {
      syncScheduleInputs();
    } else if (event.target.id === "materialSearch") {
      materialSearch = event.target.value;
      const slot = document.querySelector(".email-material-library");
      if (slot) slot.innerHTML = libraryHtml((catalog && catalog.documents) || []);
    } else if (event.target.id === "routeSearch") {
      routeSearch = event.target.value;
      const slot = document.querySelector(".email-route-card");
      if (slot) {
        const cursorAt = event.target.selectionStart;
        slot.outerHTML = routesHtml();
        const next = document.getElementById("routeSearch");
        if (next) { next.focus(); next.setSelectionRange(cursorAt, cursorAt); }
      }
    }
  }, true);

  document.addEventListener("click", async (event) => {
    // Native <details> disclosures do not close when their user clicks away.
    // This menu behaves like the rest of the app's popovers: a click anywhere
    // outside it dismisses it before the clicked control performs its action.
    if (event.target.classList && event.target.classList.contains("email-material-preview")) {
      closeMaterialPreview(); return;
    }

    const openOther = document.querySelector(".email-other[open]");
    if (openOther && !openOther.contains(event.target)) openOther.open = false;

    const direct = event.target.closest("[data-email]");
    if (direct) {
      /* preventDefault CANCELS A CHECKBOX.
       *
       * This dispatcher was written for buttons and links, where suppressing
       * the default is right. On an <input type=checkbox> it stops the browser
       * applying the tick -- so the handler then read `checked` and got the
       * value from BEFORE the click, concluded the box was being un-ticked, and
       * saved nothing. The teammate picker looked completely inert: the box
       * flickered and the list came back unchanged.
       */
      const toggle = (direct.tagName === "INPUT"
          && /^(checkbox|radio)$/i.test(direct.type || ""))
        // A <summary> needs its default too, or the disclosure never opens.
        || direct.tagName === "SUMMARY";
      if (!toggle) event.preventDefault();
      event.stopPropagation();
      act(direct);
      return;
    }
    const legacy = event.target.closest('[data-contact="email"], [data-dial="mailed"], [data-mail], [data-sess-mail]');
    if (!legacy || !global.AdvisorEmailData) return;
    event.preventDefault(); event.stopPropagation();
    const id = legacy.dataset.advisor || legacy.dataset.crd || legacy.dataset.mail || legacy.dataset.sessMail;
    // Awaited: see the note on open-list above.
    const recipient = await global.AdvisorEmailData.recipientFor(id);
    if (recipient) open([recipient]);
  }, true);

  const params = new URLSearchParams(location.search);
  const linkedBatch = params.get("emailBatch") || "";
  if (linkedBatch) setTimeout(() => {
    if(viewRequest)return;
    history.replaceState({ emailBatch: linkedBatch }, "", emailUrl(linkedBatch, false));
    openBatchById(linkedBatch, false);
  }, 0);
  else if (params.get("email") === "connected") setTimeout(() => {
    history.replaceState(null, "", emailUrl("", false)); openHistory();
  }, 0);
  else if (params.get("email") === "error") setTimeout(() => { shell().hidden = false; connectView(params.get("message") || "Microsoft connection failed."); }, 0);
  global.addEventListener("popstate", async () => {
    const id = new URL(location.href).searchParams.get("emailBatch");
    const back=document.getElementById("emailComposerBack");
    if(back&&!back.hidden){
      const current=detail?.batch?.id;
      if(id&&id===current)return;
      await act(back.querySelector('[data-email="close"]'));
      if(!back.hidden){
        if(current)history.pushState({emailBatch:current},"",emailUrl(current,false));
        return;
      }
      if(id)history.replaceState({emailBatch:id},"",emailUrl(id,false));
    }
    if(id)await openBatchById(id,false);
  });

  // Opens a management screen directly, with no batch and no recipients. The
  // admin screens were previously reachable only from the compose setup view,
  // which needs a selected list -- so an administrator whose job is publishing
  // templates and PDFs had to first pretend to email somebody.
  //
  // isAdmin is asked of the server; the boolean the catalog returns is only
  // what decides whether to DRAW the entry, and every write is checked again
  // server-side regardless of what the page believes.
  /* Where "Back" goes from an admin list.
   *
   * templatesView and docsView are reachable two ways: from a composer (there
   * is a batch behind them) and from Settings (there is not). The second case
   * used to close the sheet outright, which made Back and Close the same
   * button and lost the panel the administrator came from.
   */
  let adminReturn = null;

  async function openAdmin(which, onBack) {
    if(!leaveTemplate()) return;
    const request=++viewRequest;
    cleanEmailUrl();
    clearTimeout(pollTimer); clearInterval(tickTimer); clearTimeout(deliveryPlanTimer);
    adminReturn = typeof onBack === "function" ? onBack : null;
    shell().hidden = false;
    document.getElementById("emailTitle").textContent = "Loading…";
    document.getElementById("emailBody").innerHTML = "";
    try {
      await loadCatalog();
      if(request!==viewRequest)return;
      if (!catalog.isAdmin) {
        document.getElementById("emailTitle").textContent = "Not available";
        document.getElementById("emailBody").innerHTML =
          `<p class="email-error">This area is limited to email administrators.</p>`;
        return;
      }
      detail = null; cursor = 0;
      if (which === "bounces") return await openBounceReport(request);
      if (which === "health") return openHealth();
      if (which === "caps") return openDailyCaps();
      return which === "templates" ? templatesView() : docsView();
    } catch (e) {
      document.getElementById("emailTitle").textContent = "Not available";
      document.getElementById("emailBody").innerHTML = `<p class="email-error">${esc(e.message)}</p>`;
    }
  }

  // Cached so the Settings panel can decide whether to draw the admin rows
  // without a round trip every time it opens.
  let adminKnown = null;
  async function isAdmin() {
    if (adminKnown !== null) return adminKnown;
    try { adminKnown = !!(await loadCatalog()).isAdmin; } catch { adminKnown = false; }
    return adminKnown;
  }

  // Settings may be the first email-related screen opened in a session. Use a
  // small authenticated response rather than making its colleague picker wait
  // for templates, documents, mailbox status, and capacity to load.
  async function loadSettingsData() {
    const data = await api("settings", null, "GET");
    adminKnown = !!data.isAdmin;
    settingsInternalRecipients = Array.isArray(data.internalRecipients)
      ? data.internalRecipients : [];
    return { isAdmin: adminKnown, internalRecipients: settingsInternalRecipients };
  }

  async function mountSignatureSettings(host) {
    if (!host) return;
    const previewOpen = !!host.querySelector(".signature-preview")?.open;
    host.innerHTML = '<p class="set-sub">Loading signature...</p>';
    try {
      const data = await api("signature_settings", null, "GET");
      if (!host.isConnected) return;
      host.innerHTML = `<label class="set-row">Designations after my name
          <input type="text" data-signature-designation maxlength="80" value="${esc(data.designation || "")}" placeholder="e.g. CIMA®"></label>
        <button type="button" class="set-btn" data-signature-save-designation>Save designations</button>
        <p class="set-sub">Shown after your Microsoft 365 name in new emails. Existing prepared and scheduled messages keep their saved signature.</p>
        <label class="set-radio signature-photo-toggle"><input type="checkbox"
          data-signature-toggle${data.enabled ? " checked" : ""}${!data.photoAvailable && !data.enabled ? " disabled" : ""}>
          Include my photo</label>
        <p class="set-sub">Off by default. Applies to new emails; existing batches keep their signature.</p>
        <div class="signature-photo-controls">
          ${data.photoAvailable ? `<img class="signature-photo-thumbnail" src="${esc(data.photoUrl)}" alt="Your selected signature photo">` : ""}
          <div><button type="button" class="set-btn" data-signature-upload>${data.photoAvailable ? "Replace photo" : "Choose photo"}</button>
          ${data.photoAvailable ? '<button type="button" class="set-btn" data-signature-adjust>Adjust photo</button>' : ""}
          ${data.photoAvailable ? `<a class="set-btn" href="${esc(data.photoUrl)}" download="${esc(data.photoDownloadName)}">Download photo for Outlook</a>` : ""}
          ${data.custom ? `<button type="button" class="set-btn" data-signature-reset>${data.websitePhotoAvailable ? "Use website photo" : "Remove uploaded photo"}</button>` : ""}
          <input type="file" data-signature-file accept="image/jpeg,image/png,image/webp" hidden>
          <p class="set-sub">${data.custom ? "Your uploaded photo" : data.photoAvailable ? "Photo supplied from the EIC website" : "No website photo is available for your account"}.</p></div>
        </div>
        <details class="signature-outlook-help"><summary>Use this photo in Outlook</summary>
          <p class="set-sub">Download the photo, then insert the saved file in Outlook's signature editor. Copying the browser preview can lose the photo or its layout.</p>
          <p class="set-sub">New Outlook / web: Settings > Accounts > Signatures. Classic Outlook: File > Options > Mail > Signatures, then use the picture button. Keep the image's aspect ratio when resizing.</p>
          <a href="https://support.microsoft.com/en-us/outlook/mail/how-to-add-and-change-an-email-signature-in-outlook" target="_blank" rel="noopener noreferrer">Microsoft's signature instructions</a>
        </details>
        <div class="signature-crop" hidden></div>
        ${data.connected ? `<details class="signature-preview"${previewOpen ? " open" : ""}><summary>Preview signature</summary>
          <div>${previewWithImages(data.previewHtml, data.images)}</div></details>`
          : '<p class="set-sub">Connect Microsoft 365 to preview your name and contact details.</p>'}
        <p class="set-sub signature-photo-status" role="status"></p>`;
      const status = host.querySelector(".signature-photo-status");
      const run = async (action) => {
        host.querySelectorAll("button,input").forEach((el) => { el.disabled = true; });
        status.textContent = "Saving...";
        try {
          await action();
          catalog = null; // New-email previews must reload the saved signature setting.
          await mountSignatureSettings(host);
          if (host.isConnected) host.querySelector(".signature-photo-status").textContent = "Saved.";
        } catch (error) {
          if (!host.isConnected) return;
          host.querySelectorAll("button,input").forEach((el) => { el.disabled = false; });
          const toggle = host.querySelector("[data-signature-toggle]");
          toggle.checked = data.enabled; toggle.disabled = !data.photoAvailable && !data.enabled;
          status.textContent = error.message || "The signature could not be saved.";
          status.classList.add("bad");
        }
      };
      host.querySelector("[data-signature-save-designation]").onclick = () => run(() =>
        global.Dial.saveSettings({ signatureDesignation: host.querySelector("[data-signature-designation]").value.trim() }));
      host.querySelector("[data-signature-toggle]").onchange = (event) => {
        const enabled = event.target.checked;
        run(() => global.Dial.saveSettings({ signaturePhotoEnabled: enabled ? "1" : "0" }));
      };
      const fileInput = host.querySelector("[data-signature-file]");
      host.querySelector("[data-signature-upload]").onclick = () => fileInput.click();
      fileInput.onchange = () => {
        const file = fileInput.files[0];
        if (!file) return;
        run(async () => {
          if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size > 10 * 1024 * 1024)
            throw new Error("Choose a JPEG, PNG, or WebP photo smaller than 10 MB.");
          const image = await new Promise((resolve, reject) => {
            const element = new Image(), url = URL.createObjectURL(file);
            element.onload = () => { URL.revokeObjectURL(url); resolve(element); };
            element.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That photo could not be opened.")); };
            element.src = url;
          });
          const scale = Math.min(1, 320 / Math.max(image.naturalWidth, image.naturalHeight));
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(image.naturalWidth * scale); canvas.height = Math.round(image.naturalHeight * scale);
          const context = canvas.getContext("2d");
          context.fillStyle = "#ffffff"; context.fillRect(0, 0, canvas.width, canvas.height);
          context.drawImage(image, 0, 0, canvas.width, canvas.height);
          const dataBase64 = canvas.toDataURL("image/jpeg", 0.9).split(",")[1];
          await api("put_signature_photo", { dataBase64 });
        });
      };
      const reset = host.querySelector("[data-signature-reset]");
      if (reset) reset.onclick = () => run(() => api("reset_signature_photo", {}));
      const adjust = host.querySelector("[data-signature-adjust]");
      if (adjust) adjust.onclick = async () => {
        adjust.disabled = true;
        const editor = host.querySelector(".signature-crop");
        editor.hidden = false;
        editor.innerHTML = '<p class="set-sub" role="status">Loading original photo...</p>';
        try {
          const image = await new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error("The original photo could not be loaded. Please try again."));
            img.src = data.originalPhotoUrl;
          });
          if (!host.isConnected || editor.hidden) return;
          editor.innerHTML = `<p class="set-sub">Drag to position your photo, or focus it and use the arrow keys.</p>
            <canvas width="264" height="336" tabindex="0" role="img" aria-label="Photo crop. Use arrow keys to reposition."></canvas>
            <label class="signature-crop-zoom">Zoom <input type="range" min="1" max="3" step="0.01" value="1" aria-label="Photo zoom"></label>
            <p class="set-sub">Signature-size preview</p>
            <div class="signature-crop-preview">${data.cropPreviewHtml ? previewWithImages(data.cropPreviewHtml, data.cropImages) : '<img width="88" alt="Cropped signature photo">'}</div>
            <p class="set-sub">Saving does not turn your photo on or change existing batches.</p>
            <div><button type="button" class="set-btn" data-crop-save>Save crop</button>
            <button type="button" class="set-btn" data-crop-reset>Reset to original</button>
            <button type="button" class="set-btn" data-crop-cancel>Cancel</button></div>`;
          const canvas = editor.querySelector("canvas"), ctx = canvas.getContext("2d");
          const slider = editor.querySelector("input"), preview = editor.querySelector(".signature-crop-preview img");
          const base = Math.max(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight);
          let zoom = data.crop?.zoom || 1, x = data.crop?.x || 0, y = data.crop?.y || 0, pointer = null;
          slider.value = String(zoom);
          const draw = () => {
            const width = image.naturalWidth * base * zoom, height = image.naturalHeight * base * zoom;
            x = Math.max(-(width - canvas.width) / 2, Math.min((width - canvas.width) / 2, x));
            y = Math.max(-(height - canvas.height) / 2, Math.min((height - canvas.height) / 2, y));
            ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(image, (canvas.width - width) / 2 + x, (canvas.height - height) / 2 + y, width, height);
            if (preview) preview.src = canvas.toDataURL("image/jpeg", 0.9);
          };
          slider.oninput = () => { zoom = Number(slider.value); draw(); };
          canvas.onpointerdown = (event) => {
            if (event.button !== 0) return;
            pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
            canvas.setPointerCapture(event.pointerId); canvas.focus();
          };
          canvas.onpointermove = (event) => {
            if (!pointer || pointer.id !== event.pointerId) return;
            const rect = canvas.getBoundingClientRect();
            x += (event.clientX - pointer.x) * canvas.width / rect.width;
            y += (event.clientY - pointer.y) * canvas.height / rect.height;
            pointer.x = event.clientX; pointer.y = event.clientY; draw();
          };
          canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = () => { pointer = null; };
          canvas.onkeydown = (event) => {
            const moves = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] };
            if (!moves[event.key]) return;
            event.preventDefault(); x += moves[event.key][0]; y += moves[event.key][1]; draw();
          };
          editor.querySelector("[data-crop-reset]").onclick = () => { zoom = 1; x = y = 0; slider.value = "1"; draw(); };
          editor.querySelector("[data-crop-cancel]").onclick = () => { editor.hidden = true; adjust.focus(); };
          editor.querySelector("[data-crop-save]").onclick = () => run(() => api("put_signature_photo", {
            dataBase64: canvas.toDataURL("image/jpeg", 0.9).split(",")[1], sourceHash: data.originalPhotoHash,
            crop: { zoom, x, y },
          }));
          draw();
        } catch (error) { editor.textContent = error.message || "The photo editor could not be opened."; }
        finally { adjust.disabled = false; }
      };
    } catch (error) {
      if (host.isConnected) host.innerHTML = `<p class="set-sub bad">Could not load your signature: ${esc(error.message)}.</p>`;
    }
  }

  // Exposed for the Settings panel's "copy a colleague" picker: the catalog is
  // fetched here, and the list is the server's, not the client's.
  const internalRecipients = () => settingsInternalRecipients
    || (catalog && catalog.internalRecipients) || [];
  /* The approved document list, for the one-to-one reply and follow-up
   * composers on the advisor profile.
   *
   * Exposed rather than re-fetched: this catalog is already the server's
   * answer, and a second copy could come to disagree with the bulk composer's
   * picker about what a rep may attach. Empty until the catalog loads, which is
   * harmless -- the file picker beside it still works, and the server validates
   * every document id regardless of what the client offered. */
  const documents = () => (catalog && catalog.documents) || [];
  let refreshBatchAlerts=()=>{};
  function installNotifications() {
    const bell=document.querySelector("#workQueueBtn,#workBtn");
    if(!bell) return;
    const panel=document.createElement("dialog");
    panel.className="campaign-inbox";
    panel.setAttribute("aria-label","Notifications");
    document.body.append(panel);
    let items=[],filter="All",busy=false,legacy=false,failed=false;
    const shown=x=>!x.hiddenUntil||x.hiddenUntil<=Date.now();
    const visible=()=>items.filter(shown);
    const groups=["All","Attention","Sync","Ready","Due","Later"];
    const category=x=>["mailbox_sync_failed","mailbox_reconnect"].includes(x.reason)?"Sync":x.group;
    bell.classList.add("mail-bell");
    bell.innerHTML='<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M5 10a7 7 0 0 1 14 0c0 6 3 6 3 8H2c0-2 3-2 3-8M10 21q2 2 4 0"/></svg>'+ (bell.id==="workBtn"?'<span id="workCount" hidden></span>':"");
    function count(){
      const n=visible().length;
      bell.hidden=false;
      bell.dataset.count=failed?"!":n>99?"99+":n||"";
      bell.dataset.urgent=visible().some(i=>i.group==="Attention");
      bell.title=failed?"Refresh notifications":"Notifications · "+n+" open";
      bell.setAttribute("aria-label",bell.title);
    }
    function render(){
      const subset=g=>items.filter(x=>g==="Later"?!shown(x):shown(x)&&(g==="All"||g===category(x)));
      const rows=subset(filter);
      const top=panel.querySelector("main")?.scrollTop||0;
      panel.innerHTML=`<header><h2>Notifications</h2><button data-inbox="close" aria-label="Close">×</button></header>
        <nav>${groups.filter(g=>g!=="Sync"||subset(g).length||filter===g).map(g=>`<button data-inbox="filter" data-group="${g}" aria-pressed="${filter===g}">${g==="Sync"?"Sync issues":g} ${subset(g).length}</button>`).join("")}</nav>
        <main>${failed&&!rows.length?"Notifications unavailable. Try refreshing.":rows.length?"":filter==="All"?"You’re caught up.":"No "+filter.toLowerCase()+" items."}
        ${rows.map(x=>`<article data-id="${esc(x.id)}"><small class="${x.group}">${esc(x.reasonLabel||x.group)}</small>
          <strong>${esc(x.batchName||x.name||x.advisorName||x.advisorEmail||x.mailbox||x.label||"Review activity")}</strong>
          ${x.detail?`<p>${esc(x.detail)}</p>`:""}${x.dueAt?`<p>Due ${esc(new Date(x.dueAt).toLocaleDateString())}</p>`:""}
          <div>${filter==="Later"?(x.kind==="reminder" && Date.parse(x.dueAt)>Date.now()?'<button data-inbox="dismiss">Mark complete</button>':'<button data-inbox="restore">Restore</button>'):`
            <button data-inbox="review">${x.kind==="reminder"?"Open advisor":x.reason==="mailbox_reconnect"?"Reconnect Microsoft 365":x.reason==="mailbox_sync_failed"?"Check status":x.reason==="batch_delivery_warning"?"Review paused batch":x.group==="Ready"?"Review "+esc(x.platformName||"remaining")+" emails":x.group==="Due"?"Review non-responders":"Review"}</button>
            ${x.reason==="batch_delivery_warning"?"":'<button data-inbox="later">Tomorrow</button>'}${x.group==="Attention"?"":x.kind==="reminder"?'<button data-inbox="dismiss">Mark complete</button>':'<button data-inbox="dismiss">Dismiss</button>'}`}</div></article>`).join("")}</main>
        <footer><button data-inbox="legacy">All work items</button><button data-inbox="refresh">Refresh</button></footer><p role="status"></p>`;
      panel.querySelector("main").scrollTop=top;
      if(failed)panel.querySelector('[role="status"]').textContent="Showing the last available items. Check your connection and refresh.";
    }
    function show(){
      document.querySelector(".mail-brief")?.remove();
      render();if(!panel.open)panel.showModal();
    }
    async function refresh(brief=false){
      if(busy)return;
      busy=true;
      const existing=panel.querySelector('[role="status"]');
      if(existing)existing.textContent="Checking notifications…";
      try{
        const data=await api("notifications",null,"GET");
        items=data.items.sort((a,b)=>groups.indexOf(a.group)-groups.indexOf(b.group) || String(a.dueAt||"").localeCompare(String(b.dueAt||"")));
        failed=false;
      }catch{failed=true;}
      finally{busy=false;count();if(panel.open)render();}
      const tasks=visible().filter(x=>x.group!=="Attention"||x.kind==="batch"||x.kind==="account");
      if(!brief||!tasks.length||failed||panel.open||document.querySelector("#emailComposerBack:not([hidden]),dialog[open],.mail-brief"))return;
      const key="mail-brief-"+new Date().toDateString()+"-"+tasks.map(x=>x.id.slice(0,8)).join("-");
      try{if(localStorage.getItem(key))return;localStorage.setItem(key,"1");}catch{return;}
      const n=document.createElement("aside");
      n.className="mail-brief";n.setAttribute("role","status");
      n.innerHTML=`<strong>${tasks.some(x=>x.reason==="batch_delivery_warning")?"Email sending paused":tasks.length===1?esc(tasks[0].reasonLabel):tasks.length+" updates"}</strong><button>Review</button><button aria-label="Close">×</button>`;
      n.querySelector("button").onclick=show;n.lastChild.onclick=()=>n.remove();
      document.body.append(n);setTimeout(()=>n.remove(),15000);
    }
    bell.addEventListener("click",e=>{
      if(legacy)return;
      e.preventDefault();e.stopImmediatePropagation();filter="All";show();refresh();
    },true);
    panel.onclick=async e=>{
      const btn=e.target.closest("[data-inbox]");
      if(!btn||busy)return;
      const action=btn.dataset.inbox;
      if(action==="close")return panel.close();
      if(action==="refresh")return refresh();
      if(action==="filter"){
        filter=btn.dataset.group;render();
        panel.querySelector("main").scrollTop=0;
        panel.querySelector('[aria-pressed="true"]').focus({preventScroll:true});return;
      }
      const x=items.find(i=>i.id===btn.closest("article")?.dataset.id);
      if(action==="review"&&x?.reason==="mailbox_reconnect"){
        panel.close();return openMailboxConnection();
      }
      if(action==="review"&&x?.reason==="mailbox_sync_failed"){
        await refresh();
        const info=panel.querySelector('[role="status"]');
        if(!failed)info.textContent=items.some(item=>item.id===x.id)?"Reply tracking still needs attention. Check your Microsoft connection in Settings → Email.":"This mailbox alert has cleared.";
        return;
      }
      if(action==="review"&&x?.kind==="reminder"){
        try{panel.close();await global.openReminderContact(x);}
        catch {show();panel.querySelector('[role="status"]').textContent="Unable to open this contact. Search for them by name.";}
        return;
      }
      if(action==="legacy" || (action==="review"&&!x?.batchId)){
        panel.close();legacy=true;try{bell.click();}finally{legacy=false;}return;
      }
      busy=true;btn.disabled=true;
      try{
        if(action==="review"){
          if(x.group==="Ready"){
            panel.querySelector('[role="status"]').textContent="Checking recipients and materials…";
            const r=await api("prepare_remaining",{batchId:x.batchId,token:x.id});
            items=items.filter(i=>i!==x);panel.close();await openBatchById(r.batch.id,true);
          }else{
            panel.close();
            if(x.group==="Due")await openFollowUp(x.batchId);
            else await openBatchById(x.batchId,true);
          }
        }else{
          await api("notification_preference",{id:x.id,action});
          x.hiddenUntil=action==="restore"?0:action==="later"?Date.now()+86400000:8640000000000000;
          render();
        }
        count();
      }catch(err){panel.querySelector('[role="status"]').textContent=err.message;btn.disabled=false;}
      finally{busy=false;}
    };
    refreshBatchAlerts=()=>refresh();
    global.addEventListener("reminders-changed",()=>busy?setTimeout(()=>refresh(),1000):refresh());
    global.addEventListener("online",()=>refresh());
    setTimeout(()=>refresh(true),2200);
    setInterval(()=>{if(!document.hidden&&!panel.open)refresh(true);},300000);
    document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh();});
  }
  setTimeout(installNotifications,0);
  async function browseTemplates(){
    if(document.querySelector(".template-library[open]"))return;
    const dialog=document.createElement("dialog");
    dialog.className="template-library";
    dialog.setAttribute("aria-label","Browse templates");
    dialog.innerHTML='<header><strong>Browse templates</strong><button type="button" class="ask-btn ghost">Close</button></header>'+
      '<input type="search" autofocus aria-label="Search templates" placeholder="Search templates">'+
      '<div class="library-body"><nav aria-label="Published templates">Loading templates…</nav><article aria-live="polite"></article></div>';
    const nav=dialog.querySelector("nav"), paper=dialog.querySelector("article"), search=dialog.querySelector("input");
    dialog.onclose=()=>dialog.remove();
    dialog.querySelector("button").onclick=()=>dialog.close();
    document.body.append(dialog);
    dialog.showModal();
    try{
      const {templates}=await api("browse_templates",null,"GET");
      const rows=templates.slice().sort((a,b)=>a.name.localeCompare(b.name));
      function show(t,btn){
        for(const other of nav.children)other.setAttribute("aria-pressed",String(other===btn));
        const body=t.bodyRichHtml?cleanRichHtml(t.bodyRichHtml):esc(t.bodyText).split(/\n{2,}/).map(previewBlock).join("");
        paper.innerHTML=(t.repNotes?'<aside>'+esc(t.repNotes)+'</aside>':"")+
          '<h3>'+esc(t.subject)+'</h3>'+body.replace(/\{\{\s*image:([a-z0-9-]+)\s*\}\}/gi,(raw,id)=>{
            const img=t.images.find(i=>i.id.toLowerCase()===id.toLowerCase());
            return img?chartMarkup(t.id,img,false):"Chart unavailable";
          });
        paper.scrollTop=0;
      }
      search.oninput=()=>{
        const q=search.value.trim().toLowerCase();
        nav.replaceChildren();paper.replaceChildren();
        for(const t of rows.filter(t=>[t.name,t.subject,t.bodyText].join(" ").toLowerCase().includes(q))){
          const btn=document.createElement("button");
          btn.type="button";btn.textContent=t.name;
          btn.onclick=()=>show(t,btn);
          nav.append(btn);
        }
        if(nav.firstChild)nav.firstChild.click();
        else nav.textContent=q?"No matching templates":"No published templates";
      };
      search.oninput();
    }catch(e){nav.textContent=e.message;}
  }

  global.EmailComposer = { browseTemplates, batchMenu, open, openHistory, loadFieldHistory, openAdmin, openFollowUp, openMailboxConnection,
                           openBatch: (id) => openBatchById(id, true), isAdmin, loadSettingsData,
                           internalRecipients, documents, mountSignatureSettings };
  global.DirectSendOps = { accept: acceptDirect, watch: watchDirect,
                           pending: pendingDirect, resume: resumeDirect };
  setTimeout(resumeDirect, 0);
})(window);

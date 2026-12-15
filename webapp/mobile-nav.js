// Shared by Map and Field so restored tabs follow the same viewport rules.
(() => {
  const viewport = window.visualViewport;
  const nav = document.querySelector(".field-nav, #mobileMapTabs");
  if (!viewport || !nav) return;

  let applied = 0, timer;
  function setInset(px) {
    if (px === applied) return;
    applied = px;
    document.documentElement.style.setProperty("--field-viewport-bottom", px + "px");
  }

  function measure() {
    if (viewport.scale !== 1 || !nav.getClientRects().length) return 0;
    // Measure where the unadjusted bar would sit, including Safari's safe area.
    return Math.round(nav.getBoundingClientRect().bottom + applied - viewport.height - viewport.offsetTop);
  }

  function check() {
    clearTimeout(timer);
    const active = document.activeElement;
    const editing = active?.isContentEditable ||
      (active?.matches("textarea, input:not([type]), input:is([type=search],[type=text],[type=email],[type=tel],[type=url],[type=number],[type=password])") && !active.readOnly);
    const gap = measure();
    // A browser toolbar can shrink the viewport while search still has focus.
    // Only raise the bar for a keyboard-sized obstruction.
    if (editing && gap > 100) return setInset(gap);
    if (gap >= -1 || gap < -100) return setInset(0);

    // Fixed positioning normally suffices. Only move down for a persistent
    // gap after restoration, never in response to a passing toolbar animation.
    timer = setTimeout(() => {
      const settled = measure();
      if (Math.abs(settled - gap) <= 1) setInset(settled);
      else check();
    }, 160);
  }

  for (const event of ["pageshow","orientationchange","resize","focusin","focusout"])
    window.addEventListener(event, check);
  viewport.addEventListener("resize", check);
  viewport.addEventListener("scrollend", check);
  window.addEventListener("scrollend", check);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
  check();
})();

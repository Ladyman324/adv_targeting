// Shared by Map and Field so restored tabs follow the same viewport rules.
(() => {
  const viewport = window.visualViewport;
  const nav = document.querySelector(".field-nav, #mobileMapTabs");
  if (!viewport || !nav) return;

  // CSS owns the resting position. Only make room for an on-screen keyboard.
  function check() {
    const active = document.activeElement;
    const editing = active?.isContentEditable ||
      (active?.matches("textarea, input:not([type]), input:is([type=search],[type=text],[type=email],[type=tel],[type=url],[type=number],[type=password])") && !active.readOnly);
    const gap = editing && viewport.scale === 1 && nav.getClientRects().length
      ? Math.round(window.innerHeight - viewport.height - viewport.offsetTop) : 0;
    const style = document.documentElement.style;
    if (gap > 100) style.setProperty("--field-viewport-bottom", gap + "px");
    else style.removeProperty("--field-viewport-bottom");
  }

  for (const event of ["pageshow","orientationchange","resize","focusin","focusout"])
    window.addEventListener(event, check);
  viewport.addEventListener("resize", check);
  viewport.addEventListener("scroll", check);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
  check();
})();

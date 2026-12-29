/* The welcome screen of the installed bMailX, once each time it is opened. Not in a browser tab, and not after a reload. */
(() => {
  'use strict';
  const box = document.getElementById('bmx-hello');
  if (!box) return;
  const app =
    navigator.standalone === true ||
    ['standalone', 'minimal-ui', 'window-controls-overlay'].some((m) => matchMedia(`(display-mode: ${m})`).matches);
  let seen = null;
  let met = null;
  try {
    seen = sessionStorage.getItem('bmx-hello');
    met = localStorage.getItem('bmx-hello');
    sessionStorage.setItem('bmx-hello', '1');
    if (app) localStorage.setItem('bmx-hello', '1');
  } catch {
    /* shown again next time */
  }
  if (!app || seen) return box.remove();
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    for (const k of ['pointerdown', 'keydown']) removeEventListener(k, end, true);
    box.classList.add('bye');
    setTimeout(() => box.remove(), 650);
  };
  box.hidden = false;
  for (const k of ['pointerdown', 'keydown']) addEventListener(k, end, true);
  setTimeout(end, met ? 1500 : 2800);
})();

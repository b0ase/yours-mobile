/** One line at the foot of the wallet's page for a moment (mobile.css .yours-toast). */
export const toast = (text: string, ms = 3500) => {
  const el = document.createElement('div');
  el.className = 'yours-toast';
  el.setAttribute('role', 'status');
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), ms);
};

// Installable app: registers the service worker and offers Install (or the steps for this browser) in the System pane.
// Service workers and installing need a secure context: HTTPS, or localhost.
import { $ } from './core.js';

let deferred = null; // the browser's install prompt, kept until the user taps Install
const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function render() {
  const card = $('#installCard'), hint = $('#installHint'), btn = $('#installBtn');
  if (!card) return;
  if (standalone()) { card.classList.add('hidden'); return; }   // already running as the installed app
  card.classList.remove('hidden');
  btn.classList.toggle('hidden', !deferred);
  hint.textContent = deferred ? 'Opens full screen with its own icon, and reopens your terminals where you left them.'
    : !window.isSecureContext ? 'Needs HTTPS. Open Agent Hub through its HTTPS address (for example your Tailscale one) to install it.'
      : isIOS() ? 'In Safari, tap Share, then "Add to Home Screen".'
        : 'Use your browser menu: "Install app" or "Add to Home screen".';
}

function init() {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js').catch(() => { /* the app works without it */ });
  }
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; render(); });
  window.addEventListener('appinstalled', () => { deferred = null; render(); });
  $('#installBtn')?.addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice.catch(() => {});
    deferred = null;
    render();
  });
  render();
}

export { init };

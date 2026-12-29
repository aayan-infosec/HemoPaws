'use strict';

// The extension only reads the focus state from HemoPaws on this machine.
// It never sends the current tab URL, history, or any browsing data anywhere.
const GUARD_URL = 'http://127.0.0.1:8765/state/extension';
const api = globalThis.browser || globalThis.chrome;
const EMPTY = { active: false, sites: [], reachable: false };
let cached = EMPTY;
let inFlight = null;
let lastFetch = 0;

async function fetchState() {
  const now = Date.now();
  if (now - lastFetch < 300) return cached;
  if (inFlight) return inFlight;
  lastFetch = now;
  inFlight = (async () => {
    try {
      const response = await fetch(GUARD_URL, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
      });
      if (!response.ok) throw new Error('guard returned ' + response.status);
      const data = await response.json();
      const sites = Array.isArray(data.sites)
        ? data.sites.filter((site) => typeof site === 'string' && site.length > 0)
        : [];
      cached = { active: data.active === true, sites, reachable: true };
    } catch (_error) {
      // HemoPaws is closed or not running: leave every page alone.
      cached = EMPTY;
    } finally {
      inFlight = null;
    }
    return cached;
  })();
  return inFlight;
}

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== 'hemopaws:state') return undefined;
  fetchState().then(sendResponse);
  return true;
});

// Only act on initial navigation, never on a poll of an already open page.
api.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'hemopaws:opened' || sender.frameId !== 0 || !sender.tab || !sender.url) return;
  const page = new URL(sender.url);
  if (!['http:', 'https:'].includes(page.protocol)) return;
  const host = page.hostname.toLowerCase().replace(/\.$/, '');
  Promise.all([api.storage.local.get({closeNew: false}), fetchState()]).then(([prefs,state]) => {
    if (!prefs.closeNew || !state.active || !state.sites.some(site => host === site || host.endsWith('.' + site))) return;
    return api.tabs.remove(sender.tab.id);
  }).catch(() => {});
});

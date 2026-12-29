(() => {
  'use strict';

  // Only the top-level document gets a cover. Subframes are left untouched.
  if (window.top !== window) return;

  const api = globalThis.browser || globalThis.chrome;
  const host = location.hostname.toLowerCase().replace(/\.$/, '');
  let overlay = null;
  let pollTimer = null;
  let checking = false;

  function matches(site) {
    const clean = site.toLowerCase().replace(/\.$/, '');
    return clean.length > 0 && (host === clean || host.endsWith('.' + clean));
  }

  function addCover() {
    if (overlay && overlay.isConnected) return;
    overlay = document.createElement('div');
    overlay.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;display:block!important;';
    overlay.id = 'hemopaws-focus-cover';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Focus in progress');
    // The shadow root keeps the host page's styles from leaking into the cover.
    const root = overlay.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .cover {
          position: fixed; inset: 0; z-index: 2147483647;
          display: flex; align-items: center; justify-content: center;
          box-sizing: border-box; padding: 32px 24px;
          background: #121116; color: #ece4d4;
          font-family: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, "Times New Roman", serif;
          text-align: center; user-select: none;
        }
        .card {
          width: 100%; max-width: 420px;
          display: flex; flex-direction: column; align-items: center;
        }
        .cat {
          display: flex; flex-direction: column; align-items: center; gap: 14px;
          margin: 0 0 30px; padding: 0; border: 0; background: none;
          color: #b9b0a1; cursor: pointer;
          font: 500 12px/1 ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
          letter-spacing: 0.08em; text-transform: uppercase;
        }
        .cat img { display: block; width: 176px; height: 176px; object-fit: contain; }
        .cat-label {
          padding: 7px 14px; border: 1px solid #3a3540; border-radius: 999px;
          background: #1c1a22; color: #ece4d4;
          transition: border-color 120ms ease, color 120ms ease;
        }
        .cat:hover .cat-label, .cat:focus-visible .cat-label {
          border-color: #8e2f3f; color: #ece4d4;
        }
        .cat:focus-visible { outline: 2px solid #8e2f3f; outline-offset: 6px; border-radius: 12px; }
        .brand {
          display: inline-flex; align-items: center; gap: 8px;
          margin-bottom: 22px;
          font: 600 13px/1 ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
          letter-spacing: 0.14em; text-transform: uppercase; color: #8e2f3f;
        }
        .brand::before {
          content: ""; width: 7px; height: 7px; border-radius: 50%;
          background: #8e2f3f; flex: none;
        }
        .status {
          display: inline-flex; align-items: center; gap: 8px;
          margin: 0 0 12px;
          font: 500 12px/1 ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
          letter-spacing: 0.1em; text-transform: uppercase; color: #d99a4e;
        }
        .status::before {
          content: ""; width: 6px; height: 6px; border-radius: 50%;
          background: #d99a4e; flex: none;
        }
        h1 {
          margin: 0 0 14px; font-size: 34px; line-height: 1.15;
          font-weight: 500; letter-spacing: -0.01em; color: #ece4d4;
        }
        p { margin: 0; font-size: 16px; line-height: 1.6; color: #b9b0a1; }
        .rule {
          width: 40px; height: 1px; margin: 24px 0 14px;
          background: #3a3540; border: 0;
        }
        .site {
          margin: 0; font: 12px/1.4 ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
          letter-spacing: 0.02em; color: #857d70; overflow-wrap: anywhere;
        }
        @media (prefers-reduced-motion: reduce) {
          .cat-label { transition: none; }
        }
      </style>
      <div class="cover">
        <div class="card">
          <button type="button" class="cat" aria-label="Go back">
            <img width="176" height="176" alt="HemoPaws cat">
            <span class="cat-label">Go back</span>
          </button>
          <div class="brand">HemoPaws</div>
          <p class="status">Focus in progress</p>
          <h1>This page is resting.</h1>
          <p>It is covered while your focus session runs. Pause or finish focus
             to bring it back. Your tab is still here.</p>
          <hr class="rule">
          <p class="site"></p>
        </div>
      </div>`;
    const back = root.querySelector('button');
    const note = root.querySelector('.site');
    root.querySelector('img').src = api.runtime.getURL('cat.png');
    back.title = 'Go back';
    back.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      // Always ask the browser to go back. Private windows and tabs opened by
      // another page can have a history.length that under-reports the previous
      // entry; history.back() is a harmless no-op when there is nowhere to go.
      history.back();
      setTimeout(() => {
        if (overlay && overlay.isConnected) {
          note.textContent = 'No previous page. Pause the timer or open another tab.';
        }
      }, 400);
    });
    note.textContent = host;
    const stop = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    overlay.addEventListener('wheel', stop, { passive: false });
    overlay.addEventListener('touchmove', stop, { passive: false });
    const mount = () => {
      const parent = document.documentElement || document.body;
      if (parent && overlay && !overlay.isConnected) parent.appendChild(overlay);
    };
    mount();
    if (!overlay.isConnected) document.addEventListener('DOMContentLoaded', mount, { once: true });
  }

  function removeCover() {
    if (overlay) {
      overlay.remove();
      overlay = null;
    }
  }

  function apply(state) {
    const blocked = Boolean(state && state.active === true &&
      Array.isArray(state.sites) && state.sites.some(matches));
    if (blocked) addCover();
    else removeCover();
  }

  // Works with both Chrome's callback-style runtime API and Firefox's Promise API.
  function requestState() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (state) => {
        if (settled) return;
        settled = true;
        resolve(state || null);
      };
      try {
        if (globalThis.browser) {
          api.runtime.sendMessage({type:'hemopaws:state'}).then(finish, () => finish(null));
          return;
        }
        const result = api.runtime.sendMessage({ type: 'hemopaws:state' }, (state) => {
          void api.runtime.lastError;
          finish(state);
        });
        if (result && typeof result.then === 'function') {
          result.then(finish, () => finish(null));
        }
      } catch (_error) {
        finish(null);
      }
    });
  }

  function poll() {
    if (checking) return;
    if (!api.runtime || !api.runtime.id) {
      // Extension was reloaded or removed: stop covering anything.
      removeCover();
      if (pollTimer) clearInterval(pollTimer);
      return;
    }
    checking = true;
    requestState().then((state) => {
      checking = false;
      if (state) apply(state);
      else removeCover(); // HemoPaws closed or unreachable: fail open.
    });
  }

  // Key presses that would scroll the covered page behind the overlay.
  window.addEventListener('keydown', (event) => {
    if (!overlay || !overlay.isConnected) return;
    const scrollKeys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' '];
    if (scrollKeys.includes(event.key)) event.preventDefault();
  }, true);

  api.runtime.sendMessage({ type: "hemopaws:opened" })?.catch(() => {});
  poll();
  pollTimer = setInterval(poll, 700);
})();

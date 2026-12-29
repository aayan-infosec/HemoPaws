const api = globalThis.browser || globalThis.chrome;
const box = document.getElementById('close');
api.storage.local.get({ closeNew: false }).then(prefs => { box.checked = prefs.closeNew; });
box.addEventListener('change', () => api.storage.local.set({closeNew: box.checked}));

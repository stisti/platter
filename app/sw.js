// Service worker: keeps a copy of the app itself so Platter opens even when
// the site it was installed from can't be reached (offline, or a development
// server on localhost that isn't running).
//
// Strategy: every time a window opens, all the app's files are fetched into a
// new copy (cheap: unchanged ones are only revalidated). The window gets that
// copy once it is complete, so a new version is used as soon as it is
// published. If any file cannot be had, the window gets the previous copy,
// whole. Files of two versions are never mixed: a window keeps to the copy it
// was opened with, also for what it loads later (SQLite).
//
// Which files there are is in assets.json, fetched along with them: this
// worker may be older than the version it is fetching. Publishing a new
// version needs no change here. A window that stays open while a new version
// is published is told about it by js/update.js.
//
// Only the app's own files are handled here. Music never goes through the
// service worker - it is read straight from the drive.

/** Each complete copy of the app is a cache of its own: this and a unique ending. */
const COPY = 'platter-app-';
/**
 * Which copy is which, kept in a cache because the browser stops and restarts
 * this worker at will. Entries are copy names:
 *   current      the newest complete copy
 *   previous     the one before; a window may be opening with it right now
 *   client/<id>  the copy a window was opened with
 */
const NOTES = 'platter-copies';
/** With a saved copy to fall back on, a window waits this long (ms) for a slow network. */
const PATIENCE = 10000;
/** A fetch of the whole app that takes longer than this (ms) is given up; the next window tries again. */
const GIVE_UP = 60000;

const noteUrl = (key) => new URL(`copies/${key}`, self.registration.scope).href;

async function readNote(key) {
  const note = await caches.match(noteUrl(key), { cacheName: NOTES });
  return note?.text();
}

async function writeNote(key, copy) {
  await (await caches.open(NOTES)).put(noteUrl(key), new Response(copy));
}

/** Fetches the whole app into a new copy and makes it the current one. Rejects, changing nothing, if a file is missing. */
async function fetchCopy() {
  const copy = COPY + crypto.randomUUID();
  const fresh = { cache: 'no-cache', signal: AbortSignal.timeout(GIVE_UP) };
  try {
    const list = await fetch('assets.json', fresh);
    if (!list.ok) throw new Error(`assets.json: ${list.status}`);
    const assets = await list.json();
    const cache = await caches.open(copy);
    await cache.addAll(assets.map((url) => new Request(url, fresh)));
  } catch (err) {
    await caches.delete(copy);
    throw err;
  }
  const previous = await readNote('current');
  if (previous) await writeNote('previous', previous);
  await writeNote('current', copy);
  await dropOldCopies().catch(() => {}); // tried again next time
  return copy;
}

/** Deletes the copies no window uses any more. */
async function dropOldCopies() {
  const notes = await caches.open(NOTES);
  const used = new Set([await readNote('current'), await readNote('previous')]);
  for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) used.add(await readNote(`client/${client.id}`));
  for (const request of await notes.keys()) {
    if (request.url.startsWith(noteUrl('client/')) && !used.has(await (await notes.match(request)).text())) await notes.delete(request);
  }
  for (const name of await caches.keys()) if (name.startsWith(COPY) && !used.has(name)) await caches.delete(name);
}

/** @type {Promise<string>|null} the fetch going on, shared by windows that open together */
let fetching = null;

function newestCopy() {
  fetching ??= fetchCopy().finally(() => (fetching = null));
  return fetching;
}

/** The copy for a window that is opening: the newest, or the saved one if that can't be had in time. */
async function copyForNewWindow(event) {
  const newest = newestCopy();
  // Too slow for this window, it is still worth finishing for the next one.
  event.waitUntil(newest.catch(() => {}));
  const saved = await readNote('current');
  try {
    if (!saved) return await newest;
    const late = new Promise((resolve) => setTimeout(resolve, PATIENCE, saved));
    return await Promise.race([newest, late]);
  } catch {
    return saved;
  }
}

async function openWindow(event) {
  const { request } = event;
  const copy = await copyForNewWindow(event);
  if (!copy) return fetch(request);
  if (event.resultingClientId) await writeNote(`client/${event.resultingClientId}`, copy);
  const page = await caches.match(request, { cacheName: copy, ignoreSearch: true });
  // An address that is no file of the app: whatever the server says, or the app if it can't be reached.
  return page ?? fetch(request).catch(() => caches.match('index.html', { cacheName: copy }));
}

async function appFile({ request, clientId }) {
  const copy = (clientId && (await readNote(`client/${clientId}`))) || (await readNote('current'));
  const file = copy && (await caches.match(request, { cacheName: copy, ignoreSearch: true }));
  return file || fetch(request, { cache: 'no-cache' });
}

self.addEventListener('install', (event) => {
  event.waitUntil(newestCopy().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(dropOldCopies().then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // The update check (js/update.js) asks for the published version.js and
  // must not get the saved copy. (Its cache mode alone does not tell: with the
  // cache disabled in DevTools, every request says 'reload'.)
  if (url.searchParams.has('published') || request.cache === 'no-store') return;
  event.respondWith(request.mode === 'navigate' ? openWindow(event) : appFile(event));
});

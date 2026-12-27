const CACHE_NAME = "kkh-live-v1";
const TILE_CACHE_LIMIT = 200;
const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.json",
  "./config.js",
  "./icons/kkh-live.svg"
];
const BYPASSED_HOSTS = new Set([
  "cdn.jsdelivr.net",
  "unpkg.com",
  "cdnjs.cloudflare.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com"
]);

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => Promise.all(APP_SHELL.map(path =>
        cache.add(path).catch(error => {
          console.warn(`Could not pre-cache ${path}.`, error);
        })
      )))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(names => Promise.all(
        names
          .filter(name => name.startsWith("kkh-live-") && name !== CACHE_NAME)
          .map(name => caches.delete(name))
      ))
      .then(() => self.clients.claim())
  );
});

function isCartoTile(url) {
  return url.hostname.endsWith(".basemaps.cartocdn.com") &&
    /^\/rastertiles\/voyager_(?:nolabels|only_labels)\//.test(url.pathname);
}

function isAppShell(url) {
  if (url.origin !== self.location.origin) return false;
  const scopePath = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return false;
  const path = url.pathname.slice(scopePath.length);
  return path === "" ||
    path === "index.html" ||
    path === "manifest.json" ||
    path === "config.js" ||
    path.startsWith("icons/");
}

function isApiRequest(url) {
  return url.hostname === "router.project-osrm.org" ||
    url.hostname === "supabase.co" ||
    url.hostname.endsWith(".supabase.co");
}

function isCacheableResponse(response, allowOpaque = false) {
  return (response.ok || (allowOpaque && response.type === "opaque")) &&
    !/\bno-store\b/i.test(response.headers.get("Cache-Control") || "");
}

function apiCacheKey(request) {
  const headers = [...request.headers.entries()]
    .sort(([left], [right]) => left.localeCompare(right));
  const keyMaterial = `${request.url}\n${JSON.stringify(headers)}`;
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(keyMaterial))
    .then(digest => {
      const hash = [...new Uint8Array(digest)]
        .map(byte => byte.toString(16).padStart(2, "0"))
        .join("");
      return new Request(new URL(`__kkh-api-cache__/${hash}`, self.registration.scope), {
        headers: request.headers
      });
    });
}

async function trimTileCache(cache) {
  const keys = await cache.keys();
  const tiles = keys.filter(request => isCartoTile(new URL(request.url)));
  const excess = tiles.length - TILE_CACHE_LIMIT;
  if (excess > 0) {
    await Promise.all(tiles.slice(0, excess).map(request => cache.delete(request)));
  }
}

async function cacheFirst(request, isTile = false) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const fallback = await cache.match(request);
    if (fallback) return fallback;
    throw error;
  }

  if (isCacheableResponse(response, isTile)) {
    try {
      await cache.put(request, response.clone());
      if (isTile) await trimTileCache(cache);
    } catch (error) {
      console.warn("Could not cache a resource.", error);
    }
  }
  return response;
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const key = await apiCacheKey(request);
  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const fallback = await cache.match(key);
    if (fallback) return fallback;
    throw error;
  }

  if (isCacheableResponse(response)) {
    try {
      await cache.put(key, response.clone());
    } catch (error) {
      console.warn("Could not cache an API response.", error);
    }
  }
  return response;
}

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || BYPASSED_HOSTS.has(url.hostname)) return;

  if (isCartoTile(url)) {
    event.respondWith(cacheFirst(request, true));
    return;
  }

  if (isApiRequest(url)) {
    event.respondWith(networkFirst(request));
    return;
  }

  if (isAppShell(url)) {
    event.respondWith(cacheFirst(request));
  }
});

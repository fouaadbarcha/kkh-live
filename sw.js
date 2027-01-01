const CACHE_NAME = "kkh-live-v4";
const CORE_ASSETS = [
  "./",
  "./index.html",
  "./about.html",
  "./how-it-works.html",
  "./privacy.html",
  "./help.html",
  "./manifest.json",


  "./icons/kkh-live-16.png",
  "./icons/kkh-live-32.png",
  "./icons/kkh-live-180.png",
  "./icons/kkh-live-192.png",
  "./icons/kkh-live-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("push", (event) => {
  if (!event.data) return;

  let payload;
  try {
    payload = event.data.json();
  } catch (error) {
    console.error("KKH Live received an invalid push payload.", error);
    return;
  }

  const statuses = ["OPEN", "SLOW", "BLOCKED"];
  const segmentName = typeof payload.segmentName === "string" ? payload.segmentName.trim() : "";
  const status = statuses.includes(payload.status) ? payload.status : "";
  if (!segmentName || !status) return;

  const note = typeof payload.note === "string" ? payload.note.trim() : "";
  const statusLabel = status === "SLOW" ? "CAUTION" : status === "BLOCKED" ? "CLOSED" : "OPEN";
  event.waitUntil(
    self.registration.showNotification(`${segmentName} · ${statusLabel}`, {
      body: note || "Road status updated.",
      icon: "./icons/kkh-live-192.png",
      badge: "./icons/kkh-live-192.png",
      tag: `road-update-${payload.segmentId || segmentName}`,
      data: { segmentId: payload.segmentId || "" }
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const indexUrl = new URL("./index.html", self.registration.scope);
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const appClient = clients.find((client) => new URL(client.url).origin === indexUrl.origin);

    if (appClient) {
      if (new URL(appClient.url).pathname !== indexUrl.pathname) {
        await appClient.navigate(indexUrl.href);
      }
      await appClient.focus();
      return;
    }

    await self.clients.openWindow(indexUrl.href);
  })());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Always try network first for live road updates / APIs so users don't see stale closures
  if (url.origin !== self.location.origin) {
    event.respondWith(
      fetch(request).catch(() => caches.match(request))
    );
    return;
  }

  // Network-first for HTML, cache fallback for offline resilience
  if (request.mode === "navigate" || url.pathname.endsWith(".html")) {
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          return res;
        })
        .catch(() =>
          caches.match(request).then((cached) => cached || caches.match("./index.html"))
        )
    );
    return;
  }

  // Cache-first for local static assets (icons, manifest, scripts)
  event.respondWith(
    caches.match(request).then(
      (cached) =>
        cached ||
        fetch(request).then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          return res;
        })
    )
  );
});
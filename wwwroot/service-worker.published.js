// LoftLink Published Service Worker — Instant-Activate, Safari/iOS-Safe Navigation & Web Push

self.importScripts('./service-worker-assets.js');
self.addEventListener('install', event => event.waitUntil(onInstall(event)));
self.addEventListener('activate', event => event.waitUntil(onActivate(event)));
self.addEventListener('message', event => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
});
self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    if (event.request.method === 'POST' && url.pathname === '/share-target') {
        event.respondWith(handleShareTarget(event.request));
        return;
    }
    if (
        event.request.method !== 'GET' ||
        url.origin !== self.origin ||
        url.pathname.startsWith('/api/') ||
        url.pathname.startsWith('/.webmcp/')
    ) {
        return;
    }
    event.respondWith(onFetch(event));
});

const cacheNamePrefix = 'offline-cache-';
const cacheName = `${cacheNamePrefix}${self.assetsManifest.version}`;
const base = '/';
const baseUrl = new URL(base, self.origin);
const manifestUrlList = self.assetsManifest.assets.map(asset => new URL(asset.url, baseUrl).href);

// Safari rejects any Response with redirected === true inside FetchEvent.respondWith for navigations.
async function materializeCleanResponse(response) {
    if (!response || !response.redirected) {
        return response;
    }
    const body = await response.arrayBuffer();
    return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers)
    });
}

// Instant install (<150ms): never block navigator.serviceWorker.ready by precaching 300+ files sequentially!
// Assets are cached lazily on fetch while '/' and icon are warmed immediately.
async function onInstall(event) {
    self.skipWaiting();
    try {
        const cache = await caches.open(cacheName);
        await Promise.allSettled([
            fetch(new Request('/', { cache: 'no-cache' })).then(async res => {
                if (res.ok) await cache.put('/', await materializeCleanResponse(res));
            }),
            fetch(new Request('/icon-192.png', { cache: 'no-cache' })).then(async res => {
                if (res.ok) await cache.put('/icon-192.png', await materializeCleanResponse(res));
            })
        ]);
    } catch { }
}

async function onActivate(event) {
    await self.clients.claim();
    const cacheKeys = await caches.keys();
    await Promise.all(
        cacheKeys
            .filter(key => key.startsWith(cacheNamePrefix) && key !== cacheName)
            .map(key => caches.delete(key))
    );
}

async function handleShareTarget(req) {
    try {
        const formData = await req.formData();
        const files = [...formData.getAll('files'), ...formData.getAll('images')].filter(f => f && typeof f.size === 'number');
        if (files.length > 0) {
            await new Promise((resolve, reject) => {
                const request = indexedDB.open('SkyDropSharedDB', 1);
                request.onupgradeneeded = (e) => {
                    const db = e.target.result;
                    if (!db.objectStoreNames.contains('SharedFiles')) {
                        db.createObjectStore('SharedFiles', { keyPath: 'id' });
                    }
                };
                request.onsuccess = (e) => {
                    const db = e.target.result;
                    const tx = db.transaction('SharedFiles', 'readwrite');
                    const store = tx.objectStore('SharedFiles');
                    let i = 0;
                    for (const file of files) {
                        store.put({
                            id: `shared_${Date.now()}_${i++}`,
                            name: file.name || `shared_${i}`,
                            type: file.type || 'application/octet-stream',
                            size: file.size || 0,
                            blob: file
                        });
                    }
                    tx.oncomplete = () => resolve();
                    tx.onerror = (err) => reject(err);
                };
                request.onerror = (e) => reject(e);
            });
        }
    } catch (err) {
        console.error('Web Share Target error:', err);
    }
    return Response.redirect('/?shared=true', 303);
}

async function onFetch(event) {
    const url = new URL(event.request.url);
    const shouldServeSpaRoot = event.request.mode === 'navigate'
        && !manifestUrlList.some(assetUrl => assetUrl === event.request.url);

    const cache = await caches.open(cacheName);
    const cacheKey = shouldServeSpaRoot ? '/' : event.request;
    const fetchTarget = shouldServeSpaRoot ? new Request('/', { cache: 'no-cache' }) : event.request;

    const preferNetwork = shouldServeSpaRoot
        || url.pathname === '/'
        || url.pathname.startsWith('/js/')
        || url.pathname.startsWith('/css/')
        || url.pathname === '/index.html'
        || url.pathname === '/skydrop.styles.css'
        || url.pathname === '/_framework/dotnet.js'
        || url.pathname === '/_framework/blazor.webassembly.js';

    if (preferNetwork) {
        try {
            const networkResponse = await fetch(fetchTarget, { cache: 'no-cache' });
            if (networkResponse && networkResponse.ok) {
                const clean = await materializeCleanResponse(networkResponse);
                try {
                    await cache.put(cacheKey, clean.clone());
                } catch { }
                return clean;
            }
        } catch {
            // Fall through to cache
        }
    }

    const cachedResponse = await cache.match(cacheKey, {
        ignoreSearch: shouldServeSpaRoot || url.pathname.startsWith('/js/') || url.pathname.startsWith('/css/')
    });
    if (cachedResponse) {
        return await materializeCleanResponse(cachedResponse);
    }

    const fallback = await fetch(fetchTarget);
    const cleanFallback = await materializeCleanResponse(fallback);
    if (cleanFallback && cleanFallback.ok && url.pathname.startsWith('/_framework/')) {
        try { await cache.put(cacheKey, cleanFallback.clone()); } catch { }
    }
    return cleanFallback;
}

// LoftLink Web Push wake-to-receive handler (iOS 16.4+ Home Screen PWA & Desktop)
self.addEventListener('push', event => {
    let data = {
        title: 'LoftLink • Incoming Files',
        body: 'Tap to open LoftLink and receive your queued files over local Wi-Fi.',
        url: '/peers'
    };
    try {
        if (event.data) {
            const parsed = event.data.json();
            if (parsed && typeof parsed === 'object') {
                data = { ...data, ...parsed };
            }
        }
    } catch {
        try {
            const text = event.data && event.data.text();
            if (text) data.body = text;
        } catch { }
    }

    event.waitUntil(
        self.registration.showNotification(data.title, {
            body: data.body,
            icon: '/icon-192.png',
            badge: '/icon-192.png',
            tag: 'loftlink-wake-' + (data.senderDeviceId || 'default'),
            renotify: true,
            data: { url: data.url || '/peers', senderDeviceId: data.senderDeviceId || '' }
        })
    );
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    const targetPath = (event.notification.data && event.notification.data.url) || '/peers';
    const senderDeviceId = (event.notification.data && event.notification.data.senderDeviceId) || '';
    const targetUrl = new URL(targetPath, self.location.origin).href;

    event.waitUntil((async () => {
        const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of allClients) {
            if (client.url.startsWith(self.location.origin) && 'focus' in client) {
                try {
                    client.postMessage({ type: 'loftlink-wake', senderDeviceId });
                    const clientUrl = new URL(client.url);
                    if (!clientUrl.pathname.startsWith('/peers')) {
                        await client.navigate(targetUrl);
                    }
                } catch { }
                return client.focus();
            }
        }
        if (self.clients.openWindow) {
            return self.clients.openWindow(targetUrl);
        }
    })());
});

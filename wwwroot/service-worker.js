// In development, always fetch from the network and do not enable offline support.
// This is because caching would make development more difficult.
self.addEventListener('fetch', event => {
    if (event.request.method === 'POST' && event.request.url.includes('/share-target')) {
        event.respondWith((async () => {
            try {
                const formData = await event.request.formData();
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
        })());
    }
});

self.addEventListener('push', event => {
    let data = {
        title: 'LoftLink • Incoming Files',
        body: 'Tap to open LoftLink and receive your queued files over local Wi-Fi.',
        url: '/peers'
    };
    try {
        if (event.data) {
            const parsed = event.data.json();
            if (parsed && typeof parsed === 'object') data = { ...data, ...parsed };
        }
    } catch { }

    event.waitUntil(
        self.registration.showNotification(data.title, {
            body: data.body,
            icon: '/icon-192.png',
            badge: '/icon-192.png',
            tag: 'loftlink-wake-' + (data.senderDeviceId || 'default'),
            renotify: true,
            data: { url: data.url || '/peers' }
        })
    );
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    const targetPath = (event.notification.data && event.notification.data.url) || '/peers';
    const targetUrl = new URL(targetPath, self.location.origin).href;

    event.waitUntil((async () => {
        const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of allClients) {
            if (client.url.startsWith(self.location.origin) && 'focus' in client) {
                try { await client.navigate(targetUrl); } catch { }
                return client.focus();
            }
        }
        if (self.clients.openWindow) {
            return self.clients.openWindow(targetUrl);
        }
    })());
});

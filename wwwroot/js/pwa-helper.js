(function () {
    'use strict';

    // 1. Request persistent storage defensively for iOS 7-day eviction
    if (navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().catch(function () {});
    }

    // 2. Register service worker
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('service-worker.js', { updateViaCache: 'none' }).catch(function (err) {
            console.error('Service worker registration failed:', err);
        });
    }

    // 3. Drain PWA Web Share Target files queued by Service Worker into IndexedDB
    window.loftlinkShareTarget = {
        drainSharedFiles: function () {
            return new Promise(function (resolve) {
                if (!('indexedDB' in window)) {
                    resolve([]);
                    return;
                }
                try {
                    const req = indexedDB.open('SkyDropSharedDB', 1);
                    req.onupgradeneeded = function (e) {
                        const db = e.target.result;
                        if (!db.objectStoreNames.contains('SharedFiles')) {
                            db.createObjectStore('SharedFiles', { keyPath: 'id' });
                        }
                    };
                    req.onsuccess = function (e) {
                        const db = e.target.result;
                        if (!db.objectStoreNames.contains('SharedFiles')) {
                            db.close();
                            resolve([]);
                            return;
                        }
                        const tx = db.transaction('SharedFiles', 'readwrite');
                        const store = tx.objectStore('SharedFiles');
                        const getAllReq = store.getAll();
                        getAllReq.onsuccess = function () {
                            const records = Array.isArray(getAllReq.result) ? getAllReq.result : [];
                            store.clear();
                            const files = [];
                            for (let i = 0; i < records.length; i++) {
                                const rec = records[i];
                                if (rec && rec.blob) {
                                    try {
                                        const f = rec.blob instanceof File
                                            ? rec.blob
                                            : new File([rec.blob], rec.name || ('shared_' + (i + 1)), { type: rec.type || 'application/octet-stream' });
                                        files.push(f);
                                    } catch { }
                                }
                            }
                            tx.oncomplete = function () {
                                db.close();
                                resolve(files);
                            };
                        };
                        getAllReq.onerror = function () {
                            db.close();
                            resolve([]);
                        };
                    };
                    req.onerror = function () {
                        resolve([]);
                    };
                } catch {
                    resolve([]);
                }
            });
        }
    };
})();

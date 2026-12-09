(function () {
    'use strict';

    // 1. Request persistent storage defensively for iOS 7-day eviction
    if (navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().catch(function () {});
    }

    // 2. Register service worker + forced cache-nuke & auto-reload on new deploys
    const buildMeta = document.querySelector('meta[name="loftlink-build"]');
    const CLIENT_BUILD = buildMeta ? buildMeta.getAttribute('content') : 'unknown';
    let swRegistration = null;
    let reloading = false;
    let checking = false;

    function triggerReload() {
        if (reloading) return;
        reloading = true;
        setTimeout(function () { window.location.reload(); }, 60);
    }

    async function checkForUpdate() {
        if (checking || reloading) return;
        checking = true;
        try {
            if (swRegistration) {
                swRegistration.update().catch(function () {});
            }
            const res = await fetch('/api/version', { cache: 'no-store' });
            if (res.ok) {
                const data = await res.json();
                if (data && data.version && data.version !== CLIENT_BUILD) {
                    const lastAttempt = sessionStorage.getItem('loftlink_reloaded_to');
                    if (lastAttempt !== data.version) {
                        sessionStorage.setItem('loftlink_reloaded_to', data.version);
                        if ('caches' in window) {
                            const keys = await caches.keys();
                            await Promise.all(keys.map(function (k) { return caches.delete(k); }));
                        }
                        if (swRegistration) {
                            await swRegistration.update().catch(function () {});
                            if (swRegistration.waiting) {
                                swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
                            }
                        }
                        triggerReload();
                        return;
                    }
                }
            }
        } catch { } finally {
            checking = false;
        }
    }

    if ('serviceWorker' in navigator) {
        const hadController = !!navigator.serviceWorker.controller;
        navigator.serviceWorker.addEventListener('controllerchange', function () {
            if (hadController) {
                triggerReload();
            }
        });

        navigator.serviceWorker.register('service-worker.js', { updateViaCache: 'none' })
            .then(function (reg) {
                swRegistration = reg;
                if (reg.waiting) {
                    reg.waiting.postMessage({ type: 'SKIP_WAITING' });
                }
                reg.addEventListener('updatefound', function () {
                    const installing = reg.installing;
                    if (!installing) return;
                    installing.addEventListener('statechange', function () {
                        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                            installing.postMessage({ type: 'SKIP_WAITING' });
                        }
                    });
                });
                checkForUpdate();
            })
            .catch(function (err) {
                console.error('Service worker registration failed:', err);
                checkForUpdate();
            });
    } else {
        checkForUpdate();
    }

    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') {
            checkForUpdate();
        }
    });
    window.addEventListener('pageshow', function (e) {
        if (e.persisted) {
            checkForUpdate();
        }
    });

    // 3. One-tap Share App (Web Share API with clipboard fallback)
    window.loftlinkShare = {
        shareApp: async function (url, title, text) {
            try {
                if (navigator.vibrate) navigator.vibrate(10);
            } catch { }
            const shareUrl = url || window.location.origin;
            const shareTitle = title || 'LoftLink — Direct Local Wi-Fi File Transfer';
            const shareText = text || 'Beam photos, videos & multi-GB files directly between iPhone, Android & PC over local Wi-Fi — zero cloud storage. Open in Safari/Chrome and tap Add to Home Screen:';
            if (navigator.share) {
                try {
                    await navigator.share({
                        title: shareTitle,
                        text: shareText,
                        url: shareUrl
                    });
                    return 'shared';
                } catch (err) {
                    if (err && err.name === 'AbortError') {
                        return 'cancelled';
                    }
                }
            }
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(shareUrl);
                    return 'copied';
                }
            } catch { }
            try {
                const ta = document.createElement('textarea');
                ta.value = shareUrl;
                ta.setAttribute('readonly', '');
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                const ok = document.execCommand('copy');
                ta.remove();
                if (ok) return 'copied';
            } catch { }
            return 'failed';
        }
    };

    // 4. Drain PWA Web Share Target files queued by Service Worker into IndexedDB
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

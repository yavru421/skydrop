window.zlaInterop = {
    generateQR: function (elementId, text) {
        const el = document.getElementById(elementId);
        if (!el) return;
        el.innerHTML = '';
        const canvas = document.createElement('canvas');
        el.appendChild(canvas);
        new QRious({
            element: canvas,
            value: text,
            size: 250,
            background: '#ffffff',
            foreground: '#000000'
        });
    },

    activeQrScanner: null,

    startScanner: async function (elementId, dotNetRef) {
        await this.stopScanner();

        const container = document.getElementById(elementId);
        if (!container) return;
        container.innerHTML = '';

        try {
            const html5QrCode = new Html5Qrcode(elementId);
            this.activeQrScanner = html5QrCode;

            const qrConfig = {
                fps: 15,
                qrbox: (viewfinderWidth, viewfinderHeight) => {
                    const minEdge = Math.min(viewfinderWidth, viewfinderHeight);
                    const edge = Math.max(180, Math.floor(minEdge * 0.75));
                    return { width: edge, height: edge };
                },
                aspectRatio: 1.0
            };

            const onDecoded = (decodedText) => {
                this.stopScanner();
                dotNetRef.invokeMethodAsync('HandleQRScanned', decodedText);
            };

            // Direct environment (back) camera start without any UI dropdown
            try {
                await html5QrCode.start(
                    { facingMode: "environment" },
                    qrConfig,
                    onDecoded,
                    () => {}
                );
            } catch (err) {
                console.warn('FacingMode environment failed, checking camera list...', err);
                const cameras = await Html5Qrcode.getCameras();
                if (cameras && cameras.length > 0) {
                    const selectedCamera = cameras[cameras.length - 1];
                    await html5QrCode.start(
                        selectedCamera.id,
                        qrConfig,
                        onDecoded,
                        () => {}
                    );
                } else {
                    await html5QrCode.start(
                        { facingMode: "user" },
                        qrConfig,
                        onDecoded,
                        () => {}
                    );
                }
            }
        } catch (error) {
            console.error('Failed to start direct QR scanner:', error);
            dotNetRef.invokeMethodAsync('HandleQRScanError', error.message || 'Camera error');
        }
    },

    stopScanner: async function () {
        if (this.activeQrScanner) {
            try {
                if (this.activeQrScanner.isScanning) {
                    await this.activeQrScanner.stop();
                }
                this.activeQrScanner.clear();
            } catch (e) {
                console.warn('Error closing QR scanner:', e);
            } finally {
                this.activeQrScanner = null;
            }
        }
    },

    getRecentPeers: function () {
        try {
            const peers = localStorage.getItem('skydrop_recent_peers');
            return peers ? JSON.parse(peers) : [];
        } catch {
            return [];
        }
    },

    saveRecentPeer: function (peerId) {
        if (!peerId) return;
        try {
            let peers = this.getRecentPeers();
            peers = peers.filter(p => p !== peerId);
            peers.unshift(peerId);
            if (peers.length > 5) peers = peers.slice(0, 5);
            localStorage.setItem('skydrop_recent_peers', JSON.stringify(peers));
        } catch { }
    },

    sendTelemetry: function (eventData) {
        try {
            const payload = JSON.stringify(eventData);
            if (navigator.sendBeacon) {
                navigator.sendBeacon('/api/telemetry', payload);
            } else {
                fetch('/api/telemetry', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: payload,
                    keepalive: true
                }).catch(function() {});
            }
        } catch (e) {
            console.warn('Telemetry send failed:', e);
        }
    }
};

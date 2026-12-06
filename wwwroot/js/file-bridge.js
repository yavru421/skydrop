(function () {
    'use strict';

    const CHUNK_SIZE = 32 * 1024; // 32KB: safe SCTP payload across cellular NAT / TLS 443 TURN
    const BUFFERED_HIGH_WATER = 512 * 1024;
    const BUFFERED_LOW_WATER = 128 * 1024;
    const OPFS_THRESHOLD_BYTES = 16 * 1024 * 1024; // Stream >=16MB files straight to OPFS disk when writable is supported

    let cachedIceServers = null;
    let iceFetchedAt = 0;

    function formatIceServers(turnData) {
        const iceServers = [
            {
                urls: [
                    'stun:stun.cloudflare.com:443',
                    'stun:stun.cloudflare.com:3478',
                    'stun:stun.l.google.com:19302'
                ]
            }
        ];

        if (turnData && Array.isArray(turnData.iceServers)) {
            for (const server of turnData.iceServers) {
                if (!server.urls) continue;
                const urls = Array.isArray(server.urls) ? server.urls : [server.urls];

                const tls443Urls = urls.filter(u => u.includes('443') && u.includes('transport=tcp'));
                const udp443Urls = urls.filter(u => u.includes('443') && !u.includes('transport=tcp'));
                const tcpOtherUrls = urls.filter(u => !u.includes('443') && u.includes('transport=tcp'));
                const udpOtherUrls = urls.filter(u => !u.includes('443') && !u.includes('transport=tcp') && u.startsWith('turn'));

                for (const group of [tls443Urls, udp443Urls, tcpOtherUrls, udpOtherUrls]) {
                    if (group.length > 0 && server.username && server.credential) {
                        iceServers.push({
                            urls: group,
                            username: server.username,
                            credential: server.credential
                        });
                    }
                }
            }
        }
        return iceServers;
    }

    async function getIceServers() {
        const now = Date.now();
        if (cachedIceServers && (now - iceFetchedAt) < 25 * 60 * 1000) {
            return cachedIceServers;
        }
        let iceServers = [
            { urls: 'stun:stun.cloudflare.com:443' },
            { urls: 'stun:stun.l.google.com:19302' }
        ];
        try {
            const response = await fetch('/api/turn', { cache: 'no-store' });
            if (response.ok) {
                const turnData = await response.json();
                iceServers = formatIceServers(turnData);
                cachedIceServers = iceServers;
                iceFetchedAt = now;
            }
        } catch (err) {
            console.warn('TURN credential lookup failed, using STUN fallback:', err);
        }
        return iceServers;
    }

    function createPeer(customId, iceServers) {
        const opts = {
            host: '0.peerjs.com',
            port: 443,
            secure: true,
            config: {
                iceServers: iceServers,
                sdpSemantics: 'unified-plan',
                iceCandidatePoolSize: 10,
                iceTransportPolicy: 'all'
            }
        };
        return customId ? new Peer(customId, opts) : new Peer(opts);
    }

    function waitForBufferDrain(conn) {
        return new Promise((resolve) => {
            const dc = conn && conn.dataChannel;
            if (!dc || !conn.open || dc.bufferedAmount <= BUFFERED_HIGH_WATER) {
                resolve();
                return;
            }
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                try { dc.removeEventListener('bufferedamountlow', onLow); } catch { }
                clearTimeout(timer);
                resolve();
            };
            const onLow = () => finish();
            try {
                dc.bufferedAmountLowThreshold = BUFFERED_LOW_WATER;
                dc.addEventListener('bufferedamountlow', onLow, { once: true });
            } catch { }
            const timer = setTimeout(finish, 30);
        });
    }

    async function readFileSlice(file, start, end) {
        const slice = file.slice(start, end);
        if (typeof slice.arrayBuffer === 'function') {
            return await slice.arrayBuffer();
        }
        return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (e) => resolve(e.target.result);
            reader.onerror = () => reject(reader.error || new Error('Failed to read file slice'));
            reader.readAsArrayBuffer(slice);
        });
    }

    function makeId(prefix) {
        if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
            const bytes = new Uint8Array(4);
            window.crypto.getRandomValues(bytes);
            return prefix + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        }
        return prefix + Math.random().toString(16).slice(2, 10).padEnd(8, '0');
    }

    function isBinaryPayload(data) {
        return data instanceof ArrayBuffer || ArrayBuffer.isView(data) || data instanceof Blob;
    }

    async function normalizeChunkForOpfs(data) {
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
            return data;
        }
        if (data instanceof Blob) {
            return await data.arrayBuffer();
        }
        return new Uint8Array(0);
    }

    function getChunkByteLength(data) {
        if (!data) return 0;
        if (typeof data.byteLength === 'number') return data.byteLength;
        if (typeof data.size === 'number') return data.size;
        if (typeof data.length === 'number') return data.length;
        return 0;
    }

    async function sendBatchOverConnection(conn, files, { onProgress, shouldAbort } = {}) {
        if (!conn || !conn.open) {
            throw new Error('Data channel is not open');
        }
        const list = Array.from(files || []);
        if (list.length === 0) {
            return { fileCount: 0, totalBytes: 0, durationMs: 0 };
        }

        const batchId = makeId('b_');
        const totalBytes = list.reduce((sum, f) => sum + (f.size || 0), 0);
        const startTime = performance.now();
        let sentBytesTotal = 0;
        let lastPct = -1;

        const emitProgress = (pct, idx, name) => {
            if (pct !== lastPct || pct === 100) {
                lastPct = pct;
                if (typeof onProgress === 'function') {
                    onProgress(pct, idx, list.length, name);
                }
            }
        };

        emitProgress(0, 0, list[0].name || 'file');

        conn.send({
            type: 'batch-start',
            batchId,
            fileCount: list.length,
            totalBytes,
            files: list.map(f => ({
                name: f.name || 'file',
                size: f.size || 0,
                fileType: f.type || 'application/octet-stream'
            }))
        });

        for (let i = 0; i < list.length; i++) {
            const file = list[i];
            const size = file.size || 0;
            const name = file.name || `file_${i + 1}`;
            const fileType = file.type || 'application/octet-stream';

            if (!conn.open || (shouldAbort && shouldAbort())) {
                throw new Error('Peer disconnected during transfer');
            }

            conn.send({
                type: 'file-start',
                batchId,
                index: i,
                name,
                size,
                fileType
            });

            let offset = 0;
            while (offset < size) {
                if (!conn.open || (shouldAbort && shouldAbort())) {
                    throw new Error('Peer disconnected during transfer');
                }
                if (conn.dataChannel && conn.dataChannel.bufferedAmount > BUFFERED_HIGH_WATER) {
                    await waitForBufferDrain(conn);
                    continue;
                }

                const nextEnd = Math.min(offset + CHUNK_SIZE, size);
                const chunk = await readFileSlice(file, offset, nextEnd);
                if (!conn.open || (shouldAbort && shouldAbort())) {
                    throw new Error('Peer disconnected during transfer');
                }
                conn.send(chunk);

                const written = chunk.byteLength || (nextEnd - offset);
                offset += written;
                sentBytesTotal += written;

                const pct = totalBytes > 0
                    ? Math.min(99, Math.floor((sentBytesTotal / totalBytes) * 100))
                    : 99;
                emitProgress(pct, i, name);
            }

            conn.send({
                type: 'file-end',
                batchId,
                index: i,
                size
            });
        }

        // Wait briefly for buffered tail to flush before batch-end control frame
        let guard = 0;
        while (conn.open && conn.dataChannel && conn.dataChannel.bufferedAmount > BUFFERED_LOW_WATER && guard < 150) {
            await waitForBufferDrain(conn);
            guard++;
        }

        if (!conn.open || (shouldAbort && shouldAbort())) {
            throw new Error('Peer disconnected before completion');
        }

        conn.send({
            type: 'batch-end',
            batchId,
            fileCount: list.length,
            totalBytes
        });

        emitProgress(100, list.length - 1, list[list.length - 1].name || '');
        const durationMs = Math.max(1, Math.round(performance.now() - startTime));
        return { fileCount: list.length, totalBytes, durationMs };
    }

    function triggerDownloadUrl(url, fileName) {
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName || 'download';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
            try { document.body.removeChild(a); } catch { }
        }, 100);
    }

    class ReceiverSession {
        constructor(callbacks) {
            this.callbacks = callbacks || {};
            this.batch = null;
            this.currentFile = null;
            this.gallery = [];
            this.queue = Promise.resolve();
            this._disposed = false;
        }

        enqueue(data) {
            if (this._disposed) return;
            this.queue = this.queue
                .then(() => this._processPacket(data))
                .catch((err) => {
                    console.error('Receiver packet error:', err);
                    if (this.callbacks.onError) {
                        this.callbacks.onError(err.message || 'Receive error');
                    }
                });
        }

        async _processPacket(data) {
            if (this._disposed || !data) return;

            if (!isBinaryPayload(data) && typeof data === 'object' && data.type) {
                if (data.type === 'batch-start') {
                    this.batch = {
                        batchId: data.batchId,
                        fileCount: Number(data.fileCount) || 1,
                        totalBytes: Number(data.totalBytes) || 0,
                        receivedTotalBytes: 0,
                        completedFiles: 0,
                        startedAt: performance.now(),
                        lastPct: -1,
                        completed: false
                    };
                    if (this.callbacks.onProgress) this.callbacks.onProgress(0);
                    return;
                }

                if (data.type === 'file-start') {
                    // Close any orphaned file cleanly before starting the next
                    if (this.currentFile && !this.currentFile.finalized) {
                        await this._abortCurrentFile();
                    }
                    const expectedSize = Number(data.size) || 0;
                    let writable = null;
                    let opfsHandle = null;
                    let opfsTempName = null;

                    if (expectedSize >= OPFS_THRESHOLD_BYTES && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
                        try {
                            const root = await navigator.storage.getDirectory();
                            opfsTempName = makeId('skydrop_rx_') + '.part';
                            opfsHandle = await root.getFileHandle(opfsTempName, { create: true });
                            if (typeof opfsHandle.createWritable === 'function') {
                                writable = await opfsHandle.createWritable();
                            } else {
                                writable = null;
                                opfsHandle = null;
                                await root.removeEntry(opfsTempName).catch(() => { });
                                opfsTempName = null;
                            }
                        } catch (opfsErr) {
                            console.warn('OPFS streaming unavailable, falling back to Blob chunks:', opfsErr);
                            writable = null;
                            opfsHandle = null;
                            opfsTempName = null;
                        }
                    }

                    this.currentFile = {
                        index: Number(data.index) || 0,
                        name: data.name || `file_${Date.now()}`,
                        size: expectedSize,
                        fileType: data.fileType || 'application/octet-stream',
                        receivedBytes: 0,
                        writable,
                        opfsHandle,
                        opfsTempName,
                        chunks: writable ? null : [],
                        finalized: false
                    };
                    return;
                }

                if (data.type === 'file-end') {
                    await this._finalizeCurrentFile();
                    return;
                }

                if (data.type === 'batch-end') {
                    if (!this.batch || this.batch.completed) return;
                    this.batch.completed = true;
                    const durationMs = Math.max(1, Math.round(performance.now() - this.batch.startedAt));
                    const fileCount = this.batch.fileCount;
                    const totalBytes = this.batch.totalBytes;
                    if (this.callbacks.onProgress) this.callbacks.onProgress(100);
                    if (navigator.vibrate) {
                        try { navigator.vibrate([200, 100, 200]); } catch { }
                    }
                    if (this.callbacks.onBatchComplete) {
                        this.callbacks.onBatchComplete({ fileCount, totalBytes, durationMs });
                    }
                    this.batch = null;
                    return;
                }

                // Legacy single-file compatibility if an older cached tab talks to us
                if (data.type === 'metadata') {
                    await this._processPacket({ type: 'batch-start', batchId: makeId('legacy_'), fileCount: 1, totalBytes: Number(data.size) || 0 });
                    await this._processPacket({ type: 'file-start', index: 0, name: data.name, size: Number(data.size) || 0, fileType: data.fileType });
                    return;
                }

                return;
            }

            // Binary chunk path: ONLY accept inside an active file state
            if (!this.currentFile || this.currentFile.finalized) {
                return;
            }

            const byteLen = getChunkByteLength(data);
            if (byteLen === 0) return;

            if (this.currentFile.writable) {
                const buf = await normalizeChunkForOpfs(data);
                await this.currentFile.writable.write(buf);
            } else {
                this.currentFile.chunks.push(data);
            }

            this.currentFile.receivedBytes += byteLen;
            if (this.batch) {
                this.batch.receivedTotalBytes += byteLen;
                const pct = this.batch.totalBytes > 0
                    ? Math.min(99, Math.floor((this.batch.receivedTotalBytes / this.batch.totalBytes) * 100))
                    : 99;
                if (pct !== this.batch.lastPct) {
                    this.batch.lastPct = pct;
                    if (this.callbacks.onProgress) this.callbacks.onProgress(pct);
                }
            }
        }

        async _finalizeCurrentFile() {
            const f = this.currentFile;
            if (!f || f.finalized) return;
            f.finalized = true;
            this.currentFile = null;

            let fileBlob;
            if (f.writable && f.opfsHandle) {
                await f.writable.close();
                fileBlob = await f.opfsHandle.getFile();
            } else {
                fileBlob = new Blob(f.chunks || [], { type: f.fileType });
                f.chunks = null;
            }

            const entry = {
                id: makeId('rx_'),
                name: f.name,
                size: fileBlob.size,
                fileType: f.fileType || 'application/octet-stream',
                blob: fileBlob,
                url: URL.createObjectURL(fileBlob),
                opfsTempName: f.opfsTempName
            };
            this.gallery.push(entry);

            if (this.batch) {
                this.batch.completedFiles++;
            }

            if (this.callbacks.onGalleryChanged) {
                this.callbacks.onGalleryChanged(this.getGalleryDtos());
            }

            // Trigger immediate download automatically; stagger multi-file downloads cleanly while keeping Blob URLs intact in tray for iOS manual tap
            const autoIdx = this.batch ? (this.batch.completedFiles - 1) : 0;
            setTimeout(() => {
                triggerDownloadUrl(entry.url, entry.name);
            }, autoIdx * 220);
        }

        async _abortCurrentFile() {
            const f = this.currentFile;
            this.currentFile = null;
            if (!f) return;
            if (f.writable) {
                try { await f.writable.abort(); } catch { }
            }
            if (f.opfsTempName && navigator.storage?.getDirectory) {
                try {
                    const root = await navigator.storage.getDirectory();
                    await root.removeEntry(f.opfsTempName).catch(() => { });
                } catch { }
            }
            f.chunks = null;
        }

        getGalleryDtos() {
            return this.gallery.map(item => ({
                id: item.id,
                name: item.name,
                size: item.size,
                fileType: item.fileType
            }));
        }

        downloadItem(id) {
            const item = this.gallery.find(g => g.id === id);
            if (!item) return false;
            triggerDownloadUrl(item.url, item.name);
            return true;
        }

        async downloadAllAsZip() {
            if (this.gallery.length === 0) return false;
            if (this.gallery.length === 1) {
                triggerDownloadUrl(this.gallery[0].url, this.gallery[0].name);
                return true;
            }
            if (typeof JSZip === 'undefined') {
                this.gallery.forEach((item, idx) => {
                    setTimeout(() => triggerDownloadUrl(item.url, item.name), idx * 250);
                });
                return true;
            }
            const zip = new JSZip();
            for (const item of this.gallery) {
                zip.file(item.name, item.blob);
            }
            // STORE compression = 0ms CPU overhead for already compressed photos/videos
            const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
            const zipUrl = URL.createObjectURL(zipBlob);
            triggerDownloadUrl(zipUrl, `SkyDrop_Bundle_${Date.now()}.zip`);
            setTimeout(() => URL.revokeObjectURL(zipUrl), 60 * 1000);
            return true;
        }

        async shareAll() {
            if (this.gallery.length === 0) return false;
            try {
                const files = this.gallery.map(g => new File([g.blob], g.name, { type: g.fileType || 'application/octet-stream' }));
                if (navigator.canShare && navigator.canShare({ files })) {
                    await navigator.share({ files, title: 'SkyDrop Transfer' });
                    return true;
                }
            } catch (err) {
                if (err && err.name !== 'AbortError') {
                    console.warn('Web Share API fallback:', err);
                }
            }
            return false;
        }

        async clearGallery() {
            const items = this.gallery;
            this.gallery = [];
            for (const item of items) {
                try { URL.revokeObjectURL(item.url); } catch { }
                if (item.opfsTempName && navigator.storage?.getDirectory) {
                    try {
                        const root = await navigator.storage.getDirectory();
                        await root.removeEntry(item.opfsTempName).catch(() => { });
                    } catch { }
                }
            }
            if (this.callbacks.onGalleryChanged) {
                this.callbacks.onGalleryChanged([]);
            }
        }

        async dispose() {
            this._disposed = true;
            await this._abortCurrentFile();
            await this.clearGallery();
            this.batch = null;
        }
    }

    // =========================================================================
    // 1. PEER-TO-PEER TUNNEL (1-TO-1)
    // =========================================================================
    window.fileBridge = {
        peer: null,
        connection: null,
        dotNetRef: null,
        pendingPeerId: null,
        stagedFiles: [],
        sendQueue: Promise.resolve(),
        receiverSession: null,
        _globalDragInitialized: false,
        _intentionalDispose: false,

        async initialize(dotNetRef) {
            await this.dispose();
            this._intentionalDispose = false;
            this.dotNetRef = dotNetRef;
            this.setupGlobalDragAndDrop();

            this.receiverSession = new ReceiverSession({
                onProgress: (pct) => {
                    if (this.dotNetRef) this.dotNetRef.invokeMethodAsync('TriggerTransferProgress', pct);
                },
                onGalleryChanged: (items) => {
                    if (this.dotNetRef) this.dotNetRef.invokeMethodAsync('TriggerReceivedFilesChanged', items);
                },
                onBatchComplete: ({ fileCount, totalBytes, durationMs }) => {
                    if (this.dotNetRef) {
                        this.dotNetRef.invokeMethodAsync('TriggerTransferComplete', fileCount, totalBytes, durationMs, 'receiver');
                    }
                },
                onError: (msg) => {
                    if (this.dotNetRef) this.dotNetRef.invokeMethodAsync('TriggerError', msg);
                }
            });

            const iceServers = await getIceServers();

            try {
                this.peer = createPeer(null, iceServers);
            } catch (peerErr) {
                console.error('Fatal PeerJS creation error:', peerErr);
                if (this.dotNetRef) this.dotNetRef.invokeMethodAsync('TriggerError', 'Failed to initialize WebRTC peer');
                return;
            }

            this.peer.on('open', (id) => {
                if (this.dotNetRef) {
                    this.dotNetRef.invokeMethodAsync('TriggerPeerIdGenerated', id);
                }
                if (this.pendingPeerId) {
                    const target = this.pendingPeerId;
                    this.pendingPeerId = null;
                    this.connectToPeer(target);
                }
            });

            this.peer.on('connection', (conn) => {
                if (this.connection && this.connection !== conn) {
                    try { this.connection.close(); } catch { }
                }
                this.connection = conn;
                this.setupConnectionHandlers(conn);
            });

            this.peer.on('disconnected', () => {
                // Keep active DataConnection alive if WebRTC P2P is running; quietly reconnect signaling socket
                console.warn('Signaling server socket disconnected; attempting background reconnect...');
                if (this.peer && !this.peer.destroyed && !this._intentionalDispose) {
                    try { this.peer.reconnect(); } catch { }
                }
            });

            this.peer.on('error', (err) => {
                console.error('PeerJS error:', err);
                if (this.dotNetRef) {
                    const msg = err.type === 'peer-unavailable'
                        ? 'Target peer is offline or invalid ID.'
                        : (err.type || err.message || 'Peer signaling error');
                    this.dotNetRef.invokeMethodAsync('TriggerError', msg);
                }
            });
        },

        connectToPeer(peerId) {
            if (!peerId) return;
            if (!this.peer || !this.peer.open) {
                this.pendingPeerId = peerId;
                if (this.peer && this.peer.disconnected && !this.peer.destroyed) {
                    try { this.peer.reconnect(); } catch { }
                }
                return;
            }

            if (this.connection) {
                try { this.connection.close(); } catch { }
            }
            const conn = this.peer.connect(peerId, {
                reliable: true,
                serialization: 'binary'
            });
            this.connection = conn;
            this.setupConnectionHandlers(conn);
        },

        setupConnectionHandlers(conn) {
            if (!conn) return;

            conn.on('open', () => {
                if (this.connection !== conn) return;
                if (this.dotNetRef) {
                    this.dotNetRef.invokeMethodAsync('TriggerConnected');
                }

                if (this.stagedFiles && this.stagedFiles.length > 0) {
                    const filesToSend = [...this.stagedFiles];
                    this.stagedFiles = [];
                    this.notifyStagedFilesChanged();
                    this.enqueueSend(filesToSend);
                }
            });

            conn.on('data', (data) => {
                if (this.connection !== conn || !this.receiverSession) return;
                this.receiverSession.enqueue(data);
            });

            conn.on('close', () => {
                if (this.connection !== conn) return;
                this.connection = null;
                if (!this._intentionalDispose && this.dotNetRef) {
                    this.dotNetRef.invokeMethodAsync('TriggerDisconnected');
                }
            });

            conn.on('error', (err) => {
                if (this.connection !== conn) return;
                console.error('Peer connection error:', err);
                if (this.dotNetRef) {
                    this.dotNetRef.invokeMethodAsync('TriggerError', err.message || 'Connection error');
                }
            });
        },

        enqueueSend(fileList) {
            const files = Array.from(fileList || []);
            if (files.length === 0) return;

            this.sendQueue = this.sendQueue.then(async () => {
                const conn = this.connection;
                if (!conn || !conn.open) return;

                try {
                    const result = await sendBatchOverConnection(conn, files, {
                        onProgress: (pct) => {
                            if (this.dotNetRef) {
                                this.dotNetRef.invokeMethodAsync('TriggerTransferProgress', pct);
                            }
                        },
                        shouldAbort: () => this._intentionalDispose || this.connection !== conn || !conn.open
                    });

                    if (this.dotNetRef && result.fileCount > 0) {
                        this.dotNetRef.invokeMethodAsync(
                            'TriggerTransferComplete',
                            result.fileCount,
                            result.totalBytes,
                            result.durationMs,
                            'sender'
                        );
                    }
                } catch (err) {
                    console.error('Tunnel send error:', err);
                    if (this.dotNetRef && !this._intentionalDispose) {
                        this.dotNetRef.invokeMethodAsync('TriggerError', err.message || 'Transfer interrupted');
                    }
                }
            });
        },

        handleIncomingFiles(fileList) {
            if (!fileList || fileList.length === 0) return;
            const newFiles = Array.from(fileList);

            if (this.connection && this.connection.open) {
                this.enqueueSend(newFiles);
            } else {
                this.stagedFiles.push(...newFiles);
                this.notifyStagedFilesChanged();
            }
        },

        notifyStagedFilesChanged() {
            const count = this.stagedFiles.length;
            const totalBytes = this.stagedFiles.reduce((acc, f) => acc + (f.size || 0), 0);
            const fileNames = this.stagedFiles.map(f => f.name);
            if (this.dotNetRef) {
                this.dotNetRef.invokeMethodAsync('TriggerStagedFilesChanged', count, totalBytes, fileNames);
            }
        },

        clearStagedFiles() {
            this.stagedFiles = [];
            this.notifyStagedFilesChanged();
        },

        downloadReceivedFile(id) {
            return this.receiverSession ? this.receiverSession.downloadItem(id) : false;
        },

        async downloadAllReceivedZip() {
            return this.receiverSession ? await this.receiverSession.downloadAllAsZip() : false;
        },

        async shareReceivedFiles() {
            return this.receiverSession ? await this.receiverSession.shareAll() : false;
        },

        async clearReceivedFiles() {
            if (this.receiverSession) await this.receiverSession.clearGallery();
        },

        setupGlobalDragAndDrop() {
            if (this._globalDragInitialized) return;
            this._globalDragInitialized = true;

            let dragCounter = 0;
            let overlay = document.getElementById('global-drag-overlay');
            if (!overlay) {
                overlay = document.createElement('div');
                overlay.id = 'global-drag-overlay';
                overlay.className = 'global-drag-overlay';
                overlay.innerHTML = '<div class="drag-modal"><div class="drag-icon">⚡</div><div class="drag-title">Drop Files to Stage &amp; Beam</div><div class="drag-subtitle">Files will transfer instantly once connected</div></div>';
                document.body.appendChild(overlay);
            }

            window.addEventListener('dragenter', (e) => {
                if (!this.peer) return;
                e.preventDefault();
                dragCounter++;
                overlay.classList.add('active');
            });

            window.addEventListener('dragover', (e) => {
                if (!this.peer) return;
                e.preventDefault();
                if (e.dataTransfer) {
                    e.dataTransfer.dropEffect = 'copy';
                }
            });

            window.addEventListener('dragleave', (e) => {
                if (!this.peer) return;
                e.preventDefault();
                dragCounter--;
                if (dragCounter <= 0) {
                    dragCounter = 0;
                    overlay.classList.remove('active');
                }
            });

            window.addEventListener('drop', (e) => {
                if (!this.peer) return;
                e.preventDefault();
                dragCounter = 0;
                overlay.classList.remove('active');

                if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                    this.handleIncomingFiles(e.dataTransfer.files);
                }
            });
        },

        setupFilePicker(elementId) {
            const filePicker = document.getElementById(elementId);
            if (!filePicker || filePicker.dataset.skydropBound === '1') return;
            filePicker.dataset.skydropBound = '1';

            filePicker.addEventListener('change', (e) => {
                if (e.target.files && e.target.files.length > 0) {
                    this.handleIncomingFiles(e.target.files);
                    e.target.value = '';
                }
            });
        },

        triggerFilePicker(elementId) {
            const filePicker = document.getElementById(elementId);
            if (filePicker) filePicker.click();
        },

        setupDropZone(elementId) {
            const dropZone = document.getElementById(elementId);
            if (!dropZone || dropZone.dataset.skydropBound === '1') return;
            dropZone.dataset.skydropBound = '1';

            dropZone.addEventListener('dragover', (e) => {
                e.preventDefault();
                e.stopPropagation();
            });

            dropZone.addEventListener('drop', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                    this.handleIncomingFiles(e.dataTransfer.files);
                }
            });
        },

        async dispose() {
            this._intentionalDispose = true;
            this.pendingPeerId = null;
            this.stagedFiles = [];
            if (this.connection) {
                try { this.connection.close(); } catch { }
                this.connection = null;
            }
            if (this.peer) {
                try { this.peer.destroy(); } catch { }
                this.peer = null;
            }
            if (this.receiverSession) {
                await this.receiverSession.dispose();
                this.receiverSession = null;
            }
            this.dotNetRef = null;
        }
    };

    // =========================================================================
    // 2. PEER-TO-MULTIPEER SWARM HUB (1-TO-MANY)
    // =========================================================================
    window.multipeerBridge = {
        peer: null,
        bundleId: null,
        dotNetRef: null,
        stagedFiles: [],
        connections: new Map(), // peerId -> { conn, peerId, label, status, progress, sending, completedCount }
        receiverConn: null,
        receiverSession: null,
        completedTransfers: 0,
        _intentionalDispose: false,
        _memberCounter: 0,

        setupFilePicker(elementId) {
            const picker = document.getElementById(elementId);
            if (!picker || picker.dataset.skydropMultiBound === '1') return;
            picker.dataset.skydropMultiBound = '1';

            picker.addEventListener('change', (e) => {
                if (e.target.files && e.target.files.length > 0) {
                    this.addStagedFiles(e.target.files);
                    e.target.value = '';
                }
            });
        },

        triggerFilePicker(elementId) {
            const el = document.getElementById(elementId);
            if (el) el.click();
        },

        addStagedFiles(fileList) {
            const added = Array.from(fileList || []);
            if (added.length === 0) return;
            this.stagedFiles.push(...added);
            this._notifyStagedChanged();
            // Push updated manifest if broadcast is already live
            if (this.peer && this.peer.open) {
                this._broadcastManifest();
            }
        },

        clearStagedFiles() {
            this.stagedFiles = [];
            this._notifyStagedChanged();
        },

        _notifyStagedChanged() {
            const count = this.stagedFiles.length;
            const totalBytes = this.stagedFiles.reduce((sum, f) => sum + (f.size || 0), 0);
            const fileNames = this.stagedFiles.map(f => f.name);
            if (this.dotNetRef) {
                this.dotNetRef.invokeMethodAsync('TriggerMultiStagedChanged', count, totalBytes, fileNames);
            }
        },

        setHostDotNetRef(dotNetRef) {
            this.dotNetRef = dotNetRef;
        },

        _buildManifestPayload() {
            const totalBytes = this.stagedFiles.reduce((sum, f) => sum + (f.size || 0), 0);
            return {
                type: 'manifest',
                bundleId: this.bundleId,
                fileCount: this.stagedFiles.length,
                totalBytes,
                files: this.stagedFiles.map(f => ({
                    name: f.name || 'file',
                    size: f.size || 0,
                    fileType: f.type || 'application/octet-stream'
                }))
            };
        },

        _broadcastManifest() {
            const payload = this._buildManifestPayload();
            for (const entry of this.connections.values()) {
                if (entry.conn && entry.conn.open) {
                    try { entry.conn.send(payload); } catch { }
                }
            }
        },

        _notifySwarmStatus() {
            if (!this.dotNetRef) return;
            const crew = Array.from(this.connections.values()).map(c => ({
                peerId: c.peerId,
                label: c.label,
                status: c.status,
                progress: c.progress
            }));
            this.dotNetRef.invokeMethodAsync('TriggerSwarmStatusChanged', crew.length, this.completedTransfers, crew);
        },

        async startBroadcast(dotNetRef) {
            await this.dispose(true); // Preserve stagedFiles while starting broadcast
            this._intentionalDispose = false;
            this.dotNetRef = dotNetRef;

            if (this.stagedFiles.length === 0) {
                throw new Error('Select files before generating a group QR code.');
            }

            const iceServers = await getIceServers();
            const tryOpenPeer = (attempt) => new Promise((resolve, reject) => {
                const candidateId = makeId('beam-');
                let peer;
                try {
                    peer = createPeer(candidateId, iceServers);
                } catch (err) {
                    reject(err);
                    return;
                }

                let settled = false;
                peer.on('open', (id) => {
                    if (settled) return;
                    settled = true;
                    this.peer = peer;
                    this.bundleId = id;
                    this._attachBroadcasterHandlers(peer);
                    resolve(id);
                });

                peer.on('error', (err) => {
                    if (!settled && err && err.type === 'unavailable-id' && attempt < 3) {
                        settled = true;
                        try { peer.destroy(); } catch { }
                        tryOpenPeer(attempt + 1).then(resolve, reject);
                        return;
                    }
                    if (!settled) {
                        settled = true;
                        reject(new Error(err?.message || err?.type || 'Failed to open broadcast room'));
                        return;
                    }
                    console.error('Multipeer host error:', err);
                    if (this.dotNetRef) {
                        this.dotNetRef.invokeMethodAsync('TriggerMultiError', err?.message || err?.type || 'Broadcast connection error');
                    }
                });
            });

            return await tryOpenPeer(0);
        },

        _attachBroadcasterHandlers(peer) {
            peer.on('connection', (conn) => {
                const peerId = conn.peer || makeId('crew_');
                this._memberCounter++;
                const entry = {
                    conn,
                    peerId,
                    label: `Crew #${this._memberCounter}`,
                    status: 'Connecting',
                    progress: 0,
                    sending: false
                };
                this.connections.set(peerId, entry);
                this._notifySwarmStatus();

                conn.on('open', () => {
                    entry.status = 'Ready';
                    entry.progress = 0;
                    try {
                        conn.send(this._buildManifestPayload());
                    } catch { }
                    this._notifySwarmStatus();
                });

                conn.on('data', (data) => {
                    if (data && typeof data === 'object' && data.type === 'request-bundle') {
                        this._pumpFilesToCrewMember(entry);
                    }
                });

                conn.on('close', () => {
                    this.connections.delete(peerId);
                    this._notifySwarmStatus();
                });

                conn.on('error', (err) => {
                    console.warn(`Crew connection error (${peerId}):`, err);
                    entry.status = 'Error';
                    this._notifySwarmStatus();
                });
            });

            peer.on('disconnected', () => {
                if (this.peer && !this.peer.destroyed && !this._intentionalDispose) {
                    try { this.peer.reconnect(); } catch { }
                }
            });
        },

        async _pumpFilesToCrewMember(entry) {
            if (!entry || !entry.conn || !entry.conn.open || entry.sending || this.stagedFiles.length === 0) {
                return;
            }
            entry.sending = true;
            entry.status = 'Beaming';
            entry.progress = 0;
            this._notifySwarmStatus();

            const filesSnapshot = [...this.stagedFiles];
            let lastUiPush = 0;

            try {
                const result = await sendBatchOverConnection(entry.conn, filesSnapshot, {
                    onProgress: (pct) => {
                        entry.progress = pct;
                        const now = performance.now();
                        if (pct === 100 || now - lastUiPush >= 120) {
                            lastUiPush = now;
                            this._notifySwarmStatus();
                        }
                    },
                    shouldAbort: () => this._intentionalDispose || !entry.conn || !entry.conn.open
                });

                entry.sending = false;
                entry.status = 'Done';
                entry.progress = 100;
                this.completedTransfers++;
                this._notifySwarmStatus();

                if (this.dotNetRef && result.fileCount > 0) {
                    this.dotNetRef.invokeMethodAsync(
                        'TriggerMultiSenderComplete',
                        result.fileCount,
                        result.totalBytes,
                        result.durationMs,
                        this.bundleId || ''
                    );
                }
            } catch (err) {
                console.warn(`Stream to ${entry.label} failed:`, err);
                entry.sending = false;
                entry.status = 'Interrupted';
                this._notifySwarmStatus();
            }
        },

        broadcastToAllConnected() {
            for (const entry of this.connections.values()) {
                if (entry.conn && entry.conn.open && !entry.sending) {
                    this._pumpFilesToCrewMember(entry);
                }
            }
        },

        // --- RECEIVER SIDE ---
        async joinBundle(dotNetRef, bundleId) {
            await this.dispose(false);
            this._intentionalDispose = false;
            this.dotNetRef = dotNetRef;
            this.bundleId = bundleId;

            this.receiverSession = new ReceiverSession({
                onProgress: (pct) => {
                    if (this.dotNetRef) this.dotNetRef.invokeMethodAsync('TriggerMultiDownloadProgress', pct);
                },
                onGalleryChanged: (items) => {
                    if (this.dotNetRef) this.dotNetRef.invokeMethodAsync('TriggerMultiReceivedFilesChanged', items);
                },
                onBatchComplete: ({ fileCount, totalBytes, durationMs }) => {
                    if (this.dotNetRef) {
                        this.dotNetRef.invokeMethodAsync('TriggerMultiDownloadComplete', fileCount, totalBytes, durationMs);
                    }
                },
                onError: (msg) => {
                    if (this.dotNetRef) this.dotNetRef.invokeMethodAsync('TriggerMultiError', msg);
                }
            });

            const iceServers = await getIceServers();
            try {
                this.peer = createPeer(null, iceServers);
            } catch (err) {
                if (this.dotNetRef) this.dotNetRef.invokeMethodAsync('TriggerMultiError', 'Failed to initialize receiver WebRTC.');
                return;
            }

            this.peer.on('open', () => {
                if (this._intentionalDispose) return;
                const conn = this.peer.connect(bundleId, {
                    reliable: true,
                    serialization: 'binary'
                });
                this.receiverConn = conn;

                conn.on('open', () => {
                    if (this.dotNetRef) this.dotNetRef.invokeMethodAsync('TriggerMultiReceiverConnected');
                });

                conn.on('data', (data) => {
                    if (data && typeof data === 'object' && !isBinaryPayload(data) && data.type === 'manifest') {
                        if (this.dotNetRef) {
                            const files = Array.isArray(data.files) ? data.files : [];
                            this.dotNetRef.invokeMethodAsync(
                                'TriggerMultiManifest',
                                Number(data.fileCount) || files.length,
                                Number(data.totalBytes) || 0,
                                files.map(f => f.name || 'file')
                            );
                        }
                        return;
                    }
                    if (this.receiverSession) {
                        this.receiverSession.enqueue(data);
                    }
                });

                conn.on('close', () => {
                    if (!this._intentionalDispose && this.dotNetRef) {
                        this.dotNetRef.invokeMethodAsync('TriggerMultiError', 'Broadcast host disconnected before transfer completed.');
                    }
                });

                conn.on('error', (err) => {
                    if (this.dotNetRef) {
                        this.dotNetRef.invokeMethodAsync('TriggerMultiError', err?.message || 'Host connection error.');
                    }
                });
            });

            this.peer.on('error', (err) => {
                console.error('Multipeer receiver error:', err);
                const msg = err && err.type === 'peer-unavailable'
                    ? 'Broadcast room ended or host closed the QR screen.'
                    : (err?.message || err?.type || 'Unable to reach broadcast host.');
                if (this.dotNetRef) this.dotNetRef.invokeMethodAsync('TriggerMultiError', msg);
            });
        },

        requestDownload() {
            if (!this.receiverConn || !this.receiverConn.open) {
                if (this.dotNetRef) {
                    this.dotNetRef.invokeMethodAsync('TriggerMultiError', 'Not connected to broadcast host yet. Ask sender to keep QR open.');
                }
                return false;
            }
            this.receiverConn.send({ type: 'request-bundle' });
            return true;
        },

        downloadReceivedFile(id) {
            return this.receiverSession ? this.receiverSession.downloadItem(id) : false;
        },

        async downloadAllReceivedZip() {
            return this.receiverSession ? await this.receiverSession.downloadAllAsZip() : false;
        },

        async shareReceivedFiles() {
            return this.receiverSession ? await this.receiverSession.shareAll() : false;
        },

        async dispose(preserveStagedFiles) {
            this._intentionalDispose = true;
            if (!preserveStagedFiles) {
                this.stagedFiles = [];
            }
            this.bundleId = null;
            this.completedTransfers = 0;
            this._memberCounter = 0;

            for (const entry of this.connections.values()) {
                try { entry.conn.close(); } catch { }
            }
            this.connections.clear();

            if (this.receiverConn) {
                try { this.receiverConn.close(); } catch { }
                this.receiverConn = null;
            }
            if (this.peer) {
                try { this.peer.destroy(); } catch { }
                this.peer = null;
            }
            if (this.receiverSession) {
                await this.receiverSession.dispose();
                this.receiverSession = null;
            }
            this.dotNetRef = null;
        }
    };
})();

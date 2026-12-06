(function () {
  "use strict";

  const CHUNK_SIZE = 64 * 1024; // 64KB chunks: fast on local Wi-Fi, safe on Safari/Chrome SCTP
  const BUFFERED_HIGH_WATER = 1024 * 1024;
  const BUFFERED_LOW_WATER = 256 * 1024;
  const OPFS_THRESHOLD_BYTES = 16 * 1024 * 1024; // >=16MB streams straight to OPFS disk

  // Zero-TURN ICE config: local LAN host candidates + STUN-only (0 bytes ever hit TURN)
  const ZERO_TURN_ICE_CONFIG = {
    iceServers: [
      { urls: "stun:stun.cloudflare.com:3478" },
      { urls: "stun:stun.l.google.com:19302" },
    ],
    iceTransportPolicy: "all",
    bundlePolicy: "max-bundle",
  };

  // --- OPFS Worker Client ---
  class OpfsWorkerClient {
    constructor() {
      this.worker = null;
      this.seq = 0;
      this.pending = new Map();
      this.supported = typeof Worker !== "undefined" && !!(navigator.storage && navigator.storage.getDirectory);
    }

    ensure() {
      if (!this.supported) return false;
      if (!this.worker) {
        this.worker = new Worker("/js/opfs-writer.worker.js?v=20261206");
        this.worker.onmessage = (e) => {
          const { id, ok, error } = e.data || {};
          const p = this.pending.get(id);
          if (!p) return;
          this.pending.delete(id);
          if (ok) p.resolve();
          else p.reject(new Error(error || "OPFS error"));
        };
        this.worker.onerror = () => {
          this.supported = false;
        };
      }
      return true;
    }

    call(cmd, fileName, chunk) {
      if (!this.ensure()) return Promise.reject(new Error("OPFS unavailable"));
      const id = ++this.seq;
      return new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        const msg = { id, cmd, fileName };
        if (chunk) {
          const buf = chunk instanceof ArrayBuffer ? chunk : chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
          msg.chunk = buf;
          this.worker.postMessage(msg, [buf]);
        } else {
          this.worker.postMessage(msg);
        }
      });
    }

    async getOpfsFile(fileName) {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("loftlink_rx", { create: false });
      const fh = await dir.getFileHandle(fileName, { create: false });
      return await fh.getFile();
    }

    async removeOpfsFile(fileName) {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle("loftlink_rx", { create: false });
        await dir.removeEntry(fileName);
      } catch { }
    }
  }

  const opfsClient = new OpfsWorkerClient();

  // --- Screen Wake Lock ---
  let activeWakeLock = null;
  async function acquireWakeLock() {
    if (!("wakeLock" in navigator) || activeWakeLock) return;
    try {
      activeWakeLock = await navigator.wakeLock.request("screen");
      activeWakeLock.addEventListener("release", () => {
        activeWakeLock = null;
      });
    } catch { }
  }

  async function releaseWakeLock() {
    if (!activeWakeLock) return;
    try {
      await activeWakeLock.release();
    } catch { }
    activeWakeLock = null;
  }

  // --- In-Flight Client-Side GPU Image Conversion (HEIC/PNG/WebP/JPEG -> JPEG/PNG/WebP) ---
  function isConvertibleImage(file) {
    const type = (file.type || "").toLowerCase();
    const name = (file.name || "").toLowerCase();
    if (type.startsWith("image/") && !type.includes("svg")) return true;
    return /\.(heic|heif|png|jpe?g|webp|bmp|gif)$/i.test(name);
  }

  function replaceExtension(name, ext) {
    const idx = name.lastIndexOf(".");
    if (idx > 0) return name.slice(0, idx) + "." + ext;
    return name + "." + ext;
  }

  async function decodeImageSource(file) {
    if (typeof createImageBitmap === "function") {
      try {
        const bmp = await createImageBitmap(file);
        return { source: bmp, width: bmp.width, height: bmp.height, cleanup: () => bmp.close() };
      } catch {
        // Fallback to HTMLImageElement (Safari HEIC path)
      }
    }
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Image decode failed"));
        el.src = url;
      });
      return {
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        cleanup: () => URL.revokeObjectURL(url),
      };
    } catch (err) {
      URL.revokeObjectURL(url);
      throw err;
    }
  }

  async function maybeConvertImage(file, targetFormat) {
    if (!targetFormat || targetFormat === "original" || !isConvertibleImage(file)) {
      return { file, converted: false };
    }
    const map = {
      jpeg: { mime: "image/jpeg", ext: "jpg", quality: 0.92 },
      png: { mime: "image/png", ext: "png", quality: undefined },
      webp: { mime: "image/webp", ext: "webp", quality: 0.9 },
    };
    const spec = map[targetFormat];
    if (!spec) return { file, converted: false };

    // Skip if already in target format
    if ((file.type || "").toLowerCase() === spec.mime) {
      return { file, converted: false };
    }

    try {
      const decoded = await decodeImageSource(file);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = decoded.width;
        canvas.height = decoded.height;
        const ctx = canvas.getContext("2d");
        if (spec.mime === "image/jpeg") {
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        ctx.drawImage(decoded.source, 0, 0);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, spec.mime, spec.quality));
        if (!blob) return { file, converted: false };
        const newName = replaceExtension(file.name, spec.ext);
        const convertedFile = new File([blob], newName, { type: spec.mime, lastModified: file.lastModified });
        return { file: convertedFile, converted: true };
      } finally {
        decoded.cleanup();
      }
    } catch (err) {
      console.warn("Image conversion fallback to original:", file.name, err?.message);
      return { file, converted: false };
    }
  }

  // --- Utilities ---
  function waitForDrain(dc) {
    return new Promise((resolve) => {
      if (!dc || dc.readyState !== "open" || dc.bufferedAmount <= BUFFERED_HIGH_WATER) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try { dc.removeEventListener("bufferedamountlow", finish); } catch { }
        clearTimeout(t);
        resolve();
      };
      try {
        dc.bufferedAmountLowThreshold = BUFFERED_LOW_WATER;
        dc.addEventListener("bufferedamountlow", finish, { once: true });
      } catch { }
      const t = setTimeout(finish, 40);
    });
  }

  function detectDeviceInfo() {
    const ua = navigator.userAgent || "";
    const isIpad = /iPad/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (isIpad) return { defaultName: "iPad", platform: "ios" };
    if (/iPhone/i.test(ua)) return { defaultName: "iPhone", platform: "ios" };
    if (/Android/i.test(ua)) return { defaultName: "Android Phone", platform: "android" };
    if (/Windows/i.test(ua)) return { defaultName: "Windows PC", platform: "windows" };
    if (/Macintosh|Mac OS/i.test(ua)) return { defaultName: "Mac", platform: "macos" };
    if (/Linux/i.test(ua)) return { defaultName: "Linux PC", platform: "linux" };
    return { defaultName: "Browser Device", platform: "web" };
  }

  // --- Main Fleet Bridge Singleton ---
  const fleetBridge = {
    dotNetRef: null,
    myDeviceId: null,
    ws: null,
    wsRetryTimer: null,
    wsBackoffMs: 500,
    heartbeatTimer: null,
    intentionalClose: false,
    onlineDeviceIds: new Set(),
    peers: new Map(), // peerDeviceId -> { pc, dc, routeType, status, rxState, txActive }
    receivedFiles: new Map(), // fileId -> { id, peerDeviceId, name, size, type, opfsName, blob }
    basketFiles: [], // [{ id, file, name, size, type }]
    armedDispatches: new Map(), // targetDeviceId -> { targetDeviceId, files, convertFormat, totalBytes, fileCount, armedAt }
    _listenersBound: false,

    detectDeviceInfo() {
      return detectDeviceInfo();
    },

    renderQr(containerId, text) {
      const container = document.getElementById(containerId);
      if (!container) return false;
      container.innerHTML = "";
      if (typeof QRious === "undefined") return false;
      const canvas = document.createElement("canvas");
      new QRious({
        element: canvas,
        value: text,
        size: 230,
        level: "M",
        background: "#ffffff",
        foreground: "#000000",
      });
      container.appendChild(canvas);
      return true;
    },

    copyText(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).then(() => true).catch(() => false);
      }
      return Promise.resolve(false);
    },

    scrubQueryString() {
      try {
        if (window.location.search) {
          window.history.replaceState({}, document.title, window.location.pathname || "/");
        }
      } catch { }
    },

    triggerFilePicker(inputId) {
      const el = document.getElementById(inputId);
      if (el) {
        el.value = "";
        el.click();
      }
    },

    bindPeerInput(inputId, peerDeviceId, convertFormat) {
      const el = document.getElementById(inputId);
      if (!el) return;
      el.onchange = async (e) => {
        const files = Array.from(e.target.files || []);
        if (files.length > 0) {
          await this.sendFilesToPeer(peerDeviceId, files, convertFormat || "original");
        }
        el.value = "";
      };
    },

    bindDropZone(elementId, peerDeviceId, getConvertFormatFn) {
      const el = document.getElementById(elementId);
      if (!el || el.dataset.llBound === peerDeviceId) return;
      el.dataset.llBound = peerDeviceId;

      el.addEventListener("dragover", (e) => {
        e.preventDefault();
        el.classList.add("drag-hover");
      });
      el.addEventListener("dragleave", () => {
        el.classList.remove("drag-hover");
      });
      el.addEventListener("drop", async (e) => {
        e.preventDefault();
        el.classList.remove("drag-hover");
        const files = Array.from(e.dataTransfer?.files || []);
        if (files.length > 0) {
          const fmt = typeof getConvertFormatFn === "function" ? getConvertFormatFn() : (el.dataset.convertFormat || "original");
          await this.sendFilesToPeer(peerDeviceId, files, fmt);
        }
      });
    },

    setDropZoneFormat(elementId, format) {
      const el = document.getElementById(elementId);
      if (el) el.dataset.convertFormat = format || "original";
    },

    // --- Transfer Basket (Accumulate files all day, send on demand or push-to-wake) ---
    bindBasketInput(inputId) {
      const el = document.getElementById(inputId);
      if (!el) return;
      el.onchange = (e) => {
        const files = Array.from(e.target.files || []);
        if (files.length > 0) this.addFilesToBasket(files);
        el.value = "";
      };
    },

    bindBasketDropZone(elementId) {
      const el = document.getElementById(elementId);
      if (!el || el.dataset.llBasketBound === "1") return;
      el.dataset.llBasketBound = "1";
      el.addEventListener("dragover", (e) => {
        e.preventDefault();
        el.classList.add("drag-hover");
      });
      el.addEventListener("dragleave", () => {
        el.classList.remove("drag-hover");
      });
      el.addEventListener("drop", (e) => {
        e.preventDefault();
        el.classList.remove("drag-hover");
        const files = Array.from(e.dataTransfer?.files || []);
        if (files.length > 0) this.addFilesToBasket(files);
      });
    },

    addFilesToBasket(files) {
      for (const f of files) {
        this.basketFiles.push({
          id: `bsk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          file: f,
          name: f.name || "file",
          size: Number(f.size) || 0,
          type: f.type || "application/octet-stream",
        });
      }
      this._notifyBasketChanged();
    },

    removeBasketFile(fileId) {
      this.basketFiles = this.basketFiles.filter((item) => item.id !== fileId);
      this._notifyBasketChanged();
    },

    clearBasket() {
      this.basketFiles = [];
      this._notifyBasketChanged();
    },

    _notifyBasketChanged() {
      if (!this.dotNetRef) return;
      const dtos = this.basketFiles.map((b) => ({
        id: b.id,
        name: b.name,
        size: b.size,
        fileType: b.type,
      }));
      this.dotNetRef.invokeMethodAsync("TriggerBasketChanged", dtos).catch(() => { });
    },

    _notifyArmedChanged() {
      if (!this.dotNetRef) return;
      const list = [];
      for (const d of this.armedDispatches.values()) {
        list.push({
          targetDeviceId: d.targetDeviceId,
          fileCount: d.fileCount,
          totalBytes: d.totalBytes,
          convertFormat: d.convertFormat,
        });
      }
      this.dotNetRef.invokeMethodAsync("TriggerArmedDispatchesChanged", list).catch(() => { });
    },

    async dispatchBasketToPeer(targetDeviceId, convertFormat = "original") {
      if (!targetDeviceId || this.basketFiles.length === 0) {
        return { mode: "empty", ok: false, reason: "Basket is empty." };
      }

      const filesToSend = this.basketFiles.map((b) => b.file);
      const totalBytes = filesToSend.reduce((acc, f) => acc + (f.size || 0), 0);
      const fileCount = filesToSend.length;
      const fmt = convertFormat || "original";

      const entry = this.peers.get(targetDeviceId);
      const liveConnected = entry && entry.dc && entry.dc.readyState === "open" && entry.pc && entry.pc.connectionState === "connected" && !entry.txActive;
      if (liveConnected) {
        this.basketFiles = [];
        this._notifyBasketChanged();
        const ok = await this.sendFilesToPeer(targetDeviceId, filesToSend, fmt);
        return { mode: "sent_now", ok, pushed: false, hasSubscription: true, reason: ok ? "Transfer sent directly!" : "Transfer failed." };
      }

      // Target device is sleeping or still linking: arm auto-send and trigger Web Push wake
      const existing = this.armedDispatches.get(targetDeviceId);
      const mergedFiles = existing ? existing.files.concat(filesToSend) : filesToSend;
      const mergedBytes = mergedFiles.reduce((acc, f) => acc + (f.size || 0), 0);
      this.armedDispatches.set(targetDeviceId, {
        targetDeviceId,
        files: mergedFiles,
        convertFormat: fmt,
        totalBytes: mergedBytes,
        fileCount: mergedFiles.length,
        armedAt: Date.now(),
      });
      this.basketFiles = [];
      this._notifyBasketChanged();
      this._notifyArmedChanged();

      return await this._sendWakePush(targetDeviceId, mergedFiles.length, mergedBytes);
    },

    async repingArmedPeer(targetDeviceId) {
      const armed = this.armedDispatches.get(targetDeviceId);
      if (!armed) return await this._sendWakePush(targetDeviceId, 0, 0);
      return await this._sendWakePush(targetDeviceId, armed.fileCount, armed.totalBytes);
    },

    async pingDevice(targetDeviceId) {
      const armed = this.armedDispatches.get(targetDeviceId);
      if (armed) return await this._sendWakePush(targetDeviceId, armed.fileCount, armed.totalBytes);
      return await this._sendWakePush(targetDeviceId, 0, 0);
    },

    async testPushSelf() {
      try {
        const res = await fetch("/api/push/test", { method: "POST", credentials: "same-origin" });
        const data = await res.json();
        return {
          ok: Boolean(res.ok && data?.ok),
          error: data?.ok
            ? `Test push sent (HTTP ${data.status} via ${data.endpointHost || "push service"})!`
            : (data?.error || `Test push failed (HTTP ${res.status}).`),
        };
      } catch (err) {
        return { ok: false, error: err?.message || "Test push network error." };
      }
    },

    cancelArmedDispatch(targetDeviceId) {
      const armed = this.armedDispatches.get(targetDeviceId);
      if (!armed) return false;
      this.armedDispatches.delete(targetDeviceId);
      this.addFilesToBasket(armed.files);
      this._notifyArmedChanged();
      return true;
    },

    async _sendWakePush(targetDeviceId, fileCount, totalBytes) {
      try {
        const res = await fetch("/api/fleet/wake", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ targetDeviceId, fileCount, totalBytes }),
        });
        const data = await res.json();
        return {
          mode: "armed",
          ok: res.ok,
          pushed: Boolean(data?.pushed),
          hasSubscription: Boolean(data?.hasSubscription),
          reason: data?.reason || data?.error || "Basket armed — waiting for device to open LoftLink.",
        };
      } catch (err) {
        return {
          mode: "armed",
          ok: false,
          pushed: false,
          hasSubscription: false,
          reason: "Basket armed locally (push request failed: " + (err?.message || "network error") + ").",
        };
      }
    },

    // --- Web Push Subscription Helpers (iOS 16.4+ Home Screen PWA & Desktop) ---
    _urlBase64ToUint8Array(base64String) {
      const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
      const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
      const rawData = atob(base64);
      const out = new Uint8Array(rawData.length);
      for (let i = 0; i < rawData.length; i++) out[i] = rawData.charCodeAt(i);
      return out;
    },

    async _getSwRegistrationFast(timeoutMs = 3500) {
      if (!("serviceWorker" in navigator)) return null;
      try {
        let reg = await navigator.serviceWorker.getRegistration();
        if (!reg) {
          reg = await navigator.serviceWorker.register("/service-worker.js", { updateViaCache: "none" });
        }
        if (reg && reg.active) return reg;
        const ready = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((_, reject) => setTimeout(() => reject(new Error("Service Worker activation timed out")), timeoutMs)),
        ]);
        return ready || reg;
      } catch {
        return await navigator.serviceWorker.getRegistration().catch(() => null);
      }
    },

    async getPushStatus() {
      const ua = navigator.userAgent || "";
      const isIos = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      const isStandalone = Boolean(window.navigator.standalone || (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches));
      const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
      if (!supported) {
        return { supported: false, permission: "unsupported", subscribed: false, isIos, isStandalone };
      }
      let subscribed = false;
      try {
        const reg = await this._getSwRegistrationFast(2000);
        if (reg && reg.pushManager) {
          const sub = await reg.pushManager.getSubscription();
          subscribed = Boolean(sub);
        }
      } catch { }
      return {
        supported: true,
        permission: Notification.permission || "default",
        subscribed,
        isIos,
        isStandalone,
      };
    },

    async enablePushNotifications() {
      try {
        if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
          return { ok: false, error: "Push notifications are not supported in this browser (on iPhone, tap Share → Add to Home Screen first)." };
        }
        // Must invoke Notification.requestPermission() BEFORE any other await to preserve iOS Safari user gesture!
        const perm = await Notification.requestPermission();
        if (perm !== "granted") {
          return { ok: false, error: "Notification permission was denied in browser/OS settings." };
        }

        const [keyRes, reg] = await Promise.all([
          fetch("/api/push/vapid-public-key", { credentials: "same-origin" }),
          this._getSwRegistrationFast(8000),
        ]);
        const keyData = await keyRes.json();
        if (!keyData?.configured || !keyData?.publicKey) {
          return { ok: false, error: "Server VAPID push key is not configured yet." };
        }
        if (!reg || !reg.pushManager) {
          return { ok: false, error: "Service Worker not active yet. Reload once and tap Enable Push Alerts again." };
        }

        const expectedKeyBytes = this._urlBase64ToUint8Array(keyData.publicKey);
        let sub = await reg.pushManager.getSubscription();
        // If an old subscription exists with a different VAPID key, replace it cleanly
        if (sub && sub.options && sub.options.applicationServerKey) {
          const existingBytes = new Uint8Array(sub.options.applicationServerKey);
          const sameKey =
            existingBytes.length === expectedKeyBytes.length &&
            existingBytes.every((b, idx) => b === expectedKeyBytes[idx]);
          if (!sameKey) {
            try { await sub.unsubscribe(); } catch { }
            sub = null;
          }
        }
        if (!sub) {
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: expectedKeyBytes,
          });
        }
        const jsonSub = sub.toJSON();
        const saveRes = await fetch("/api/push/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify(jsonSub),
        });
        if (!saveRes.ok) {
          const errData = await saveRes.json().catch(() => ({}));
          return { ok: false, error: errData?.error || "Failed to save push subscription." };
        }
        return { ok: true, error: null };
      } catch (err) {
        return { ok: false, error: err?.message || "Failed to enable push notifications." };
      }
    },

    async disablePushNotifications() {
      try {
        if ("serviceWorker" in navigator) {
          const reg = await navigator.serviceWorker.ready;
          const sub = await reg.pushManager.getSubscription();
          if (sub) await sub.unsubscribe();
        }
        await fetch("/api/push/subscribe", { method: "DELETE", credentials: "same-origin" });
        return { ok: true, error: null };
      } catch (err) {
        return { ok: false, error: err?.message || "Failed to disable push notifications." };
      }
    },

    async start(dotNetRef, myDeviceId) {
      this.dotNetRef = dotNetRef;
      this.myDeviceId = myDeviceId;
      this.intentionalClose = false;
      this._bindWakeListeners();
      this._connectWs();
      await this.consumeSharedToBasket();
    },

    async consumeSharedToBasket() {
      try {
        if (window.loftlinkShareTarget && typeof window.loftlinkShareTarget.drainSharedFiles === "function") {
          const shared = await window.loftlinkShareTarget.drainSharedFiles();
          if (Array.isArray(shared) && shared.length > 0) {
            this.addFilesToBasket(shared);
            this.scrubQueryString();
            return shared.length;
          }
        }
      } catch { }
      return 0;
    },

    _bindWakeListeners() {
      if (this._listenersBound) return;
      this._listenersBound = true;
      const wake = () => {
        if (this.intentionalClose || !this.myDeviceId) return;
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
          this.wsBackoffMs = 500;
          this._connectWs();
        } else {
          try { this.ws.send(JSON.stringify({ type: "ping" })); } catch { }
          for (const peerId of this.onlineDeviceIds) {
            const entry = this.peers.get(peerId);
            if (!entry || !entry.dc || entry.dc.readyState !== "open" || entry.pc.connectionState !== "connected") {
              if (this.myDeviceId < peerId) {
                this._ensurePeerConnection(peerId, true);
              } else {
                this._sendSignal(peerId, "reconnect", {});
              }
            }
          }
        }
      };
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") wake();
      });
      window.addEventListener("pageshow", wake);
      window.addEventListener("online", wake);
      window.addEventListener("focus", wake);
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.addEventListener("message", (evt) => {
          if (evt.data && evt.data.type === "loftlink-wake") wake();
        });
      }
    },

    _connectWs() {
      if (this.intentionalClose) return;
      clearTimeout(this.wsRetryTimer);
      if (this.ws) {
        try { this.ws.close(); } catch { }
        this.ws = null;
      }

      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${proto}//${window.location.host}/api/fleet/ws`;
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        this.wsBackoffMs = 500;
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            try { this.ws.send(JSON.stringify({ type: "ping" })); } catch { }
          }
        }, 25000);
      };

      ws.onmessage = async (evt) => {
        let msg;
        try { msg = JSON.parse(evt.data); } catch { return; }
        if (!msg) return;

        if (msg.type === "presence" || msg.type === "pong") {
          if (Array.isArray(msg.onlineDeviceIds)) {
            this._handlePresence(msg.onlineDeviceIds);
          }
          return;
        }

        if (msg.fromDeviceId) {
          await this._handleSignal(msg.fromDeviceId, msg.type, msg.payload);
        }
      };

      ws.onclose = () => {
        clearInterval(this.heartbeatTimer);
        if (this.intentionalClose) return;
        this.wsRetryTimer = setTimeout(() => {
          this.wsBackoffMs = Math.min(5000, this.wsBackoffMs * 1.7);
          this._connectWs();
        }, this.wsBackoffMs);
      };

      ws.onerror = () => {
        try { ws.close(); } catch { }
      };
    },

    _sendSignal(toDeviceId, type, payload) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        this.ws.send(JSON.stringify({ toDeviceId, type, payload }));
      } catch { }
    },

    _handlePresence(ids) {
      const next = new Set(ids.filter((id) => id !== this.myDeviceId));
      // Tear down peers that went offline
      for (const [peerId, entry] of this.peers.entries()) {
        if (!next.has(peerId)) {
          this._closePeer(peerId);
        }
      }
      this.onlineDeviceIds = next;

      // Proactively link to awake peers (deterministic offerer prevents glare)
      for (const peerId of next) {
        const existing = this.peers.get(peerId);
        const broken = !existing || existing.pc.connectionState === "failed" || existing.pc.connectionState === "closed" || existing.pc.connectionState === "disconnected";
        if (broken) {
          const isInitiator = this.myDeviceId < peerId;
          if (isInitiator) {
            this._ensurePeerConnection(peerId, true);
          } else {
            this._ensurePeerConnection(peerId, false);
            this._sendSignal(peerId, "reconnect", {});
          }
        }
      }
      this._notifyPeerStates();
    },

    _ensurePeerConnection(peerId, isInitiator) {
      this._closePeer(peerId);
      const pc = new RTCPeerConnection(ZERO_TURN_ICE_CONFIG);
      const entry = {
        pc,
        dc: null,
        status: "connecting",
        routeType: "",
        rxState: null,
        txActive: false,
      };
      this.peers.set(peerId, entry);

      pc.onicecandidate = (e) => {
        if (e.candidate) {
          this._sendSignal(peerId, "ice", e.candidate.toJSON());
        }
      };

      pc.onconnectionstatechange = () => {
        const st = pc.connectionState;
        if (st === "connected") {
          entry.status = "connected";
          this._detectRouteType(peerId, pc);
          this._notifyPeerStates();
        } else if (st === "failed" || st === "disconnected") {
          entry.status = "connecting";
          this._notifyPeerStates();
          if (this.onlineDeviceIds.has(peerId) && this.myDeviceId < peerId) {
            setTimeout(() => {
              if (this.onlineDeviceIds.has(peerId) && this.peers.get(peerId) === entry && pc.connectionState !== "connected") {
                this._ensurePeerConnection(peerId, true);
              }
            }, 1500);
          }
        }
      };

      pc.ondatachannel = (e) => {
        this._attachDataChannel(peerId, entry, e.channel);
      };

      if (isInitiator) {
        const dc = pc.createDataChannel("loftlink-data", { ordered: true });
        this._attachDataChannel(peerId, entry, dc);
        pc.createOffer()
          .then((offer) => pc.setLocalDescription(offer))
          .then(() => this._sendSignal(peerId, "offer", pc.localDescription))
          .catch((err) => console.warn("Offer error:", err));
      }

      this._notifyPeerStates();
      return entry;
    },

    async _handleSignal(fromDeviceId, type, payload) {
      if (type === "reconnect") {
        if (this.myDeviceId < fromDeviceId) {
          this._ensurePeerConnection(fromDeviceId, true);
        }
        return;
      }

      if (type === "offer") {
        const entry = this._ensurePeerConnection(fromDeviceId, false);
        try {
          await entry.pc.setRemoteDescription(new RTCSessionDescription(payload));
          const answer = await entry.pc.createAnswer();
          await entry.pc.setLocalDescription(answer);
          this._sendSignal(fromDeviceId, "answer", entry.pc.localDescription);
        } catch (err) {
          console.warn("Answer error:", err);
        }
        return;
      }

      const entry = this.peers.get(fromDeviceId);
      if (!entry) return;

      if (type === "answer") {
        try {
          if (entry.pc.signalingState === "have-local-offer") {
            await entry.pc.setRemoteDescription(new RTCSessionDescription(payload));
          }
        } catch (err) {
          console.warn("Set remote answer error:", err);
        }
      } else if (type === "ice" && payload) {
        try {
          await entry.pc.addIceCandidate(new RTCIceCandidate(payload));
        } catch { }
      }
    },

    _attachDataChannel(peerId, entry, dc) {
      dc.binaryType = "arraybuffer";
      entry.dc = dc;

      dc.onopen = () => {
        entry.status = "connected";
        this._detectRouteType(peerId, entry.pc);
        this._notifyPeerStates();

        // Auto-send any armed basket waiting for this device to wake!
        if (this.armedDispatches.has(peerId) && !entry.txActive) {
          const armed = this.armedDispatches.get(peerId);
          this.armedDispatches.delete(peerId);
          this._notifyArmedChanged();
          setTimeout(() => {
            this.sendFilesToPeer(peerId, armed.files, armed.convertFormat);
          }, 150);
        }
      };

      dc.onclose = () => {
        if (entry.status === "connected") {
          entry.status = "connecting";
          this._notifyPeerStates();
        }
      };

      dc.onmessage = (e) => {
        this._handleIncomingData(peerId, entry, e.data);
      };
    },

    async _detectRouteType(peerId, pc) {
      try {
        const stats = await pc.getStats();
        let selectedPair = null;
        stats.forEach((report) => {
          if (report.type === "candidate-pair" && (report.nominated || report.state === "succeeded")) {
            if (!selectedPair || report.nominated) selectedPair = report;
          }
        });
        if (selectedPair) {
          const local = stats.get(selectedPair.localCandidateId);
          const remote = stats.get(selectedPair.remoteCandidateId);
          const entry = this.peers.get(peerId);
          if (entry && local && remote) {
            if (local.candidateType === "host" && remote.candidateType === "host") {
              entry.routeType = "LAN DIRECT";
            } else if (local.candidateType === "relay" || remote.candidateType === "relay") {
              entry.routeType = "RELAY";
            } else {
              entry.routeType = "DIRECT P2P";
            }
            this._notifyPeerStates();
          }
        }
      } catch { }
    },

    _closePeer(peerId) {
      const entry = this.peers.get(peerId);
      if (!entry) return;
      try { if (entry.dc) entry.dc.close(); } catch { }
      try { if (entry.pc) entry.pc.close(); } catch { }
      this.peers.delete(peerId);
    },

    _notifyPeerStates() {
      if (!this.dotNetRef) return;
      const list = [];
      for (const peerId of this.onlineDeviceIds) {
        const entry = this.peers.get(peerId);
        list.push({
          deviceId: peerId,
          status: entry && entry.dc && entry.dc.readyState === "open" ? "connected" : "connecting",
          routeType: entry?.routeType || "",
        });
      }
      this.dotNetRef.invokeMethodAsync("TriggerFleetPresence", list).catch(() => { });
    },

    // --- Sending Files (with Quota Lease + In-Flight Auto-Convert + Wake Lock) ---
    async sendFilesToPeer(peerDeviceId, fileList, convertFormat = "original") {
      const entry = this.peers.get(peerDeviceId);
      if (!entry || !entry.dc || entry.dc.readyState !== "open") {
        this._emitError("Peer is not connected yet. Make sure LoftLink is open on that device.");
        return false;
      }
      if (entry.txActive) {
        this._emitError("A transfer to this device is already in progress.");
        return false;
      }

      entry.txActive = true;
      await acquireWakeLock();
      try {
        // 1. Optional client-side GPU image conversion before leasing/beaming
        const prepared = [];
        let convertedCount = 0;
        for (const rawFile of fileList) {
          const res = await maybeConvertImage(rawFile, convertFormat);
          prepared.push(res.file);
          if (res.converted) convertedCount++;
        }

        const totalBytes = prepared.reduce((acc, f) => acc + f.size, 0);

        // 2. Request sharded monthly quota lease from FleetDO (0 file bytes sent to server)
        const leaseRes = await fetch("/api/fleet/lease", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ totalBytes, fileCount: prepared.length }),
        });
        const leaseData = await leaseRes.json();
        if (!leaseRes.ok || !leaseData.allowed) {
          if (leaseData.quota && this.dotNetRef) {
            this.dotNetRef.invokeMethodAsync("TriggerQuotaUpdated", leaseData.quota).catch(() => { });
          }
          this._emitError(leaseData.error || "Monthly transfer limit reached.");
          return false;
        }
        if (leaseData.quota && this.dotNetRef) {
          this.dotNetRef.invokeMethodAsync("TriggerQuotaUpdated", leaseData.quota).catch(() => { });
        }

        // 3. Stream files over direct WebRTC DataChannel
        const dc = entry.dc;
        const startedAt = performance.now();
        let sentBytes = 0;
        let lastUiAt = 0;

        dc.send(JSON.stringify({
          type: "batch-start",
          fileCount: prepared.length,
          totalBytes,
          convertedCount,
        }));

        for (let i = 0; i < prepared.length; i++) {
          const f = prepared[i];
          dc.send(JSON.stringify({
            type: "file-meta",
            name: f.name,
            size: f.size,
            mime: f.type || "application/octet-stream",
            index: i,
            totalFiles: prepared.length,
          }));

          let offset = 0;
          while (offset < f.size) {
            if (dc.readyState !== "open") throw new Error("Peer disconnected mid-transfer.");
            await waitForDrain(dc);
            const end = Math.min(offset + CHUNK_SIZE, f.size);
            const buf = await f.slice(offset, end).arrayBuffer();
            dc.send(buf);
            offset = end;
            sentBytes += buf.byteLength;

            const now = performance.now();
            if (now - lastUiAt > 120 || sentBytes >= totalBytes) {
              lastUiAt = now;
              const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
              const mbps = (sentBytes / (1024 * 1024)) / elapsedSec;
              const pct = totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 100;
              this._emitProgress(peerDeviceId, "sending", pct, mbps, f.name, false);
            }
          }

          dc.send(JSON.stringify({ type: "file-end", index: i }));
        }

        dc.send(JSON.stringify({ type: "batch-end" }));
        const durationMs = Math.round(performance.now() - startedAt);
        if (this.dotNetRef) {
          this.dotNetRef.invokeMethodAsync("TriggerTransferComplete", peerDeviceId, "sent", prepared.length, totalBytes, durationMs, convertedCount).catch(() => { });
        }
        return true;
      } catch (err) {
        this._emitError(err?.message || "Transfer failed.");
        return false;
      } finally {
        entry.txActive = false;
        await releaseWakeLock();
      }
    },

    // --- Receiving Files (Sequential Queue + OPFS Worker for >=16MB) ---
    _handleIncomingData(peerId, entry, data) {
      if (!entry.rxQueue) {
        entry.rxQueue = Promise.resolve();
      }
      entry.rxQueue = entry.rxQueue
        .then(() => this._processIncomingItem(peerId, entry, data))
        .catch((err) => this._emitError(err?.message || "Receive error."));
    },

    async _processIncomingItem(peerId, entry, data) {
      if (typeof data === "string") {
        let msg;
        try { msg = JSON.parse(data); } catch { return; }

        if (msg.type === "batch-start") {
          await acquireWakeLock();
          entry.rxBatch = {
            startedAt: performance.now(),
            totalBytes: Number(msg.totalBytes) || 0,
            receivedBytes: 0,
            fileCount: Number(msg.fileCount) || 1,
            lastUiAt: 0,
          };
          return;
        }

        if (msg.type === "file-meta") {
          const size = Number(msg.size) || 0;
          const useOpfs = size >= OPFS_THRESHOLD_BYTES && opfsClient.supported;
          const opfsName = useOpfs ? `ll_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` : null;
          if (useOpfs) {
            try {
              await opfsClient.call("open", opfsName);
            } catch {
              entry.rxFile = { meta: msg, useOpfs: false, chunks: [], received: 0 };
              return;
            }
          }
          entry.rxFile = { meta: msg, useOpfs, opfsName, chunks: [], received: 0 };
          return;
        }

        if (msg.type === "file-end" && entry.rxFile) {
          const rf = entry.rxFile;
          entry.rxFile = null;
          let blob = null;
          if (rf.useOpfs) {
            await opfsClient.call("close", rf.opfsName);
          } else {
            blob = new Blob(rf.chunks, { type: rf.meta.mime || "application/octet-stream" });
            rf.chunks = [];
          }
          const fileId = `rx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          this.receivedFiles.set(fileId, {
            id: fileId,
            peerDeviceId: peerId,
            name: rf.meta.name || "file",
            size: Number(rf.meta.size) || rf.received,
            type: rf.meta.mime || "application/octet-stream",
            opfsName: rf.useOpfs ? rf.opfsName : null,
            blob,
          });
          this._notifyReceivedFiles(peerId);
          return;
        }

        if (msg.type === "batch-end" && entry.rxBatch) {
          const b = entry.rxBatch;
          entry.rxBatch = null;
          await releaseWakeLock();
          const durationMs = Math.round(performance.now() - b.startedAt);
          if (this.dotNetRef) {
            this.dotNetRef.invokeMethodAsync("TriggerTransferComplete", peerId, "received", b.fileCount, b.receivedBytes, durationMs, 0).catch(() => { });
          }
          return;
        }
        return;
      }

      // Binary chunk
      const rf = entry.rxFile;
      if (!rf) return;
      const chunkBytes = data instanceof ArrayBuffer ? data : data.buffer;
      rf.received += chunkBytes.byteLength;

      if (rf.useOpfs) {
        await opfsClient.call("write", rf.opfsName, chunkBytes);
      } else {
        rf.chunks.push(chunkBytes);
      }

      if (entry.rxBatch) {
        entry.rxBatch.receivedBytes += chunkBytes.byteLength;
        const now = performance.now();
        if (now - entry.rxBatch.lastUiAt > 120 || entry.rxBatch.receivedBytes >= entry.rxBatch.totalBytes) {
          entry.rxBatch.lastUiAt = now;
          const elapsedSec = Math.max(0.05, (now - entry.rxBatch.startedAt) / 1000);
          const mbps = (entry.rxBatch.receivedBytes / (1024 * 1024)) / elapsedSec;
          const pct = entry.rxBatch.totalBytes > 0
            ? Math.min(100, Math.round((entry.rxBatch.receivedBytes / entry.rxBatch.totalBytes) * 100))
            : 100;
          this._emitProgress(peerId, "receiving", pct, mbps, rf.meta.name, rf.useOpfs);
        }
      }
    },

    _notifyReceivedFiles(peerId) {
      if (!this.dotNetRef) return;
      const items = [];
      for (const f of this.receivedFiles.values()) {
        if (f.peerDeviceId === peerId) {
          items.push({ id: f.id, name: f.name, size: f.size, fileType: f.type, isOpfs: Boolean(f.opfsName) });
        }
      }
      this.dotNetRef.invokeMethodAsync("TriggerReceivedFilesChanged", peerId, items).catch(() => { });
    },

    async _getFileBlob(item) {
      if (item.opfsName) {
        return await opfsClient.getOpfsFile(item.opfsName);
      }
      return item.blob;
    },

    async downloadReceivedFile(fileId) {
      const item = this.receivedFiles.get(fileId);
      if (!item) return false;
      const blob = await this._getFileBlob(item);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = item.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      return true;
    },

    async downloadAllZip(peerDeviceId) {
      if (typeof JSZip === "undefined") return false;
      const items = Array.from(this.receivedFiles.values()).filter((f) => f.peerDeviceId === peerDeviceId);
      if (items.length === 0) return false;
      const zip = new JSZip();
      for (const item of items) {
        const blob = await this._getFileBlob(item);
        zip.file(item.name, blob);
      }
      const out = await zip.generateAsync({ type: "blob" });
      const url = URL.createObjectURL(out);
      const a = document.createElement("a");
      a.href = url;
      a.download = `LoftLink_Files_${Date.now()}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 15000);
      return true;
    },

    async shareReceivedFiles(peerDeviceId) {
      if (!navigator.share) return false;
      const items = Array.from(this.receivedFiles.values()).filter((f) => f.peerDeviceId === peerDeviceId);
      if (items.length === 0) return false;
      const files = [];
      for (const item of items) {
        const blob = await this._getFileBlob(item);
        files.push(new File([blob], item.name, { type: item.type || "application/octet-stream" }));
      }
      if (navigator.canShare && !navigator.canShare({ files })) return false;
      await navigator.share({ files, title: "LoftLink Files" });
      return true;
    },

    _emitProgress(peerId, direction, pct, mbps, fileName, isOpfs) {
      if (!this.dotNetRef) return;
      this.dotNetRef
        .invokeMethodAsync("TriggerTransferProgress", peerId, direction, pct, Math.round(mbps * 10) / 10, fileName || "", Boolean(isOpfs))
        .catch(() => { });
    },

    _emitError(msg) {
      if (!this.dotNetRef) return;
      this.dotNetRef.invokeMethodAsync("TriggerError", String(msg || "Unknown error")).catch(() => { });
    },

    async dispose() {
      this.intentionalClose = true;
      clearTimeout(this.wsRetryTimer);
      clearInterval(this.heartbeatTimer);
      if (this.ws) {
        try { this.ws.close(); } catch { }
        this.ws = null;
      }
      for (const peerId of Array.from(this.peers.keys())) {
        this._closePeer(peerId);
      }
      for (const item of this.receivedFiles.values()) {
        if (item.opfsName) await opfsClient.removeOpfsFile(item.opfsName);
      }
      this.receivedFiles.clear();
      this.basketFiles = [];
      this.armedDispatches.clear();
      this.onlineDeviceIds.clear();
      this.dotNetRef = null;
      await releaseWakeLock();
    },
  };

  window.fleetBridge = fleetBridge;
})();

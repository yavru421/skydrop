// LoftLink OPFS SyncAccessHandle Web Worker (iOS Safari 17+ & Desktop Chrome/Edge)
// Streams multi-GB incoming files straight to disk with < 10 MB RAM.

const handles = new Map();

self.onmessage = async (e) => {
  const { id, cmd, fileName, chunk } = e.data || {};
  try {
    if (cmd === "open") {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("loftlink_rx", { create: true });
      const fileHandle = await dir.getFileHandle(fileName, { create: true });
      const syncHandle = await fileHandle.createSyncAccessHandle();
      syncHandle.truncate(0);
      handles.set(fileName, { syncHandle, offset: 0 });
      self.postMessage({ id, ok: true });
      return;
    }

    if (cmd === "write") {
      const entry = handles.get(fileName);
      if (!entry) throw new Error("OPFS handle not open");
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      entry.syncHandle.write(bytes, { at: entry.offset });
      entry.offset += bytes.byteLength;
      self.postMessage({ id, ok: true });
      return;
    }

    if (cmd === "close") {
      const entry = handles.get(fileName);
      if (entry) {
        entry.syncHandle.flush();
        entry.syncHandle.close();
        handles.delete(fileName);
      }
      self.postMessage({ id, ok: true });
      return;
    }

    if (cmd === "abort") {
      const entry = handles.get(fileName);
      if (entry) {
        try { entry.syncHandle.close(); } catch { }
        handles.delete(fileName);
      }
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle("loftlink_rx", { create: false });
        await dir.removeEntry(fileName);
      } catch { }
      self.postMessage({ id, ok: true });
      return;
    }

    self.postMessage({ id, ok: false, error: "Unknown command" });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};

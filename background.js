import {
  buildMediaPlaylist,
  classifyUrl,
  extensionFor,
  formatStamp,
  parsePlaylist,
  sanitizeName,
} from "./playlist.js";

const OFFSCREEN_PATH = "offscreen.html";
const FALLBACK_DELAY_MS = 450;
const sessions = new Map();
const captured = new Set();
const pendingFallbacks = new Map();
let creatingOffscreen = null;
let settings = { enabled: true, folderName: "" };

function captureId(tabId, url) {
  return `${tabId}::${url}`;
}

function bytesToBase64(bytes) {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function loadSettings() {
  const stored = await chrome.storage.local.get({
    enabled: true,
    folderName: "",
  });
  settings = stored;
  return settings;
}

async function saveSettings(patch) {
  settings = { ...(await loadSettings()), ...patch };
  await chrome.storage.local.set(settings);
  await broadcastConfig();
  return settings;
}

async function broadcastConfig() {
  const tabs = await chrome.tabs.query({});
  await Promise.all(
    tabs.map((tab) =>
      chrome.tabs.sendMessage(tab.id, { type: "config", enabled: settings.enabled }).catch(() => {})
    )
  );
}

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  if (contexts.length) return;
  creatingOffscreen ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ["BLOBS"],
      justification: "Write captured HLS chunks and playlists into the folder the user selected.",
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  await creatingOffscreen;
}

async function callOffscreen(message) {
  await ensureOffscreen();
  const response = await chrome.runtime.sendMessage({ target: "offscreen", ...message });
  if (!response?.ok) {
    const error = new Error(response?.error || "Could not write to the save folder.");
    error.code = response?.code || "write-failed";
    throw error;
  }
  return response.result;
}

function publicSession(session) {
  if (!session) return null;
  return {
    tabId: session.tabId,
    pageUrl: session.pageUrl,
    folder: session.folder,
    chunks: session.segments.length,
    bytes: session.bytes,
    startedAt: session.startedAt,
    finalized: session.finalized,
    lastError: session.lastError || "",
    drm: session.drm,
    playlist: `${session.folder}/index.m3u8`,
  };
}

async function persistRuntime() {
  const payload = {};
  for (const [tabId, session] of sessions) {
    payload[tabId] = {
      ...publicSession(session),
      targetDuration: session.targetDuration,
      nextIndex: session.nextIndex,
      nextKey: session.nextKey,
      mapFile: session.mapFile,
      segments: session.segments,
      keys: [...session.keys.entries()],
      seen: [...session.seen],
      playlistIndex: [...session.playlistIndex.entries()],
      savedFiles: [...(session.savedFiles || new Map()).entries()],
      mapSource: session.mapSource || "",
    };
  }
  await chrome.storage.session.set({ sessions: payload });
}

async function restoreRuntime() {
  const stored = await chrome.storage.session.get({ sessions: {} });
  for (const [tabId, raw] of Object.entries(stored.sessions || {})) {
    sessions.set(Number(tabId), {
      ...raw,
      tabId: Number(tabId),
      keys: new Map(raw.keys || []),
      seen: new Set(raw.seen || []),
      playlistIndex: new Map(raw.playlistIndex || []),
      savedFiles: new Map(raw.savedFiles || []),
      lastError: raw.lastError || "",
      writeChain: Promise.resolve(),
    });
  }
}

async function ensureSession(tabId, pageUrl) {
  if (sessions.has(tabId) && !sessions.get(tabId).finalized) return sessions.get(tabId);
  let host = "stream";
  try {
    host = sanitizeName(new URL(pageUrl).hostname);
  } catch {
    host = "stream";
  }
  const session = {
    tabId,
    pageUrl,
    folder: `${host}_${formatStamp()}`,
    segments: [],
    seen: new Set(),
    playlistIndex: new Map(),
    keys: new Map(),
    savedFiles: new Map(),
    mapFile: "",
    mapSource: "",
    nextIndex: 1,
    nextKey: 1,
    targetDuration: 6,
    bytes: 0,
    startedAt: Date.now(),
    finalized: false,
    lastError: "",
    drm: false,
    writeChain: Promise.resolve(),
  };
  sessions.set(tabId, session);
  await persistRuntime();
  return session;
}

function enqueueSession(session, task) {
  const run = session.writeChain.then(task, task);
  session.writeChain = run.catch((error) => {
    session.lastError = error.message || String(error);
  });
  return run;
}

async function writePlaylist(session, finalized = session.finalized) {
  applyPlaylistMeta(session);
  const text = buildMediaPlaylist(session, finalized);
  await callOffscreen({
    type: "write-file",
    path: `${session.folder}/index.m3u8`,
    text,
  });
}

function keyLineFor(session, key) {
  if (!key || !key.method || key.method === "NONE") return "#EXT-X-KEY:METHOD=NONE";
  if (/SAMPLE-AES|WIDEVINE|FAIRPLAY|PLAYREADY/i.test(`${key.method} ${key.keyformat || ""}`)) {
    session.drm = true;
  }
  if (!key.uri) return key.raw || `#EXT-X-KEY:METHOD=${key.method}`;
  if (!session.keys.has(key.uri)) return key.raw || "";
  const saved = session.keys.get(key.uri);
  const iv = key.iv ? `,IV=${key.iv}` : "";
  const format = key.keyformat ? `,KEYFORMAT="${key.keyformat}"` : "";
  return `#EXT-X-KEY:METHOD=${key.method},URI="${saved}"${iv}${format}`;
}

async function saveBinary(session, url, bytes, contentType, kind) {
  const ext = extensionFor(url, contentType, kind);
  let relative;
  if (kind === "key") {
    relative = `keys/key-${String(session.nextKey).padStart(3, "0")}.${ext === "ts" ? "key" : ext}`;
    session.nextKey += 1;
    session.keys.set(url, relative);
  } else if (session.mapSource && url === session.mapSource) {
    relative = `chunks/init.${ext === "ts" ? "mp4" : ext}`;
    session.mapFile = relative;
  } else {
    relative = `chunks/${String(session.nextIndex).padStart(6, "0")}.${ext}`;
    session.nextIndex += 1;
  }

  await callOffscreen({
    type: "write-file",
    path: `${session.folder}/${relative}`,
    dataBase64: bytesToBase64(bytes),
  });
  session.bytes += bytes.byteLength;
  session.savedFiles.set(url, relative);
  return relative;
}

function promoteInitMap(session) {
  if (!session.mapSource) return;
  const saved = session.savedFiles.get(session.mapSource);
  if (saved) session.mapFile = saved;
  session.segments = session.segments.filter((segment) => segment.url !== session.mapSource);
}

function applyPlaylistMeta(session) {
  for (const segment of session.segments) {
    const meta = session.playlistIndex.get(segment.url);
    if (!meta) continue;
    segment.duration = meta.duration || segment.duration;
    segment.discontinuity = Boolean(meta.discontinuity);
    segment.mapFile = session.mapFile || "";
    segment.keyLine = meta.key ? keyLineFor(session, meta.key) : "";
    segment.sequence = meta.sequence;
  }
  session.segments.sort((a, b) => {
    const left = Number.isFinite(a.sequence) ? a.sequence : Number.MAX_SAFE_INTEGER;
    const right = Number.isFinite(b.sequence) ? b.sequence : Number.MAX_SAFE_INTEGER;
    return left - right;
  });
}

async function handlePlaylist(tabId, pageUrl, url, text) {
  const session = await ensureSession(tabId, pageUrl);
  return enqueueSession(session, async () => {
    const parsed = parsePlaylist(text, url);
    if (parsed.isMaster) return;
    session.targetDuration = parsed.targetDuration || session.targetDuration;
    for (const map of parsed.maps) session.mapSource = map.uri;
    for (const segment of parsed.segments) {
      session.playlistIndex.set(segment.uri, segment);
    }
    promoteInitMap(session);
    applyPlaylistMeta(session);
    if (session.segments.length) await writePlaylist(session, false);
    await persistRuntime();
  });
}

async function handleBinary(tabId, pageUrl, url, bytes, contentType) {
  const kind = classifyUrl(url, contentType) === "key" ? "key" : "segment";
  const session = await ensureSession(tabId, pageUrl);
  return enqueueSession(session, async () => {
    if (session.finalized || session.seen.has(url)) return;

    try {
      if (kind === "key") {
        await saveBinary(session, url, bytes, contentType, "key");
        session.seen.add(url);
        await persistRuntime();
        return;
      }

      const filename = await saveBinary(session, url, bytes, contentType, "segment");
      session.seen.add(url);
      if (session.mapSource && url === session.mapSource) {
        promoteInitMap(session);
        await persistRuntime();
        return;
      }

      const meta = session.playlistIndex.get(url);
      session.segments.push({
        url,
        filename,
        duration: meta?.duration || session.targetDuration || 6,
        discontinuity: Boolean(meta?.discontinuity),
        mapFile: session.mapFile || "",
        keyLine: meta?.key ? keyLineFor(session, meta.key) : "",
      });
    promoteInitMap(session);
    applyPlaylistMeta(session);
    session.lastError = "";
    await writePlaylist(session, false);
      await persistRuntime();
    } catch (error) {
      session.seen.delete(url);
      throw error;
    }
  });
}

async function ingestCapture({ tabId, pageUrl, url, kind, text, bytes, contentType }) {
  if (!settings.enabled || tabId < 0 || !url) return;
  if (!settings.folderName) return;

  const id = captureId(tabId, url);
  captured.add(id);
  if (pendingFallbacks.has(id)) {
    clearTimeout(pendingFallbacks.get(id));
    pendingFallbacks.delete(id);
  }

  const classified = kind === "playlist" ? "playlist" : classifyUrl(url, contentType) || "segment";
  if (classified === "playlist" || kind === "playlist") {
    await handlePlaylist(tabId, pageUrl, url, text || new TextDecoder().decode(bytes || new Uint8Array()));
    return;
  }
  if (!bytes || !bytes.byteLength) return;
  await handleBinary(tabId, pageUrl, url, bytes, contentType);
}

async function fallbackFetch(details) {
  const tab = await chrome.tabs.get(details.tabId).catch(() => null);
  const pageUrl = tab?.url || details.initiator || details.url;
  const response = await fetch(details.url, {
    credentials: "include",
    headers: pageUrl ? { Referer: pageUrl } : {},
  });
  if (!response.ok) return;
  const contentType = response.headers.get("content-type") || "";
  const classified = classifyUrl(details.url, contentType);
  if (classified === "playlist") {
    const text = await response.text();
    await ingestCapture({
      tabId: details.tabId,
      pageUrl,
      url: details.url,
      kind: "playlist",
      text,
      contentType,
    });
    return;
  }
  const buffer = await response.arrayBuffer();
  await ingestCapture({
    tabId: details.tabId,
    pageUrl,
    url: details.url,
    kind: "binary",
    bytes: new Uint8Array(buffer),
    contentType,
  });
}

function scheduleFallback(details) {
  const id = captureId(details.tabId, details.url);
  if (captured.has(id) || pendingFallbacks.has(id)) return;
  const timer = setTimeout(() => {
    pendingFallbacks.delete(id);
    if (captured.has(id) || !settings.enabled) return;
    fallbackFetch(details).catch(() => {});
  }, FALLBACK_DELAY_MS);
  pendingFallbacks.set(id, timer);
}

async function finalizeSession(tabId) {
  const session = sessions.get(tabId);
  if (!session || session.finalized) return publicSession(session);
  return enqueueSession(session, async () => {
    session.finalized = true;
    if (session.segments.length) await writePlaylist(session, true);
    await persistRuntime();
    return publicSession(session);
  });
}

chrome.runtime.onInstalled.addListener(() => {
  loadSettings();
});

chrome.runtime.onStartup.addListener(() => {
  loadSettings();
  restoreRuntime();
});

loadSettings();
restoreRuntime();

chrome.webRequest.onCompleted.addListener(
  (details) => {
    if (!settings.enabled || details.tabId < 0 || details.statusCode >= 400) return;
    const classified = classifyUrl(details.url);
    const known = [...sessions.values()].some(
      (session) => session.playlistIndex.has(details.url) || session.mapSource === details.url || session.keys.has(details.url)
    );
    if (!classified && !known) return;
    scheduleFallback(details);
  },
  { urls: ["http://*/*", "https://*/*"] }
);

chrome.tabs.onRemoved.addListener((tabId) => {
  finalizeSession(tabId).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) finalizeSession(tabId).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === "offscreen") return false;

  const respond = (promise) => {
    promise.then((result) => sendResponse(result)).catch((error) => {
      sendResponse({ ok: false, error: error.message || String(error) });
    });
    return true;
  };

  if (message?.type === "get-config") {
    return respond(loadSettings().then(() => ({ enabled: settings.enabled, folderName: settings.folderName })));
  }

  if (message?.type === "page-capture") {
    const tabId = sender.tab?.id ?? -1;
    const pageUrl = sender.tab?.url || sender.url || message.url;
    const bytes = message.base64 ? base64ToBytes(message.base64) : null;
    return respond(
      ingestCapture({
        tabId,
        pageUrl,
        url: message.url,
        kind: message.kind,
        text: message.text,
        bytes,
        contentType: message.contentType,
      }).then(() => ({ ok: true }))
    );
  }

  if (message?.type === "set-enabled") {
    return respond(saveSettings({ enabled: Boolean(message.enabled) }).then(() => ({ ok: true, settings })));
  }

  if (message?.type === "folder-selected") {
    return respond(
      saveSettings({ folderName: message.folderName || "" }).then(async () => {
        await callOffscreen({ type: "reset-handle" }).catch(() => {});
        await callOffscreen({ type: "ping" });
        return { ok: true, settings };
      })
    );
  }

  if (message?.type === "get-status") {
    return respond(
      (async () => {
        await loadSettings();
        const tabId = message.tabId;
        return {
          ok: true,
          settings,
          session: publicSession(sessions.get(tabId)),
        };
      })()
    );
  }

  if (message?.type === "stop-session") {
    return respond(finalizeSession(message.tabId).then((session) => ({ ok: true, session })));
  }

  if (message?.type === "check-folder") {
    return respond(
      callOffscreen({ type: "ping" })
        .then((result) => ({ ok: true, folderName: result.folderName }))
        .catch((error) => ({ ok: false, error: error.message, code: error.code }))
    );
  }

  return false;
});

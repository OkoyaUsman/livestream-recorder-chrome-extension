import {
  loadDirectoryHandle,
  queryDirectoryPermission,
  saveDirectoryHandle,
} from "./db.js";

const enabledToggle = document.getElementById("enabledToggle");
const chooseFolder = document.getElementById("chooseFolder");
const reauthFolder = document.getElementById("reauthFolder");
const folderLabel = document.getElementById("folderLabel");
const recDot = document.getElementById("recDot");
const statusText = document.getElementById("statusText");
const chunkCount = document.getElementById("chunkCount");
const byteCount = document.getElementById("byteCount");
const playlistPath = document.getElementById("playlistPath");
const errorText = document.getElementById("errorText");
const stopButton = document.getElementById("stopButton");

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

async function currentTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

async function refreshFolderState(folderName) {
  const handle = await loadDirectoryHandle();
  const permission = await queryDirectoryPermission(handle);
  folderLabel.textContent = folderName || handle?.name || "No folder selected";
  const needsAuth = Boolean(handle) && permission !== "granted";
  reauthFolder.classList.toggle("hidden", !needsAuth);
  if (!handle) folderLabel.textContent = "No folder selected";
  else if (needsAuth) folderLabel.textContent = `${handle.name} — access needed`;
}

async function refresh() {
  const tabId = await currentTabId();
  const status = await chrome.runtime.sendMessage({ type: "get-status", tabId });
  const settings = status?.settings || { enabled: false, folderName: "" };
  enabledToggle.checked = Boolean(settings.enabled);
  await refreshFolderState(settings.folderName);

  const session = status?.session;
  recDot.classList.toggle("live", Boolean(settings.enabled && session && !session.finalized && session.chunks));
  if (!settings.folderName) {
    statusText.textContent = "Choose a folder, then play an HLS stream.";
  } else if (!session) {
    statusText.textContent = "Waiting for an .m3u8 stream on this tab.";
  } else if (session.finalized) {
    statusText.textContent = "Recording stopped. Playlist is ready to replay.";
  } else {
    statusText.textContent = session.drm
      ? "Recording. This stream looks DRM-protected, so the saved files may not play."
      : "Recording chunks from the current stream.";
  }

  chunkCount.textContent = String(session?.chunks || 0);
  byteCount.textContent = formatBytes(session?.bytes || 0);
  playlistPath.textContent = session?.playlist || "—";
  errorText.textContent = session?.lastError || "";
  errorText.classList.toggle("hidden", !session?.lastError);
  stopButton.disabled = !session || session.finalized;
}

chooseFolder.addEventListener("click", async () => {
  try {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    await saveDirectoryHandle(handle);
    await chrome.runtime.sendMessage({ type: "folder-selected", folderName: handle.name });
    await refresh();
  } catch (error) {
    if (error?.name !== "AbortError") {
      errorText.textContent = error.message || String(error);
      errorText.classList.remove("hidden");
    }
  }
});

reauthFolder.addEventListener("click", async () => {
  const handle = await loadDirectoryHandle();
  if (!handle) return;
  const permission = await handle.requestPermission({ mode: "readwrite" });
  if (permission === "granted") {
    await chrome.runtime.sendMessage({ type: "folder-selected", folderName: handle.name });
  }
  await refresh();
});

enabledToggle.addEventListener("change", async () => {
  await chrome.runtime.sendMessage({ type: "set-enabled", enabled: enabledToggle.checked });
  await refresh();
});

stopButton.addEventListener("click", async () => {
  const tabId = await currentTabId();
  await chrome.runtime.sendMessage({ type: "stop-session", tabId });
  await refresh();
});

refresh();
setInterval(refresh, 1000);

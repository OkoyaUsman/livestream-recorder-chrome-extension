import { loadDirectoryHandle, queryDirectoryPermission } from "./db.js";

let rootHandle = null;
let writeChain = Promise.resolve();

async function ensureRoot() {
  if (!rootHandle) rootHandle = await loadDirectoryHandle();
  if (!rootHandle) {
    const error = new Error("Choose a save folder in the extension popup.");
    error.code = "missing-folder";
    throw error;
  }
  const permission = await queryDirectoryPermission(rootHandle);
  if (permission !== "granted") {
    const error = new Error("Re-enable folder access from the extension popup.");
    error.code = "permission";
    throw error;
  }
  return rootHandle;
}

async function directoryFor(relativeDir) {
  let dir = await ensureRoot();
  if (!relativeDir) return dir;
  for (const part of relativeDir.split("/").filter(Boolean)) {
    dir = await dir.getDirectoryHandle(part, { create: true });
  }
  return dir;
}

function fromBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function writeFile(relativePath, data) {
  const parts = relativePath.split("/").filter(Boolean);
  const fileName = parts.pop();
  const dir = await directoryFor(parts.join("/"));
  const fileHandle = await dir.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(data);
  await writable.close();
}

function enqueue(task) {
  const run = writeChain.then(task, task);
  writeChain = run.catch(() => {});
  return run;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "offscreen") return false;

  enqueue(async () => {
    if (message.type === "ping") {
      await ensureRoot();
      return { folderName: rootHandle.name };
    }
    if (message.type === "write-file") {
      const payload = message.dataBase64
        ? fromBase64(message.dataBase64)
        : new TextEncoder().encode(message.text || "");
      await writeFile(message.path, payload);
      return { path: message.path };
    }
    if (message.type === "reset-handle") {
      rootHandle = null;
      return { ok: true };
    }
    throw new Error(`Unknown offscreen operation: ${message.type}`);
  })
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) =>
      sendResponse({
        ok: false,
        code: error.code || "write-failed",
        error: error.message || String(error),
      })
    );

  return true;
});

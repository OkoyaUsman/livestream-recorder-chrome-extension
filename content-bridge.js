(() => {
  const PAGE_SOURCE = "lsr-page";
  let enabled = false;

  function postConfig() {
    window.postMessage({ source: "lsr-bridge", type: "config", enabled }, "*");
  }

  async function refreshConfig() {
    try {
      const response = await chrome.runtime.sendMessage({ type: "get-config" });
      enabled = Boolean(response?.enabled);
    } catch {
      enabled = false;
    }
    postConfig();
  }

  function bytesToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunk = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function sendCapture(data) {
    const payload = {
      type: "page-capture",
      kind: data.kind,
      url: data.url,
      contentType: data.contentType || "",
      text: data.text,
    };

    if (data.buffer) payload.base64 = bytesToBase64(data.buffer);

    chrome.runtime.sendMessage(payload).catch(() => {});
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== PAGE_SOURCE) return;
    if (data.type === "ready") {
      postConfig();
      return;
    }
    if (data.type === "capture") sendCapture(data);
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "config") {
      enabled = Boolean(message.enabled);
      postConfig();
    }
  });

  refreshConfig();
  postConfig();
})();

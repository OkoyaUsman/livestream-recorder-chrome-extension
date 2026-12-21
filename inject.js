(() => {
  if (window.__lsrInjected) return;
  window.__lsrInjected = true;

  const SOURCE = "lsr-page";
  let enabled = false;
  const pending = [];
  const PENDING_LIMIT = 40;

  function post(payload, transfer) {
    window.postMessage({ source: SOURCE, ...payload }, "*", transfer || []);
  }

  function requestUrl(input) {
    try {
      if (typeof input === "string") return new URL(input, location.href).href;
      if (input instanceof URL) return input.href;
      if (input && typeof input.url === "string") return new URL(input.url, location.href).href;
    } catch {
      return "";
    }
    return "";
  }

  function looksInteresting(url, contentType) {
    if (!url) return false;
    const lower = url.toLowerCase();
    const type = (contentType || "").toLowerCase();
    return (
      lower.includes(".m3u8") ||
      lower.includes(".ts") ||
      lower.includes(".m4s") ||
      lower.includes(".mp4") ||
      lower.includes(".aac") ||
      lower.includes(".key") ||
      type.includes("mpegurl") ||
      type.includes("mp2t") ||
      type.includes("video/mp4") ||
      type.includes("audio/mp4")
    );
  }

  function emitCapture(record) {
    if (!enabled) {
      if (pending.length < PENDING_LIMIT) pending.push(record);
      return;
    }
    const transfer = record.buffer ? [record.buffer] : [];
    post({ type: "capture", ...record }, transfer);
  }

  function flushPending() {
    while (pending.length) {
      const record = pending.shift();
      const transfer = record.buffer ? [record.buffer] : [];
      post({ type: "capture", ...record }, transfer);
    }
  }

  async function captureFetchResponse(url, response) {
    if (!response || !response.ok) return;
    const contentType = response.headers.get("content-type") || "";
    if (!looksInteresting(url, contentType) && !looksInteresting(response.url, contentType)) return;

    const finalUrl = response.url || url;
    const clone = response.clone();
    const lowerType = contentType.toLowerCase();
    const isPlaylist =
      finalUrl.toLowerCase().includes(".m3u8") || lowerType.includes("mpegurl");

    if (isPlaylist) {
      const text = await clone.text();
      emitCapture({
        kind: "playlist",
        url: finalUrl,
        contentType,
        text,
      });
      return;
    }

    const buffer = await clone.arrayBuffer();
    emitCapture({
      kind: "binary",
      url: finalUrl,
      contentType,
      buffer,
    });
  }

  const originalFetch = window.fetch;
  window.fetch = async function patchedFetch(...args) {
    const url = requestUrl(args[0]);
    const response = await originalFetch.apply(this, args);
    captureFetchResponse(url, response).catch(() => {});
    return response;
  };

  const xhrOpen = XMLHttpRequest.prototype.open;
  const xhrSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function patchedOpen(method, url, ...rest) {
    this.__lsrUrl = requestUrl(url);
    this.__lsrMethod = method;
    return xhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function patchedSend(...args) {
    this.addEventListener("load", function onLoad() {
      try {
        if (this.status < 200 || this.status >= 300) return;
        const url = this.responseURL || this.__lsrUrl;
        const contentType = this.getResponseHeader("content-type") || "";
        if (!looksInteresting(url, contentType)) return;

        const isPlaylist =
          (url || "").toLowerCase().includes(".m3u8") ||
          contentType.toLowerCase().includes("mpegurl");

        if (isPlaylist) {
          let text = "";
          if (typeof this.response === "string") text = this.response;
          else if (this.response instanceof ArrayBuffer) {
            text = new TextDecoder().decode(this.response);
          } else if (this.response instanceof Blob) {
            this.response.text().then((blobText) => {
              emitCapture({ kind: "playlist", url, contentType, text: blobText });
            });
            return;
          } else {
            text = this.responseText || "";
          }
          emitCapture({ kind: "playlist", url, contentType, text });
          return;
        }

        const finish = (buffer) => {
          emitCapture({ kind: "binary", url, contentType, buffer });
        };

        if (this.response instanceof ArrayBuffer) {
          finish(this.response.slice(0));
        } else if (this.response instanceof Blob) {
          this.response.arrayBuffer().then(finish);
        } else if (typeof this.response === "string" && this.response) {
          finish(new TextEncoder().encode(this.response).buffer);
        }
      } catch {
        // Ignore player-specific XHR edge cases.
      }
    });
    return xhrSend.apply(this, args);
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "lsr-bridge") return;
    if (data.type === "config") {
      enabled = Boolean(data.enabled);
      if (enabled) flushPending();
      else pending.length = 0;
    }
  });

  post({ type: "ready" });
})();

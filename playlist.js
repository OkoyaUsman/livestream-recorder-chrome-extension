const PLAYLIST_TYPES = new Set([
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "audio/mpegurl",
  "audio/x-mpegurl",
  "application/mpegurl",
]);

export function classifyUrl(url, contentType = "") {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  const path = parsed.pathname.toLowerCase();
  const type = contentType.split(";")[0].trim().toLowerCase();

  if (path.endsWith(".m3u8") || path.includes(".m3u8") || PLAYLIST_TYPES.has(type)) {
    return "playlist";
  }
  if (path.endsWith(".key") || /(^|\/)(enc[-_]?|aes[-_]?)?keys?(\.|\/|$)/i.test(path)) {
    return "key";
  }
  if (
    /\.(ts|m4s|mp4|m4a|m4v|aac|cmfv|cmfa|vtt|mp3)(\.|$)/i.test(path) ||
    type === "video/mp2t" ||
    type === "video/mp4" ||
    type === "audio/mp4" ||
    type === "audio/aac" ||
    type === "audio/mpeg"
  ) {
    return "segment";
  }
  return null;
}

export function extensionFor(url, contentType = "", kind = "segment") {
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return "";
    }
  })();
  const match = path.match(/\.([a-z0-9]{2,4})$/i);
  if (match) return match[1].toLowerCase();

  const type = contentType.split(";")[0].trim().toLowerCase();
  if (kind === "playlist") return "m3u8";
  if (kind === "key") return "key";
  if (type === "video/mp2t") return "ts";
  if (type === "video/mp4" || type === "audio/mp4") return "m4s";
  if (type === "audio/aac") return "aac";
  if (type === "audio/mpeg") return "mp3";
  return "ts";
}

export function resolveUrl(base, maybeRelative) {
  try {
    return new URL(maybeRelative, base).href;
  } catch {
    return maybeRelative;
  }
}

export function parseAttributes(line) {
  const attrs = {};
  const body = line.includes(":") ? line.slice(line.indexOf(":") + 1) : line;
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
  let match;
  while ((match = re.exec(body))) {
    attrs[match[1].toUpperCase()] = match[3] !== undefined ? match[3] : match[2];
  }
  return attrs;
}

export function parsePlaylist(text, baseUrl) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const isMaster = lines.some((line) => line.startsWith("#EXT-X-STREAM-INF"));
  const result = {
    isMaster,
    targetDuration: 6,
    mediaSequence: 0,
    endlist: false,
    playlistType: "",
    variants: [],
    segments: [],
    maps: [],
    keys: [],
  };

  if (isMaster) {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line.startsWith("#EXT-X-STREAM-INF")) continue;
      const attrs = parseAttributes(line);
      const next = (lines[i + 1] || "").trim();
      if (next && !next.startsWith("#")) {
        result.variants.push({
          uri: resolveUrl(baseUrl, next),
          bandwidth: Number(attrs.BANDWIDTH || 0),
          resolution: attrs.RESOLUTION || "",
        });
      }
    }
    return result;
  }

  let pendingDuration = null;
  let pendingDiscontinuity = false;
  let pendingByteRange = null;
  let currentMap = null;
  let currentKey = null;
  let sequence = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      result.targetDuration = Number(line.split(":")[1]) || result.targetDuration;
    } else if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      result.mediaSequence = Number(line.split(":")[1]) || 0;
      sequence = result.mediaSequence;
    } else if (line.startsWith("#EXT-X-PLAYLIST-TYPE:")) {
      result.playlistType = line.split(":")[1] || "";
    } else if (line === "#EXT-X-ENDLIST") {
      result.endlist = true;
    } else if (line === "#EXT-X-DISCONTINUITY") {
      pendingDiscontinuity = true;
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttributes(line);
      if (attrs.URI) {
        currentMap = {
          uri: resolveUrl(baseUrl, attrs.URI),
          byterange: attrs.BYTERANGE || "",
        };
        result.maps.push(currentMap);
      }
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttributes(line);
      currentKey = {
        method: attrs.METHOD || "NONE",
        uri: attrs.URI ? resolveUrl(baseUrl, attrs.URI) : "",
        iv: attrs.IV || "",
        keyformat: attrs.KEYFORMAT || "",
        raw: line,
      };
      result.keys.push(currentKey);
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingByteRange = line.slice("#EXT-X-BYTERANGE:".length);
    } else if (line.startsWith("#EXTINF:")) {
      pendingDuration = Number(line.slice(8).split(",")[0]) || 0;
    } else if (!line.startsWith("#") && pendingDuration !== null) {
      result.segments.push({
        uri: resolveUrl(baseUrl, line),
        duration: pendingDuration,
        discontinuity: pendingDiscontinuity,
        byterange: pendingByteRange || "",
        map: currentMap,
        key: currentKey,
        sequence,
      });
      sequence += 1;
      pendingDuration = null;
      pendingDiscontinuity = false;
      pendingByteRange = null;
    }
  }

  return result;
}

export function sanitizeName(value) {
  return String(value || "stream")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "stream";
}

export function formatStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "_",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

export function buildMediaPlaylist(session, finalized) {
  const durations = session.segments.map((seg) => seg.duration || 0);
  const maxDuration = Math.max(session.targetDuration || 6, ...durations, 1);
  const target = Math.ceil(maxDuration);
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    `#EXT-X-TARGETDURATION:${target}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    finalized ? "#EXT-X-PLAYLIST-TYPE:VOD" : "#EXT-X-PLAYLIST-TYPE:EVENT",
    "#EXT-X-INDEPENDENT-SEGMENTS",
  ];

  let lastKey = "";
  let lastMap = "";

  for (const seg of session.segments) {
    if (seg.discontinuity) lines.push("#EXT-X-DISCONTINUITY");
    if (seg.mapFile && seg.mapFile !== lastMap) {
      lines.push(`#EXT-X-MAP:URI="${seg.mapFile}"`);
      lastMap = seg.mapFile;
    }
    if (seg.keyLine && seg.keyLine !== lastKey) {
      lines.push(seg.keyLine);
      lastKey = seg.keyLine;
    } else if (!seg.keyLine && lastKey && lastKey !== "#EXT-X-KEY:METHOD=NONE") {
      lines.push("#EXT-X-KEY:METHOD=NONE");
      lastKey = "#EXT-X-KEY:METHOD=NONE";
    }
    lines.push(`#EXTINF:${Number(seg.duration || session.targetDuration || 6).toFixed(3)},`);
    lines.push(seg.filename);
  }

  if (finalized) lines.push("#EXT-X-ENDLIST");
  return `${lines.join("\n")}\n`;
}

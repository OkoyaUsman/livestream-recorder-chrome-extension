import assert from "node:assert/strict";
import { buildMediaPlaylist, classifyUrl, parsePlaylist } from "../playlist.js";

const media = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:12
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="enc.key",IV=0x1
#EXTINF:5.5,
seg12.m4s
#EXT-X-DISCONTINUITY
#EXTINF:4.0,
seg13.m4s
#EXT-X-ENDLIST
`;

const parsed = parsePlaylist(media, "https://cdn.example/live/index.m3u8");
assert.equal(parsed.isMaster, false);
assert.equal(parsed.targetDuration, 6);
assert.equal(parsed.mediaSequence, 12);
assert.equal(parsed.segments.length, 2);
assert.equal(parsed.segments[0].uri, "https://cdn.example/live/seg12.m4s");
assert.equal(parsed.segments[1].discontinuity, true);
assert.equal(parsed.maps[0].uri, "https://cdn.example/live/init.mp4");
assert.equal(parsed.keys[0].uri, "https://cdn.example/live/enc.key");

const master = parsePlaylist(
  `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
low.m3u8
`,
  "https://cdn.example/master.m3u8"
);
assert.equal(master.isMaster, true);
assert.equal(master.variants[0].uri, "https://cdn.example/low.m3u8");

assert.equal(classifyUrl("https://cdn.example/a.ts"), "segment");
assert.equal(classifyUrl("https://cdn.example/live.m3u8"), "playlist");
assert.equal(classifyUrl("https://cdn.example/enc.key"), "key");

const playlist = buildMediaPlaylist(
  {
    targetDuration: 6,
    segments: [
      { filename: "chunks/000001.ts", duration: 5.5, discontinuity: false, mapFile: "", keyLine: "" },
      { filename: "chunks/000002.ts", duration: 4, discontinuity: true, mapFile: "", keyLine: "" },
    ],
  },
  true
);
assert.match(playlist, /#EXT-X-ENDLIST/);
assert.match(playlist, /chunks\/000001\.ts/);
assert.match(playlist, /#EXT-X-DISCONTINUITY/);

console.log("playlist tests passed");

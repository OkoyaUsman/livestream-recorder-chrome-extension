# Livestream Recorder

Chrome extension that records an HLS live stream while you watch it. As the page loads each media chunk, the extension saves that chunk to a local folder and keeps one `index.m3u8` playlist updated so the recording can be replayed later.

## What it does

1. You choose a save folder and leave auto-record on.
2. You open a page with an `.m3u8` player.
3. Each loaded `.ts` / `.m4s` chunk is written to disk.
4. A single playlist is rewritten after every chunk:

```text
ChosenFolder/
  example.com_20261221_101500/
    index.m3u8
    chunks/
      000001.ts
      000002.ts
    keys/
      key-001.key
```

Open `index.m3u8` in VLC, ffplay, or another HLS player to replay the saved stream.

## Install from the Chrome Web Store

1. Open the [Livestream Recorder listing](https://chromewebstore.google.com/detail/livestream-recorder/jhobplakifegnbibdpbimfcabeajimaf).
2. Click **Add to Chrome**, then confirm **Add extension**.
3. Click the extension icon, choose a save folder, and allow write access.
4. Leave **Auto-record** on, then open a page with an HLS live stream.

## Install locally

Use this only if you are developing or testing an unpacked build.

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select this project folder.
5. Click the extension icon, choose a save folder, and allow write access.

## How capture works

- Page players that use `fetch` / `XMLHttpRequest` (hls.js, Video.js, and similar) are copied from the in-page response, so the chunk is saved from the same data the player received.
- Chrome 141+ can play HLS natively. Those requests never pass through page JavaScript, so the extension also watches network traffic and fetches the same chunk URL with the tab’s cookies if the in-page copy did not arrive.

## Limits

- Choose a folder before playback starts. Chrome requires that picker click.
- After a browser restart, Chrome may ask you to re-enable folder access from the popup.
- Widevine / FairPlay / PlayReady DRM streams can be detected, but the saved files usually will not play.
- AES-128 streams are saved with their key files when the player downloads those keys.
- This records media your browser is already allowed to play. Only save streams you have the right to keep.

## Replay

```bash
ffplay "/path/to/ChosenFolder/example.com_20261221_101500/index.m3u8"
```

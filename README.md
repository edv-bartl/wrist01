# Wrist01

Offline voice notes for Pebble watches. Wrist01 records speech **on the watch itself**, so it keeps working when the
phone is out of reach or Bluetooth is unreliable. The audio stays on the watch until the text has been delivered.

It is inspired by the Pebble Index 01 ring: say a thought and it ends up as a note, but recorded on your watch
instead of a ring.

Wrist01 is an independent app. It is not made by, endorsed by or affiliated with Core Devices or Pebble.

## How it works

1. The watch records (8 kHz, 4-bit IMA-ADPCM, about 4 KB per second) and stores the audio in its own storage.
2. As soon as the app is open and the phone is connected, the watch sends the audio to the phone (Bluetooth).
   A Pebble app cannot send in the background: the phone-side script only runs while the app is open on the watch.
3. The phone side (`src/pkjs/index.js`, runs inside the Pebble app) delivers it, every destination is optional:
   - **Transcription service** ([wrist01-transcriptor](https://github.com/edv-bartl/wrist01-transcriptor), or your own),
   - **Timeline pin** on the watch, at the time of the recording,
   - **Index note** (Pebble app, "Notes to self"; third-party apps cannot create feed entries),
   - **Nextcloud** file drop (the audio as WAV),
   - **Webhook** in the format of Index's own webhook (optionally HMAC-signed).
4. The watch deletes the audio only after everything is delivered. If the phone does not know a recording, the watch
   sends it again.

**History:** press DOWN to see the last 10 recordings. The detail view shows the text first and, below it, how each
target answered (done, waiting or failed, the time and the HTTP status). The history is kept compactly on the watch
(a 32-byte header and the text per recording, no JSON) and never contains audio. "Clear history on the watch" is
in the settings.

**Language:** the watch and the settings page show English, or German if the watch's system language is German.

Start it from Quick Launch and it records at once. SELECT starts a new recording even while an earlier one is
still being sent; that one is sent again afterwards. The longest recording is a setting (default 20 s).

## Settings

Open the app's settings in the Pebble app: service URL and token, languages, Index on/off, Nextcloud link, webhook,
longest recording, Quick Launch behaviour. Everything is stored on the phone only.

## Build

Needs the [Pebble SDK](https://developer.repebble.com/). Targets: emery, flint, gabbro.

```
pebble build
pebble install --emulator emery
```

`src/pkjs/config.example.js` shows the optional, git-ignored `config.js` (default service URL).

`test/pkjs-harness.js` runs the phone-side script in Node against a mock Pebble app, a mock Nextcloud and webhook, and a
real transcription service: `node test/pkjs-harness.js <service-url> <token> <file.adpcm> [timestamp]`.

## Privacy

The watch app collects nothing. Audio goes only where you configure it. The default transcription service does not
store audio or text; see its privacy page.

## License

MIT, see `LICENSE`.

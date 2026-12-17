// Phone side of Wrist01.
//
// The watch records offline and sends ADPCM blocks. This script
//   1. optionally stores the audio as WAV in a Nextcloud file drop,
//   2. hands the audio to the transcription service as a job (/jobs) and polls for the text,
//   3. writes the text into Index (notes plugin of the Pebble app) and/or calls a webhook
//      (same multipart format as Index's own webhook),
//   4. only then tells the watch "done", and the watch deletes its audio.
// The watch is the durable copy: whenever something fails or this script is restarted, the watch
// simply sends the recording again. Each recording has a stable id, so nothing is done twice:
// the service returns the existing job, and 'delivered' (localStorage) remembers which
// destinations already got the text.

var config;
try { config = require('./config'); } catch (e) { config = {}; }

var BLOCK_SIZE = 244;       // 4 byte header + 240 bytes of 4-bit codes
var BLOCK_SAMPLES = 480;
var SAMPLE_RATE = 8000;
var CHUNK_BLOCKS = 500;     // the service takes at most 30 s per job: 500 * 60 ms
var POLL_DELAYS = [1500, 2000, 3000, 4000, 5000, 8000, 10000];
var POLL_MAX_MS = 90 * 1000;       // normally ready in well under 30 s; the watch retries after a failure
var NOTES_PLUGIN = '00000000-0000-0000-0002-000000000003';

var MSG_DATA = 1, MSG_DONE = 2, MSG_FAIL = 3, MSG_READY = 5, MSG_WAIT = 6, MSG_ASK = 7, MSG_NEED = 8, MSG_STATE = 9, MSG_DEST = 10, MSG_CONFIG = 11, MSG_HIST = 12;
var EP_TR = 0, EP_TL = 1, EP_IX = 2, EP_NC = 3, EP_WH = 4;   // the targets in the watch's history
var HS_PEND = 1, HS_OK = 2, HS_FAIL = 3;
var DEFAULT_MAX_SECONDS = 20, MIN_MAX_SECONDS = 5, MAX_MAX_SECONDS = 120;
var NOTE_TIMEOUT_MS = 40000;   // how long the Pebble app may take to create an Index note (a permission prompt blocks it)
var NEED_AUDIO = 'NEED_AUDIO';   // internal: the audio is needed again, the watch has to send it

// ------------------------------------------------------------------ bytes ----
function utf8(str) {
  var out = [];
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < str.length) {
      c = 0x10000 + ((c - 0xd800) << 10) + (str.charCodeAt(++i) - 0xdc00);
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return new Uint8Array(out);
}

function concat(parts) {
  var n = 0, i;
  for (i = 0; i < parts.length; i++) n += parts[i].length;
  var out = new Uint8Array(n), o = 0;
  for (i = 0; i < parts.length; i++) { out.set(parts[i], o); o += parts[i].length; }
  return out;
}

function hex(bytes) {
  var s = '';
  for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return s;
}

function b64(str) {
  var c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', o = '';
  for (var i = 0; i < str.length; i += 3) {
    var a = str.charCodeAt(i), b = str.charCodeAt(i + 1), d = str.charCodeAt(i + 2);
    o += c[a >> 2] + c[((a & 3) << 4) | ((b || 0) >> 4)] +
         (i + 1 < str.length ? c[((b & 15) << 2) | ((d || 0) >> 6)] : '=') +
         (i + 2 < str.length ? c[d & 63] : '=');
  }
  return o;
}

// SHA-256 / HMAC-SHA-256 (the signing scheme of Index webhooks); no WebCrypto assumed.
var K256 = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];

function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }

function sha256(msg) {
  var h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  var l = msg.length;
  var total = ((l + 9 + 63) >> 6) << 6;
  var p = new Uint8Array(total);
  p.set(msg);
  p[l] = 0x80;
  var hi = Math.floor(l / 0x20000000), lo = (l << 3) >>> 0;
  p[total - 8] = hi >>> 24; p[total - 7] = (hi >>> 16) & 255; p[total - 6] = (hi >>> 8) & 255; p[total - 5] = hi & 255;
  p[total - 4] = lo >>> 24; p[total - 3] = (lo >>> 16) & 255; p[total - 2] = (lo >>> 8) & 255; p[total - 1] = lo & 255;
  var w = new Array(64), i;
  for (var off = 0; off < total; off += 64) {
    for (i = 0; i < 16; i++) {
      w[i] = ((p[off + 4 * i] << 24) | (p[off + 4 * i + 1] << 16) | (p[off + 4 * i + 2] << 8) | p[off + 4 * i + 3]) | 0;
    }
    for (i = 16; i < 64; i++) {
      var s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      var s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (i = 0; i < 64; i++) {
      var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      var ch = (e & f) ^ (~e & g);
      var t1 = (hh + S1 + ch + K256[i] + w[i]) | 0;
      var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var t2 = (S0 + maj) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }
  var out = new Uint8Array(32);
  for (i = 0; i < 8; i++) {
    out[4 * i] = h[i] >>> 24; out[4 * i + 1] = (h[i] >>> 16) & 255; out[4 * i + 2] = (h[i] >>> 8) & 255; out[4 * i + 3] = h[i] & 255;
  }
  return out;
}

function hmacSha256(key, msg) {
  if (key.length > 64) key = sha256(key);
  var ipad = new Uint8Array(64), opad = new Uint8Array(64);
  for (var i = 0; i < 64; i++) {
    var k = i < key.length ? key[i] : 0;
    ipad[i] = k ^ 0x36; opad[i] = k ^ 0x5c;
  }
  return sha256(concat([opad, sha256(concat([ipad, msg]))]));
}

// ------------------------------------------------------------- audio / WAV ----
var STEP = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279,
  307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411,
  1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
  6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350,
  22385, 24623, 27086, 29794, 32767];
var INDEX_ADJ = [-1, -1, -1, -1, 2, 4, 6, 8];

function decodeBlock(bytes, out, outOff) {
  var pred = bytes[0] | (bytes[1] << 8);
  if (pred & 0x8000) pred -= 0x10000;
  var idx = Math.min(88, bytes[2]);
  for (var i = 0; i < BLOCK_SAMPLES; i++) {
    var b = bytes[4 + (i >> 1)];
    var code = (i & 1) ? (b >> 4) & 0x0f : b & 0x0f;
    var step = STEP[idx];
    var diff = step >> 3;
    if (code & 4) diff += step;
    if (code & 2) diff += step >> 1;
    if (code & 1) diff += step >> 2;
    pred += (code & 8) ? -diff : diff;
    if (pred > 32767) pred = 32767;
    if (pred < -32768) pred = -32768;
    idx += INDEX_ADJ[code & 7];
    if (idx < 0) idx = 0;
    if (idx > 88) idx = 88;
    out[outOff + i] = pred;
  }
}

function buildWav(blocks) {
  var n = blocks.length * BLOCK_SAMPLES;
  var buf = new ArrayBuffer(44 + n * 2);
  var v = new DataView(buf);
  function str(o, s) { for (var i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); }
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SAMPLE_RATE, true); v.setUint32(28, SAMPLE_RATE * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  var pcm = new Int16Array(n);
  for (var b = 0; b < blocks.length; b++) decodeBlock(blocks[b], pcm, b * BLOCK_SAMPLES);
  new Int16Array(buf, 44).set(pcm);
  return new Uint8Array(buf);
}

function rawAudio(blocks) {
  var raw = new Uint8Array(blocks.length * BLOCK_SIZE);
  for (var i = 0; i < blocks.length; i++) raw.set(blocks[i], i * BLOCK_SIZE);
  return raw;
}

// --------------------------------------------------------------- settings ----
// All of this lives on the phone only (localStorage); the service keeps none of it.
var LANG_CHOICES = [['de', 'Deutsch'], ['en', 'English'], ['it', 'Italiano'], ['fr', 'Français'],
  ['es', 'Español'], ['nl', 'Nederlands'], ['pl', 'Polski'], ['pt', 'Português']];

var DEFAULT_SERVICE = 'https://wrist01-transcriptor.edv-bartl.at';

// "https://host/", "https://host/transcribe" and "https://host" all mean the same service.
function normalizeServiceUrl(u) {
  return String(u || '').trim().replace(/\/+$/, '').replace(/\/(transcribe|jobs)$/, '').replace(/\/+$/, '');
}

function clampSeconds(v) {
  var n = parseInt(v, 10);
  if (!(n >= MIN_MAX_SECONDS)) return DEFAULT_MAX_SECONDS;
  return Math.min(n, MAX_MAX_SECONDS);
}

// The watch records on its own, so it needs these two values itself.
function sendConfig() {
  var st = loadSettings();
  sendToWatch({ TYPE: MSG_CONFIG, REC: st.maxSeconds, SEQ: st.quickStart ? 1 : 0 });
}

function loadSettings() {
  var s = {};
  try { s = JSON.parse(localStorage.getItem('settings') || '{}'); } catch (e) {}
  return {
    useService: s.useService !== false,               // default on; off = audio only, no transcription
    serviceUrl: normalizeServiceUrl(s.serviceUrl || config.SERVICE_URL || DEFAULT_SERVICE),
    token: s.token || '',
    languages: s.languages || [],
    indexNote: s.indexNote !== false,                 // default on
    noteTime: s.noteTime !== false,                   // default on
    timeline: s.timeline !== false,                   // default on: the text also goes into the watch's timeline
    nextcloudUrl: s.nextcloudUrl || '',
    webhookUrl: s.webhookUrl || '',
    webhookHeaderName: s.webhookHeaderName || '',
    webhookHeaderValue: s.webhookHeaderValue || '',
    webhookSecret: s.webhookSecret || '',
    webhookAudio: s.webhookAudio !== false,           // default on
    maxSeconds: clampSeconds(s.maxSeconds),           // longest recording on the watch
    quickStart: s.quickStart !== false                // record right away when started by Quick Launch
  };
}

function esc(t) { return String(t).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

function settingsPage(s) {
  var langs = LANG_CHOICES.map(function (l) {
    return '<label><input type="checkbox" name="lang" value="' + l[0] + '"' +
      (s.languages.indexOf(l[0]) >= 0 ? ' checked' : '') + '> ' + l[1] + '</label>';
  }).join('');
  function field(id, label, value, type, hint) {
    return '<p><b>' + label + '</b><br><input type="' + (type || 'text') + '" id="' + id + '" value="' + esc(value) + '" ' +
      'autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">' +
      (hint ? '<small>' + hint + '</small>' : '') + '</p>';
  }
  return '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Wrist01</title>' +
    '<style>body{font-family:system-ui,sans-serif;margin:1rem}label{display:block;margin:.4rem 0}' +
    'input[type=text],input[type=password],input[type=url],input[type=number]{width:100%;box-sizing:border-box;padding:.5rem;font-size:1rem}' +
    'button{font-size:1.1rem;padding:.6rem 1.2rem;margin-top:1rem}small{color:#555;display:block}h3{margin-top:1.6rem}</style></head><body>' +
    '<h2>Wrist01</h2>' +
    T('<h3>Aufnahme</h3>') +
    field('max', T('Maximale Länge einer Aufnahme (Sekunden)'), s.maxSeconds, 'number', MIN_MAX_SECONDS + T(' bis ') + MAX_MAX_SECONDS + T(', Standard ') + DEFAULT_MAX_SECONDS + T('. Danach hört die Uhr von selbst auf.')) +
    '<label><input type="checkbox" id="quick"' + (s.quickStart ? ' checked' : '') + T('> Beim Schnellstart sofort aufnehmen</label>') +
    T('<small>Schnellstart = die Taste, der du Wrist01 in den Einstellungen der Uhr (Quick Launch) zugewiesen hast. Die Uhr beginnt dann gleich mit der Aufnahme.</small>') +
    T('<h3>Transkription</h3>') +
    '<label><input type="checkbox" id="use"' + (s.useService ? ' checked' : '') + T('> Transkriptionsdienst verwenden</label>') +
    T('<small>Aus = nur das Audio wird gespeichert (Nextcloud) bzw. an den Webhook geschickt, ohne Text.</small>') +
    field('url', T('Dienst'), s.serviceUrl, 'url', T('Standard: ') + DEFAULT_SERVICE + T(' \u2013 oder dein eigener Server mit derselben Schnittstelle.')) +
    field('tok', 'Token', s.token, 'text', T('Beim Standarddienst: im Browser auf <i>') + DEFAULT_SERVICE + T('/setup</i> holen. Bei einem eigenen Server nur, wenn er einen verlangt.')) +
    T('<p><b>Sprachen</b><small>Eine = fest. Mehrere = die wahrscheinlichste davon. Keine = automatisch (bei kurzen Notizen unsicher).</small>') + langs + '</p>' +
    '<h3>Timeline</h3>' +
    '<label><input type="checkbox" id="tl"' + (s.timeline ? ' checked' : '') + T('> Text in die Timeline der Uhr legen</label>') +
    T('<small>Ein Eintrag zur Aufnahmezeit, den du auf der Uhr in der Timeline liest, ohne die Pebble-App zu \u00f6ffnen. Braucht die Berechtigung \u201eTimeline\u201c; wird sie abgelehnt, geht der Text trotzdem an die anderen Ziele.</small>') +
    '<h3>Index</h3>' +
    '<label><input type="checkbox" id="note"' + (s.indexNote ? ' checked' : '') + T('> An Index senden</label>') +
    T('<small>Legt den Text als Notiz in \u201eNotes to self\u201c ab. Aus = nichts geht an Index (dann ist Nextcloud oder der Webhook das Ziel).</small>') +
    '<label><input type="checkbox" id="ntime"' + (s.noteTime ? ' checked' : '') + T('> Aufnahmezeit vor den Notiztext setzen</label>') +
    T('<small>Index zeigt sonst die Zeit, zu der der Text zurückkam, nicht die der Aufnahme. Die Uhr merkt sich die Aufnahmezeit.</small>') +
    '<h3>Nextcloud</h3>' +
    field('nc', T('Nextcloud-Dateiablage für das Audio (optional)'), s.nextcloudUrl, 'url', T('Freigabe-Link einer Dateiablage, z. B. https://cloud.example.org/s/AbCdEf')) +
    '<h3>Webhook (optional)</h3>' +
    field('wh', 'URL', s.webhookUrl, 'url', T('Format wie beim Index-Webhook (multipart: audio, transcription, recordedAt, client).')) +
    field('whn', T('Header-Name'), s.webhookHeaderName, 'text', T('z. B. Authorization')) +
    field('whv', T('Header-Wert'), s.webhookHeaderValue, 'password') +
    field('whs', T('Signatur-Geheimnis'), s.webhookSecret, 'password', T('Leer = nicht signieren. Sonst X-Index-Signature (HMAC-SHA256) wie bei Index.')) +
    '<label><input type="checkbox" id="wha"' + (s.webhookAudio ? ' checked' : '') + T('> Audio mitsenden</label>') +
    T('<label><input type="checkbox" id="show"> Geheime Felder anzeigen</label>') +
    T('<label><input type="checkbox" id="clh"> Verlauf auf der Uhr l\u00f6schen (beim Speichern)</label>') +
    T('<button id="save">Speichern</button>') +
    '<script>function v(i){return document.getElementById(i).value.trim()}' +
    'document.getElementById("show").onchange=function(){var t=this.checked?"text":"password";' +
    '["whv","whs"].forEach(function(i){document.getElementById(i).type=t})};' +
    'document.getElementById("save").onclick=function(){' +
    'var l=[].map.call(document.querySelectorAll("input[name=lang]:checked"),function(e){return e.value});' +
    'var r={useService:document.getElementById("use").checked,serviceUrl:v("url").replace(/\\/+$/,""),token:v("tok"),languages:l,indexNote:document.getElementById("note").checked,noteTime:document.getElementById("ntime").checked,timeline:document.getElementById("tl").checked,' +
    'nextcloudUrl:v("nc"),webhookUrl:v("wh"),webhookHeaderName:v("whn"),webhookHeaderValue:v("whv"),webhookSecret:v("whs"),' +
    'webhookAudio:document.getElementById("wha").checked,maxSeconds:v("max"),quickStart:document.getElementById("quick").checked,clearHistory:document.getElementById("clh").checked};' +
    'location.href="pebblejs://close#"+encodeURIComponent(JSON.stringify(r));};</script></body></html>';
}

Pebble.addEventListener('showConfiguration', function () {
  Pebble.openURL('data:text/html;charset=utf-8,' + encodeURIComponent(settingsPage(loadSettings())));
});

Pebble.addEventListener('webviewclosed', function (e) {
  if (!e || !e.response) return;
  try {
    var r = JSON.parse(decodeURIComponent(e.response));
    var s = {
      useService: r.useService !== false,
      serviceUrl: normalizeServiceUrl(r.serviceUrl), token: String(r.token || '').trim(),
      languages: (r.languages || []).filter(function (c) { return /^[a-z]{2,3}$/.test(c); }).slice(0, 5),
      indexNote: r.indexNote !== false, noteTime: r.noteTime !== false, timeline: r.timeline !== false, nextcloudUrl: String(r.nextcloudUrl || ''),
      webhookUrl: String(r.webhookUrl || ''), webhookHeaderName: String(r.webhookHeaderName || ''),
      webhookHeaderValue: String(r.webhookHeaderValue || ''), webhookSecret: String(r.webhookSecret || ''),
      webhookAudio: r.webhookAudio !== false,
      maxSeconds: clampSeconds(r.maxSeconds), quickStart: r.quickStart !== false
    };
    localStorage.setItem('settings', JSON.stringify(s));
    sendConfig();
    if (r.clearHistory) histSend(0, 0, 7, 0);       // wipe the history kept on the watch
    sendToWatch({ TYPE: MSG_READY });              // new settings: let the watch retry right away
  } catch (err) { console.log('bad settings: ' + err); }
});

// ---------------------------------------------------------------- delivered ----
// Per recording: the text and which destinations already have it. Small, text only.
function loadDelivered() {
  try { return JSON.parse(localStorage.getItem('delivered') || '{}'); } catch (e) { return {}; }
}

function saveDelivered(all) {
  var ids = Object.keys(all).sort(function (a, b) { return all[a].t - all[b].t; });
  while (ids.length > 40) delete all[ids.shift()];
  try { localStorage.setItem('delivered', JSON.stringify(all)); } catch (e) { console.log('delivered not saved: ' + e); }
}

function getDelivered(id) {
  return loadDelivered()[id] || { t: Date.now(), text: null, language: '', done: {} };
}

function putDelivered(id, d) {
  var all = loadDelivered();
  all[id] = d;
  saveDelivered(all);
}

// -------------------------------------------------------------------- http ----
function http(method, url, headers, body, timeout, cb) {
  var x = new XMLHttpRequest();
  x.open(method, url, true);
  for (var k in headers) x.setRequestHeader(k, headers[k]);
  x.timeout = timeout;
  x.onload = function () { cb(null, x.status, x.responseText); };
  x.onerror = function () { cb(T('Netzwerkfehler')); };
  x.ontimeout = function () { cb('Timeout'); };
  if (body === undefined) x.send(); else x.send(body);
}

// ------------------------------------------------------------ language ----
// The text is written in German; this table has the English. The language is the watch's (Pebble.getActiveWatchInfo),
// else the phone's: German if it is German, English otherwise.
var EN = {
  '<h3>Aufnahme</h3>': '<h3>Recording</h3>',
  'Maximale Länge einer Aufnahme (Sekunden)': 'Longest recording (seconds)',
  ' bis ': ' to ',
  ', Standard ': ', default ',
  '. Danach hört die Uhr von selbst auf.': '. The watch then stops by itself.',
  '> Beim Schnellstart sofort aufnehmen</label>': '> Record at once on Quick Launch</label>',
  '<small>Schnellstart = die Taste, der du Wrist01 in den Einstellungen der Uhr (Quick Launch) zugewiesen hast. Die Uhr beginnt dann gleich mit der Aufnahme.</small>': '<small>Quick Launch = the button you assigned Wrist01 to in the watch settings. The watch then starts recording right away.</small>',
  '<h3>Transkription</h3>': '<h3>Transcription</h3>',
  '> Transkriptionsdienst verwenden</label>': '> Use the transcription service</label>',
  '<small>Aus = nur das Audio wird gespeichert (Nextcloud) bzw. an den Webhook geschickt, ohne Text.</small>': '<small>Off = the audio is only saved (Nextcloud) or sent to the webhook, without text.</small>',
  'Dienst': 'Service',
  'Standard: ': 'Default: ',
  ' \u2013 oder dein eigener Server mit derselben Schnittstelle.': ' \u2013 or your own server with the same interface.',
  'Beim Standarddienst: im Browser auf <i>': 'With the default service: get one in the browser at <i>',
  '/setup</i> holen. Bei einem eigenen Server nur, wenn er einen verlangt.': '/setup</i>. With your own server only if it asks for one.',
  '<p><b>Sprachen</b><small>Eine = fest. Mehrere = die wahrscheinlichste davon. Keine = automatisch (bei kurzen Notizen unsicher).</small>': '<p><b>Languages</b><small>One = fixed. Several = the most likely of them. None = automatic (unreliable for short notes).</small>',
  '> Text in die Timeline der Uhr legen</label>': '> Put the text into the watch timeline</label>',
  '<small>Ein Eintrag zur Aufnahmezeit, den du auf der Uhr in der Timeline liest, ohne die Pebble-App zu \u00f6ffnen. Braucht die Berechtigung \u201eTimeline\u201c; wird sie abgelehnt, geht der Text trotzdem an die anderen Ziele.</small>': '<small>An entry at the time of the recording that you read in the timeline on the watch, without opening the Pebble app. Needs the "Timeline" permission; if it is denied, the text still goes to the other targets.</small>',
  '> An Index senden</label>': '> Send to Index</label>',
  '<small>Legt den Text als Notiz in \u201eNotes to self\u201c ab. Aus = nichts geht an Index (dann ist Nextcloud oder der Webhook das Ziel).</small>': '<small>Writes the text as a note in "Notes to self". Off = nothing goes to Index (then Nextcloud or the webhook is the target).</small>',
  '> Aufnahmezeit vor den Notiztext setzen</label>': '> Put the recording time before the note text</label>',
  '<small>Index zeigt sonst die Zeit, zu der der Text zurückkam, nicht die der Aufnahme. Die Uhr merkt sich die Aufnahmezeit.</small>': '<small>Otherwise Index shows the time the text came back, not the recording time. The watch remembers the recording time.</small>',
  'Nextcloud-Dateiablage für das Audio (optional)': 'Nextcloud file drop for the audio (optional)',
  'Freigabe-Link einer Dateiablage, z. B. https://cloud.example.org/s/AbCdEf': 'Share link of a file drop, e.g. https://cloud.example.org/s/AbCdEf',
  'Format wie beim Index-Webhook (multipart: audio, transcription, recordedAt, client).': 'Same format as the Index webhook (multipart: audio, transcription, recordedAt, client).',
  'Header-Name': 'Header name',
  'Header-Wert': 'Header value',
  'Signatur-Geheimnis': 'Signing secret',
  'z. B. Authorization': 'e.g. Authorization',
  'Leer = nicht signieren. Sonst X-Index-Signature (HMAC-SHA256) wie bei Index.': 'Empty = do not sign. Otherwise X-Index-Signature (HMAC-SHA256) as with Index.',
  '> Audio mitsenden</label>': '> Include the audio</label>',
  '<label><input type="checkbox" id="show"> Geheime Felder anzeigen</label>': '<label><input type="checkbox" id="show"> Show secret fields</label>',
  '<label><input type="checkbox" id="clh"> Verlauf auf der Uhr l\u00f6schen (beim Speichern)</label>': '<label><input type="checkbox" id="clh"> Clear the history on the watch (when saving)</label>',
  '<button id="save">Speichern</button>': '<button id="save">Save</button>',
  'Danach vom Telefon an:\n': 'Then from the phone to:\n',
  'nichts eingestellt': 'nothing set',
  'Transkription': 'Transcription',
  'Token ungültig': 'Token invalid',
  'Limit erreicht': 'Limit reached',
  'Antwort ungültig': 'Invalid reply',
  'Text noch nicht fertig': 'Text not ready yet',
  'Auftrag verloren': 'Job lost',
  'Transkription fehlgeschlagen': 'Transcription failed',
  'Nextcloud-Link ungültig': 'Nextcloud link invalid',
  'Timeline: gibt es in dieser Pebble-App nicht': 'Timeline: not in this Pebble app',
  'Timeline antwortet nicht (Berechtigung?)': 'Timeline not answering (permission?)',
  'Timeline: abgelehnt': 'Timeline: denied',
  'keine Berechtigung (Pebble-App, Wrist01)': 'no permission (Pebble app, Wrist01)',
  'keine Antwort (Berechtigung offen?)': 'no answer (permission prompt open?)',
  'Notizen-Plugin nicht verf\u00fcgbar': 'Notes plugin not available',
  'zu viele Anfragen': 'too many requests',
  'Anfrage ung\u00fcltig': 'Invalid request',
  'Index: gibt es in dieser Pebble-App nicht': 'Index: not in this Pebble app',
  'Telefon legt Text\nin die Timeline…\n': 'Phone puts the text\ninto the timeline…\n',
  'Telefon schreibt\nNotiz in Index…\n': 'Phone writes a\nnote in Index…\n',
  'Index antwortet nicht (Berechtigung?)': 'Index not answering (permission?)',
  'Telefon sendet\nan Webhook…': 'Phone sends to\nthe webhook…',
  'Kein Ziel eingestellt (Timeline, Index, Nextcloud oder Webhook)': 'No target set (timeline, Index, Nextcloud or webhook)',
  'Telefon sendet an\nTranskription…': 'Phone sends to\ntranscription…',
  'Telefon fragt\nTranskription nach Text…': 'Phone asks the\ntranscription for the text…',
  'Telefon wartet auf\nText der Transkription…': 'Phone waits for\nthe transcription text…',
  'Telefon lädt Audio\nin Nextcloud hoch…': 'Phone uploads audio\nto Nextcloud…',
  'Block fehlt': 'Block missing',
  'Datenfehler': 'Data error',
  'Sequenzfehler': 'Sequence error',
  'Netzwerkfehler': 'Network error',
  'abgelehnt': 'denied',
  'Fehler': 'Error',
  '': ''
};
var langCache = null;
function isGerman() {
  if (langCache === null) {
    var l = '';
    try { var w = Pebble.getActiveWatchInfo && Pebble.getActiveWatchInfo(); l = (w && w.language) || ''; } catch (e) {}
    if (!l && typeof navigator !== 'undefined' && navigator.language) l = navigator.language;
    if (!l) return false;                    // not known yet: English for now, ask again next time
    langCache = /^de/i.test(l);
  }
  return langCache;
}
function T(de) { return isGerman() ? de : (EN.hasOwnProperty(de) ? EN[de] : de); }

// ------------------------------------------------------------------ history ----
// The watch keeps a short history (text and how each target answered). It is told in small messages; whatever the
// phone says about a recording is kept there, so nothing is stored on the phone.
// What went wrong, as the small number the watch keeps: an HTTP status, or 1000 and up.
function errDetail(err) {
  var s = String(err || '');
  var h = /(?:HTTP |[A-Za-z] )([1-5]\d\d)\b/.exec(s);
  if (h) return +h[1];
  if (/Token ung|Token invalid/i.test(s)) return 401;
  if (/Limit/i.test(s)) return 429;
  if (/Netzwerk|Network/i.test(s)) return 1001;
  if (/Timeout|Zeit|timed out/i.test(s)) return 1002;
  if (/Berechtigung|abgelehnt|permission|denied/i.test(s)) return 1003;
  if (/nicht verf|gibt es in dieser|not available|not in this/i.test(s)) return 1004;
  if (/antwortet nicht|keine Antwort|not answering|no answer/i.test(s)) return 1005;
  return 1099;
}

// At most max bytes of UTF-8, never cutting a character in two.
function cutUtf8(s, max) {
  var n = 0, i = 0;
  s = String(s || '');
  while (i < s.length) {
    var c = s.charCodeAt(i), pair = c >= 0xD800 && c < 0xDC00 && i + 1 < s.length;
    var b = pair ? 4 : c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
    if (n + b > max) break;
    n += b;
    i += pair ? 2 : 1;
  }
  return s.slice(0, i);
}

// op 0-4: result of a target (state | detail << 2), 5: the text, 6: the targets in use (bit mask), 7: clear the history.
function histSend(rec, ts, op, total, info) {
  var m = { TYPE: MSG_HIST, REC: rec, SEQ: op, TOTAL: total || 0, TS: ts || 0 };
  if (info !== undefined) m.INFO = info;
  sendToWatch(m);
}
function histTarget(rec, ts, ep, state, detail) { histSend(rec, ts, ep, state | ((detail || 0) << 2)); }
function histText(rec, ts, text) { histSend(rec, ts, 5, 0, cutUtf8(text, 480)); }

// Which targets this recording goes to; what is done already (an earlier attempt) is reported as done.
function histPlan(rec, ts, st, useService, d) {
  var mask = 0;
  if (useService) mask |= 1 << EP_TR;
  if (useService && st.timeline) mask |= 1 << EP_TL;
  if (useService && st.indexNote) mask |= 1 << EP_IX;
  if (st.nextcloudUrl) mask |= 1 << EP_NC;
  if (st.webhookUrl && (useService || st.webhookAudio)) mask |= 1 << EP_WH;
  histSend(rec, ts, 6, mask);
  if (useService && d.text !== null) { histTarget(rec, ts, EP_TR, HS_OK); histText(rec, ts, d.text); }
  if (d.done.pin) histTarget(rec, ts, EP_TL, HS_OK);
  if (d.done.note) histTarget(rec, ts, EP_IX, HS_OK);
  if (d.done.audio) histTarget(rec, ts, EP_NC, HS_OK);
  if (d.done.hook) histTarget(rec, ts, EP_WH, HS_OK);
}

// A message can be refused while the watch is busy: try again a few times.
function sendToWatch(msg, attempt) {
  attempt = attempt || 1;
  Pebble.sendAppMessage(msg, function () {}, function (e) {
    console.log('send to watch failed (' + attempt + '): ' + JSON.stringify(e));
    if (attempt < 4) setTimeout(function () { sendToWatch(msg, attempt + 1); }, 400 * attempt);
  });
}

// Tells the watch where the recording is going right now (it shows this while it waits).
function phase(rec, text) { sendToWatch({ TYPE: MSG_STATE, REC: rec, INFO: text }); }

// Where this recording is going, so that the watch can show it while it still sends the audio.
function phase0(rec) {
  var st = loadSettings(), useService = st.useService && !!st.serviceUrl, to = [];
  if (useService) to.push(T('Transkription'));
  if (st.nextcloudUrl) to.push('Nextcloud');
  if (useService && st.timeline) to.push('Timeline');
  if (useService && st.indexNote) to.push('Index');
  if (st.webhookUrl) to.push('Webhook');
  sendToWatch({ TYPE: MSG_DEST, REC: rec, INFO: (T('Danach vom Telefon an:\n') + (to.join(' + ') || T('nichts eingestellt'))).slice(0, 90) });
}

function fail(rec, why) {
  console.log('failed: ' + why);
  sendToWatch({ TYPE: MSG_FAIL, REC: rec, INFO: String(why).slice(0, 200) });
}

// ----------------------------------------------------------------- service ----
function api(st, method, path, headers, body, cb) {
  var h = {};
  if (st.token) h['Authorization'] = 'Bearer ' + st.token;    // an own server may not ask for one
  for (var k in headers) h[k] = headers[k];
  http(method, st.serviceUrl + path, h, body, 60000, cb);
}

function statusError(status) {
  if (status === 401) return T('Token ungültig');
  if (status === 429) return T('Limit erreicht');
  return 'Server ' + status;
}

function submitJob(st, rid, blocks, cb) {
  var h = { 'X-Format': 'ima-adpcm-244-v1', 'X-Sample-Rate': String(SAMPLE_RATE), 'X-Recording-Id': rid,
            'Content-Type': 'application/octet-stream' };
  if (st.languages.length) h['X-Languages'] = st.languages.join(',');
  api(st, 'POST', '/jobs', h, rawAudio(blocks).buffer, function (err, status, text) {
    if (err) return cb(err);
    if (status !== 202) return cb(statusError(status));
    try { cb(null, JSON.parse(text).id); } catch (e) { cb(T('Antwort ungültig')); }
  });
}

// Waits for the text of one chunk. 404 means the service forgot the job (restart): submit again, which needs
// the audio. A resumed chunk (known job id, no audio) that is gone asks the watch for the audio instead.
function textOfChunk(st, rid, blocks, known, onJob, onAccepted, cb) {
  var started = Date.now(), tries = 0, jobId = known || null, resubmits = 0;
  function submit() {
    if (!blocks) return cb(NEED_AUDIO);
    submitJob(st, rid, blocks, function (err, id) {
      if (err) return cb(err);
      jobId = id;
      onJob(id);
      onAccepted();
      setTimeout(poll, POLL_DELAYS[0]);
    });
  }
  function poll() {
    if (Date.now() - started > POLL_MAX_MS) return cb(T('Text noch nicht fertig'));
    api(st, 'GET', '/jobs/' + jobId, {}, undefined, function (err, status, text) {
      if (err) return cb(err);
      if (status === 404) { if (++resubmits > 3) return cb(T('Auftrag verloren')); return submit(); }
      if (status !== 200) return cb(statusError(status));
      var r;
      try { r = JSON.parse(text); } catch (e) { return cb(T('Antwort ungültig')); }
      if (r.state === 'done') {
        api(st, 'DELETE', '/jobs/' + jobId, {}, undefined, function () {});   // best effort
        return cb(null, r.text || '', r.language || '');
      }
      if (r.state === 'failed') return cb(T('Transkription fehlgeschlagen'));
      setTimeout(poll, POLL_DELAYS[Math.min(++tries, POLL_DELAYS.length - 1)]);
    });
  }
  if (jobId) { onAccepted(); poll(); } else submit();
}

// d keeps the job ids and the texts of the finished chunks, so a restart of the phone app does not start over.
// blocks may be null (resume): then only jobs that already exist can be followed.
function transcribe(st, id, blocks, d, onAccepted, cb) {
  if (blocks && !d.parts) { d.parts = Math.ceil(blocks.length / CHUNK_BLOCKS); d.jobs = []; d.chunkTexts = []; }
  (function next(i) {
    if (i >= d.parts) return cb(null, d.chunkTexts.join(' ').replace(/\s+/g, ' ').trim(), d.language || '');
    if (typeof d.chunkTexts[i] === 'string') return next(i + 1);
    var part = blocks ? blocks.slice(i * CHUNK_BLOCKS, (i + 1) * CHUNK_BLOCKS) : null;
    textOfChunk(st, id + '-' + i, part, d.jobs[i] || null,
      function (jid) { d.jobs[i] = jid; putDelivered(id, d); },
      onAccepted,
      function (err, text, lang) {
        if (err) return cb(err);
        d.chunkTexts[i] = text;
        d.language = d.language || lang;
        putDelivered(id, d);
        next(i + 1);
      });
  })(0);
}

// ------------------------------------------------------------ destinations ----
function isoName(ts) { return new Date(ts * 1000).toISOString().replace(/:/g, '-').replace(/\..*/, ''); }

// Nextcloud "File drop" share: WebDAV PUT as the share token. A file drop never overwrites, so
// a repeated upload would become "name (2).wav" - 'delivered' prevents the repeat.
function uploadAudio(st, id, ts, blocks, cb) {
  var m = /^(https?:\/\/[^\/]+)\/s\/([A-Za-z0-9]+)/.exec(st.nextcloudUrl);
  if (!m) return cb(T('Nextcloud-Link ungültig'));
  var url = m[1] + '/public.php/dav/files/' + m[2] + '/rec-' + isoName(ts) + '-' + id + '.wav';
  http('PUT', url, { 'Authorization': 'Basic ' + b64(m[2] + ':'), 'X-Requested-With': 'XMLHttpRequest',
                     'Content-Type': 'audio/wav' }, buildWav(blocks).buffer, 60000, function (err, status) {
    if (err) return cb('Nextcloud: ' + err);
    if (status >= 200 && status < 300) return cb(null, status);
    cb('Nextcloud ' + status);
  });
}

// "2026-12-15 18:17": when the WATCH recorded it (ts = the watch's clock, epoch seconds), in the phone's time zone.
// Local pins (https://developer.repebble.com/guides/pebble-timeline/timeline-local-pins/): Pebble.insertTimelinePin(pin)
// puts the pin into the watch's timeline, no token or appstore listing needed, so a sideloaded app can use it. The pin id
// is stable per recording and inserting an existing id updates the pin, so a retry never creates a second one. It gives no
// answer back (a refused "Timeline" permission cannot be seen). Only Pebble apps before 2.0 lack it: for those the old
// timeline web API is still emulated, a PUT to timeline-api.rebble.io never leaves the phone; its token comes from
// Pebble.getTimelineToken(), which also asks for the permission and fails for sideloaded apps.
var TIMELINE_API = 'https://timeline-api.rebble.io/v1/user/pins/';
function timelinePin(id, ts, text) {
  var body = String(text || '').replace(/\s+/g, ' ').trim();
  var title = body.length > 40 ? body.slice(0, 39) + '\u2026' : body;
  return {
    id: 'wrist01-' + id,
    time: new Date((ts > 1000000000 ? ts * 1000 : Date.now())).toISOString(),
    layout: { type: 'genericPin', title: title, subtitle: 'Wrist01', body: body.slice(0, 500), tinyIcon: 'system://images/AUDIO_CASSETTE' }
  };
}
function putPin(id, ts, text, cb) {
  if (typeof Pebble.insertTimelinePin === 'function') {
    try { Pebble.insertTimelinePin(timelinePin(id, ts, text)); cb(null); }
    catch (err) { cb('Timeline: ' + String((err && err.message) || err).slice(0, 60)); }
    return;
  }
  if (typeof Pebble.getTimelineToken !== 'function') { cb(T('Timeline: gibt es in dieser Pebble-App nicht')); return; }
  var answered = false;
  function once(err) { if (!answered) { answered = true; clearTimeout(timer); cb(err); } }
  var timer = setTimeout(function () { once(T('Timeline antwortet nicht (Berechtigung?)')); }, NOTE_TIMEOUT_MS);
  try {
    Pebble.getTimelineToken(function (token) {
      var pin = timelinePin(id, ts, text);
      http('PUT', TIMELINE_API + encodeURIComponent(pin.id), { 'Content-Type': 'application/json', 'X-User-Token': token },
           JSON.stringify(pin), 15000, function (err, status) {
        console.log('timeline pin ' + pin.id + ': ' + (err || status));
        if (err) return once('Timeline: ' + err);
        once(status >= 200 && status < 300 ? null : 'Timeline: HTTP ' + status);
      });
    }, function (e) {
      console.log('timeline token failed: ' + JSON.stringify(e));
      once(T('Timeline: abgelehnt'));
    });
  } catch (err) { once('Timeline: ' + String((err && err.message) || err).slice(0, 60)); }
}

function noteStamp(ts) {
  var d = new Date(ts * 1000);
  function two(n) { return (n < 10 ? '0' : '') + n; }
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
}

// Pebble.invokeAction returns a Promise that resolves to {ok, code, message} (it takes no callbacks). The callbacks are
// passed as well for Pebble apps that expect them; whichever answers first counts.
// Error codes of Pebble.invokeAction (https://developer.repebble.com/guides/plugins/preview/), in words the watch can show.
var ACTION_ERRORS = {
  PERMISSION_DENIED: 'keine Berechtigung (Pebble-App, Wrist01)',
  TIMEOUT: 'keine Antwort (Berechtigung offen?)',
  PLUGIN_UNAVAILABLE: 'Notizen-Plugin nicht verf\u00fcgbar',
  RATE_LIMITED: 'zu viele Anfragen',
  INVALID_ARGS: 'Anfrage ung\u00fcltig',
  INVALID_REQUEST: 'Anfrage ung\u00fcltig'
};
function actionError(r) { return T(ACTION_ERRORS[r && r.code] || '') || (r && (r.message || r.code)) || T('abgelehnt'); }

function writeNote(text, cb) {
  if (typeof Pebble.invokeAction !== 'function') { cb(T('Index: gibt es in dieser Pebble-App nicht')); return; }
  var answered = false;
  function once(err) { if (!answered) { answered = true; cb(err); } }
  function verdict(r) {
    console.log('create_note: ' + JSON.stringify(r));
    if (r && r.ok === false) return once('Index: ' + String(actionError(r)).slice(0, 90));
    once(null);
  }
  function problem(e) {
    console.log('create_note failed: ' + JSON.stringify(e));
    once('Index: ' + String((e && (e.message || e.code)) || e || T('Fehler')).slice(0, 90));
  }
  try {
    // timeoutMs: how long the Pebble app waits for the plugin (default 15 s; a permission prompt can take longer)
    var p = Pebble.invokeAction({ plugin: NOTES_PLUGIN, action: 'create_note', args: { text: text }, timeoutMs: 30000 }, verdict, problem);
    if (p && typeof p.then === 'function') p.then(verdict, problem);
  } catch (err) { problem(err); }
}

// Same wire format as Index's own webhook (see INDEX_WEBHOOK_API.md in coredevices/mobileapp), version 1.
function multipart(boundary, fields, audio, audioName) {
  var parts = [], CRLF = '\r\n';
  if (audio) {
    parts.push(utf8('--' + boundary + CRLF + 'Content-Disposition: form-data; name="audio"; filename="' + audioName + '"' + CRLF +
                    'Content-Type: audio/wav' + CRLF + CRLF), audio, utf8(CRLF));
  }
  for (var k in fields) {
    parts.push(utf8('--' + boundary + CRLF + 'Content-Disposition: form-data; name="' + k + '"' + CRLF + CRLF + fields[k] + CRLF));
  }
  parts.push(utf8('--' + boundary + '--' + CRLF));
  return concat(parts);
}

function randomHex(n) {
  var s = '';
  for (var i = 0; i < n; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

function sendWebhook(st, id, ts, text, language, blocks, cb) {
  var wav = st.webhookAudio && blocks ? buildWav(blocks) : null;
  var boundary = 'wrist01-' + randomHex(24);
  var fields = { recordedAt: String(ts * 1000), client: 'wrist01' };
  if (text) fields.transcription = text;               // "Recording only" when there is no transcription service
  if (language) fields.language = language;
  var body = multipart(boundary, fields, wav, id + '.wav');
  var h = { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'X-Index-Webhook-Version': '1',
            'X-Index-Trigger': 'watch', 'X-Index-Delivery': id };
  if (wav) h['X-Audio-Size'] = String(wav.length);
  if (st.webhookHeaderName) h[st.webhookHeaderName] = st.webhookHeaderValue;
  if (st.webhookSecret) {
    var stamp = String(Math.floor(Date.now() / 1000));
    var signed = concat([utf8('v1\n' + stamp + '\n' + id + '\nwatch\n0\n'), body]);
    h['X-Index-Signature'] = hex(hmacSha256(utf8(st.webhookSecret.trim()), signed));
    h['X-Index-Timestamp'] = stamp;
  }
  http('POST', st.webhookUrl, h, body.buffer, 60000, function (err, status) {
    if (err) return cb('Webhook: ' + err);
    if (status >= 200 && status < 300) return cb(null, status);
    cb('Webhook ' + status);
  });
}

// ---------------------------------------------------------------- pipeline ----
var processing = {};          // recording id -> true while we work on it

// What the watch shows when the recording is delivered: the text, short enough for the screen.
function shortText(t) {
  t = String(t || '').replace(/\s+/g, ' ').trim();
  return t.length > 120 ? t.slice(0, 119) + '\u2026' : t;
}

function deliver(st, id, ts, d, blocks, rec, textless) {
  var steps = [], warn = '';
  // The timeline pin is a bonus: if it fails (permission refused, old Pebble app) the other targets still get the text,
  // and the watch is told in the end instead of holding the recording back forever.
  if (d.text && st.timeline && !d.done.pin) steps.push(['pin', function (cb) {
    phase(rec, T('Telefon legt Text\nin die Timeline…\n') + shortText(d.text));
    putPin(id, ts, d.text, function (err) {
      if (err) { warn = err; console.log('timeline skipped: ' + err); }
      histTarget(rec, ts, EP_TL, err ? HS_FAIL : HS_OK, err ? errDetail(err) : 0);
      cb(null);
    });
  }]);
  if (d.text && st.indexNote && !d.done.note) steps.push(['note', function (cb) {
    phase(rec, T('Telefon schreibt\nNotiz in Index…\n') + shortText(d.text));
    // Index stamps a note with the moment it is created, i.e. when the text came back. The watch knows when it was recorded.
    var text = st.noteTime !== false && ts > 1000000000 ? noteStamp(ts) + ' \u00b7 ' + d.text : d.text;
    // The Pebble app can sit on a permission prompt for a long time: do not wait forever. If the note is created
    // after all (the prompt was answered later), remember it so that the retry does not create it a second time.
    var answered = false;
    var timer = setTimeout(function () {
      if (answered) return;
      answered = true;
      cb(T('Index antwortet nicht (Berechtigung?)'));
    }, NOTE_TIMEOUT_MS);
    writeNote(text, function (err) {
      clearTimeout(timer);
      if (answered) { if (!err) { d.done.note = 1; putDelivered(id, d); histTarget(rec, ts, EP_IX, HS_OK); } return; }
      answered = true;
      cb(err);
    });
  }]);
  if (st.webhookUrl && !d.done.hook && (d.text || (textless && st.webhookAudio))) {
    steps.push(['hook', function (cb) { phase(rec, T('Telefon sendet\nan Webhook…') + (d.text ? '\n' + shortText(d.text) : '')); sendWebhook(st, id, ts, d.text, d.language, blocks, cb); }]);
  }
  // Targets that have nothing to do (no text, e.g. only silence) are not waiting.
  var has = {};
  steps.forEach(function (stp) { has[stp[0]] = 1; });
  if (!d.text) {
    if (st.timeline && !has.pin && !d.done.pin) histTarget(rec, ts, EP_TL, 0, 0);
    if (st.indexNote && !has.note && !d.done.note) histTarget(rec, ts, EP_IX, 0, 0);
    if (st.webhookUrl && !has.hook && !d.done.hook) histTarget(rec, ts, EP_WH, 0, 0);
  }
  (function next(i) {
    if (i >= steps.length) {
      delete processing[id];
      sendToWatch({ TYPE: MSG_DONE, REC: rec, INFO: shortText(d.text) + (warn ? '\n(' + warn + ')' : '') });
      console.log('recording ' + id + ' delivered');
      return;
    }
    steps[i][1](function (err, status) {
      var ep = steps[i][0] === 'note' ? EP_IX : steps[i][0] === 'hook' ? EP_WH : -1;
      if (ep >= 0) histTarget(rec, ts, ep, err ? HS_FAIL : HS_OK, err ? errDetail(err) : (status || 0));
      if (err) { delete processing[id]; return fail(rec, err + (d.text ? '\n' + shortText(d.text) : '')); }   // the text stays visible
      d.done[steps[i][0]] = 1;
      putDelivered(id, d);
      next(i + 1);
    });
  })(0);
}

function processRecording(rec, ts, blocks) {
  var id = ts + '-' + rec;                 // stable across retries
  if (processing[id]) { sendToWatch({ TYPE: MSG_WAIT, REC: rec }); return; }
  var st = loadSettings();
  var useService = st.useService && !!st.serviceUrl;
  // The watch deletes a recording once it is delivered, so something has to receive it: the text (Index, webhook)
  // or the audio itself (Nextcloud, webhook with audio). Otherwise it would be thrown away.
  var textTarget = useService && (st.timeline || st.indexNote || !!st.webhookUrl);          // where a text can go
  var audioTarget = !!st.nextcloudUrl || (!!st.webhookUrl && st.webhookAudio);   // where the audio can go
  if (!textTarget && !audioTarget) { fail(rec, T('Kein Ziel eingestellt (Timeline, Index, Nextcloud oder Webhook)')); return; }
  processing[id] = true;
  if (useService) sendToWatch({ TYPE: MSG_WAIT, REC: rec });   // the phone has the whole recording: the watch just waits for the text
  var d = getDelivered(id);
  histPlan(rec, ts, st, useService, d);

  function afterAudio() {
    if (!useService) { d.text = ''; return deliver(st, id, ts, d, blocks, rec, true); }
    if (d.text !== null) return deliver(st, id, ts, d, blocks, rec);
    phase(rec, blocks ? T('Telefon sendet an\nTranskription…') : T('Telefon fragt\nTranskription nach Text…'));
    transcribe(st, id, blocks, d, function () { phase(rec, T('Telefon wartet auf\nText der Transkription…')); }, function (err, text, language) {
      if (err === NEED_AUDIO) { delete processing[id]; sendToWatch({ TYPE: MSG_NEED, REC: rec }); return; }
      if (err) { delete processing[id]; histTarget(rec, ts, EP_TR, HS_FAIL, errDetail(err)); return fail(rec, err); }
      d.text = text; d.language = language;
      putDelivered(id, d);
      histTarget(rec, ts, EP_TR, HS_OK);
      histText(rec, ts, text);
      deliver(st, id, ts, d, blocks, rec);
    });
  }

  if (st.nextcloudUrl && !d.done.audio) {
    phase(rec, T('Telefon lädt Audio\nin Nextcloud hoch…'));
    uploadAudio(st, id, ts, blocks, function (err, status) {
      if (err) { delete processing[id]; histTarget(rec, ts, EP_NC, HS_FAIL, errDetail(err)); return fail(rec, err); }
      histTarget(rec, ts, EP_NC, HS_OK, status || 0);
      d.done.audio = 1;
      putDelivered(id, d);
      afterAudio();
    });
  } else {
    afterAudio();
  }
}

// ------------------------------------------------------------ watch events ----
var cur = null;               // recording being assembled from the watch's messages

Pebble.addEventListener('ready', function () {
  console.log('PKJS ready');
  sendConfig();
  sendToWatch({ TYPE: MSG_READY });
});

// The watch remembers that the phone accepted a recording and asks for its state instead of sending the audio again.
function askRecording(rec, ts) {
  var id = ts + '-' + rec;
  if (processing[id]) { sendToWatch({ TYPE: MSG_WAIT, REC: rec }); return; }
  var st = loadSettings(), d = getDelivered(id);
  var useService = st.useService && !!st.serviceUrl;
  var known = useService && (d.text !== null || (d.jobs && d.jobs.length > 0));
  var needsAudio = (st.nextcloudUrl && !d.done.audio) || (st.webhookUrl && st.webhookAudio && !d.done.hook);
  if (!known || needsAudio) { sendToWatch({ TYPE: MSG_NEED, REC: rec }); return; }   // we cannot continue without it
  processRecording(rec, ts, null);
}

Pebble.addEventListener('appmessage', function (e) {
  var p = e.payload;
  if (p.TYPE === MSG_ASK) { askRecording(p.REC, p.TS); return; }
  if (p.TYPE !== MSG_DATA) return;
  var rec = p.REC, seq = p.SEQ, total = p.TOTAL, ts = p.TS;
  var data = p.DATA;                  // array of byte values
  if (!data || data.length % BLOCK_SIZE !== 0) { fail(rec, T('Datenfehler')); return; }

  if (seq === 0 || !cur || cur.rec !== rec) {
    if (seq !== 0) { fail(rec, T('Sequenzfehler')); cur = null; return; }
    cur = { rec: rec, ts: ts, total: total, blocks: [] };
    phase0(rec);
  }
  if (seq !== cur.blocks.length) {
    if (seq < cur.blocks.length) return;          // duplicate delivery, ignore
    fail(rec, T('Block fehlt')); cur = null; return;
  }
  for (var o = 0; o < data.length; o += BLOCK_SIZE) cur.blocks.push(data.slice(o, o + BLOCK_SIZE));

  if (cur.blocks.length >= cur.total) {
    var done = cur;
    cur = null;
    processRecording(done.rec, done.ts, done.blocks);
  }
});

// Lets the Node test harness (test/) reach the helpers; harmless inside the Pebble app.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
  resetLang: function () { langCache = null; }, T: T, settingsPage: settingsPage, loadSettings: loadSettings,
  errDetail: errDetail, cutUtf8: cutUtf8,
  noteStamp: noteStamp, sha256: sha256, hmacSha256: hmacSha256, hex: hex, utf8: utf8, buildWav: buildWav };
}

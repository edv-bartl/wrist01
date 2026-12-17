// Runs src/pkjs/index.js in Node against the real service, with mock Nextcloud + webhook servers and a
// mocked Pebble runtime. Usage:
//   node test/pkjs-harness.js <service-url> <token> <file.adpcm> [recording ts]
// It checks the message sequence to the watch, the Index note, the Nextcloud upload, the signed
// webhook (signature verified with Node's crypto) and that a repeated send does nothing twice.
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const [serviceUrl, token, adpcmFile] = process.argv.slice(2);
const ts = Number(process.argv[5] || Math.floor(Date.now() / 1000));
const SECRET = 'test-signing-secret';

let fails = 0;
const check = (ok, what) => { console.log((ok ? 'ok     ' : 'FEHLER ') + what); if (!ok) fails++; };

// --- mock Pebble runtime
const handlers = {}, toWatch = [], notes = [], pins = [];
const store = {};
globalThis.localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
globalThis.Pebble = {
  addEventListener: (n, f) => { handlers[n] = f; },
  sendAppMessage: (m, ok) => { toWatch.push(m); if (ok) ok(); },
  invokeAction: (a) => new Promise(resolve => {      // like the Pebble app: a Promise with {ok, code, message}, no callbacks
    if (global.__failNote) { const r = global.__failNote; global.__failNote = null; resolve(r); return; }
    if (global.__hangNote) { global.__hangNote = false; global.__lateNote = () => { notes.push(a); resolve({ ok: true }); }; return; }
    notes.push(a); resolve({ ok: true });
  }),
  insertTimelinePin: p => { if (global.__pinThrows) throw new Error('kaputt'); pins.push({ method: 'LOCAL', url: 'local:' + p.id, h: {}, body: JSON.stringify(p) }); },
  getActiveWatchInfo: () => ({ platform: 'emery', language: global.__lang || 'de_DE' }),
  getTimelineToken: (ok, fail) => { if (global.__noTimeline) fail('denied'); else ok('emulated-dummy-token'); },   // like the Pebble app: asks for the permission
  openURL: () => {}
};
globalThis.XMLHttpRequest = class {
  open(m, u) { this.m = m; this.u = u; this.h = {}; }
  setRequestHeader(k, v) { this.h[k] = v; }
  send(body) {
    if (/timeline-api\.rebble\.io/.test(this.u)) {       // the Pebble app intercepts this and never lets it leave the phone
      pins.push({ method: this.m, url: this.u, h: this.h, body: String(body) });
      this.status = 200; this.responseText = ''; setTimeout(() => this.onload && this.onload(), 5); return;
    }
    const b = body === undefined ? undefined : Buffer.from(body instanceof ArrayBuffer ? new Uint8Array(body) : body);
    fetch(this.u, { method: this.m, headers: this.h, body: b }).then(async r => {
      this.status = r.status; this.responseText = await r.text(); this.onload && this.onload();
    }).catch(() => this.onerror && this.onerror());
  }
};

// --- mock destinations
const puts = [], hooks = [];
const dest = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    if (req.method === 'PUT') puts.push({ url: req.url, h: req.headers, body });
    else hooks.push({ url: req.url, h: req.headers, body });
    res.writeHead(201); res.end();
  });
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
const lastMsg = () => toWatch[toWatch.length - 1];
async function waitFor(pred, ms, what) {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) { check(false, 'Zeitüberschreitung: ' + what); return false; } await sleep(200); }
  return true;
}

function sendRecording(rec) {
  const raw = fs.readFileSync(adpcmFile), total = raw.length / 244;
  for (let seq = 0; seq < total; seq += 4) {
    const n = Math.min(4, total - seq);
    handlers.appmessage({ payload: { TYPE: 1, REC: rec, SEQ: seq, TOTAL: total, TS: ts, DATA: Array.from(raw.subarray(seq * 244, (seq + n) * 244)) } });
  }
}

(async () => {
  await new Promise(r => dest.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${dest.address().port}`;
  store.settings = JSON.stringify({
    serviceUrl: serviceUrl + '/transcribe/', token, languages: ['de', 'en'], indexNote: true,   // trailing path is tolerated
    nextcloudUrl: `${base}/s/AbCdEf123`, webhookUrl: `${base}/hook`,
    webhookHeaderName: 'X-Widget-Token', webhookHeaderValue: 'abc', webhookSecret: SECRET, webhookAudio: true
  });
  const lib = require('../src/pkjs/index.js');

  // helpers against Node's crypto
  const msg = Buffer.from('v1\n123\nid\nwatch\n0\nbody');
  check(lib.hex(lib.sha256(new Uint8Array(msg))) === crypto.createHash('sha256').update(msg).digest('hex'), 'SHA-256 = Node crypto');
  const big = crypto.randomBytes(1000);
  check(lib.hex(lib.hmacSha256(new Uint8Array(Buffer.from('key')), new Uint8Array(big))) ===
        crypto.createHmac('sha256', 'key').update(big).digest('hex'), 'HMAC-SHA256 = Node crypto');
  const longKey = crypto.randomBytes(100);
  check(lib.hex(lib.hmacSha256(new Uint8Array(longKey), new Uint8Array(big))) ===
        crypto.createHmac('sha256', longKey).update(big).digest('hex'), 'HMAC mit langem Schlüssel');

  handlers.ready({});
  check(toWatch.some(m => m.TYPE === 11 && m.REC === 20 && m.SEQ === 1), 'beim Start: Einstellungen an die Uhr (20 s, Schnellstart an)');
  check(toWatch.some(m => m.TYPE === 5), 'beim Start: MSG_READY an die Uhr');
  {
    const nC = toWatch.length;
    handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify(Object.assign(JSON.parse(store.settings), { maxSeconds: '45', quickStart: false }))) });
    check(toWatch.slice(nC).some(m => m.TYPE === 11 && m.REC === 45 && m.SEQ === 0), 'nach "Speichern": 45 s, Schnellstart aus an die Uhr');
    handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify(Object.assign(JSON.parse(store.settings), { maxSeconds: '9999', quickStart: true }))) });
    check(toWatch.slice(nC).some(m => m.TYPE === 11 && m.REC === 120), 'zu großer Wert wird auf 120 s begrenzt');
    handlers.webviewclosed({ response: encodeURIComponent(JSON.stringify(Object.assign(JSON.parse(store.settings), { maxSeconds: '', quickStart: true }))) });
    check(toWatch.slice(nC).filter(m => m.TYPE === 11).pop().REC === 20, 'leerer Wert: Standard 20 s');
  }

  console.log('--- Aufnahme 1 (Nextcloud, Service, Index-Notiz, Webhook)');
  sendRecording(7);
  await waitFor(() => toWatch.some(m => m.TYPE === 2 || m.TYPE === 3), 180000, 'DONE/FAIL');
  const types = toWatch.map(m => m.TYPE).join(',');
  console.log('Nachrichten an die Uhr: ' + types + (lastMsg().INFO ? '  INFO=' + lastMsg().INFO : ''));
  check(toWatch.some(m => m.TYPE === 6 && m.REC === 7), 'WAIT kam vor DONE');
  const destMsg = toWatch.find(m => m.TYPE === 10);
  check(destMsg && /Transkription/.test(destMsg.INFO) && /Nextcloud/.test(destMsg.INFO) && /Index/.test(destMsg.INFO) && /Webhook/.test(destMsg.INFO), 'Uhr erfährt die Ziele beim Senden: "' + (destMsg && destMsg.INFO) + '"');
  check(toWatch.some(m => m.TYPE === 9 && /Notiz in Index/.test(m.INFO) && m.INFO.split('\n')[2]), 'Station Index enthält den Text');
  check(destMsg && /Timeline/.test(destMsg.INFO), 'Ziele nennen die Timeline (Standard: an)');
  check(toWatch.some(m => m.TYPE === 9 && /Timeline/.test(m.INFO) && m.INFO.split('\n')[2]), 'Station Timeline enthält den Text');
  // Each station names what the phone is doing ("Telefon lädt Audio in Nextcloud hoch…", …).
  const stationOf = m => ['Nextcloud', 'Transkription', 'Timeline', 'Index', 'Webhook'].find(x => m.INFO.includes(x));
  const phases = toWatch.filter(m => m.TYPE === 9).map(stationOf);
  console.log('Stationen an die Uhr: ' + phases.join(' > '));
  check(toWatch.filter(m => m.TYPE === 9).every(m => /^Telefon /.test(m.INFO)), 'jede Station sagt, dass das Telefon etwas tut');
  check(['Nextcloud', 'Transkription', 'Timeline', 'Index', 'Webhook'].every(x => phases.includes(x)), 'Uhr erfährt Nextcloud, Transkription, Timeline, Index und Webhook');
  check(lastMsg().TYPE === 2 && lastMsg().REC === 7, 'DONE für Aufnahme 7');
  {
    // The watch keeps a history: which targets, and how each one answered (MSG_HIST = 12; SEQ 0-4 target, 5 text, 6 plan).
    const hist = toWatch.filter(m => m.TYPE === 12 && m.REC === 7);
    const plan = hist.find(m => m.SEQ === 6), textMsg = hist.find(m => m.SEQ === 5);
    const res = ep => hist.filter(m => m.SEQ === ep).map(m => ({ state: m.TOTAL & 3, detail: m.TOTAL >> 2 }));
    check(plan && plan.TOTAL === 0x1f, 'Verlauf: Plan nennt alle fünf Ziele (Maske ' + (plan && plan.TOTAL) + ')');
    check(hist.every(m => m.TS === ts), 'Verlauf: jede Nachricht trägt die Aufnahmezeit');
    check(textMsg && textMsg.INFO && notes[0].args.text.endsWith(textMsg.INFO.trim()), 'Verlauf: der Text kommt an die Uhr (' + (textMsg && textMsg.INFO.length) + ' Zeichen)');
    check(res(0).some(r => r.state === 2), 'Verlauf: Transkription ok');
    check(res(1).some(r => r.state === 2), 'Verlauf: Timeline ok');
    check(res(2).some(r => r.state === 2), 'Verlauf: Index ok');
    check(res(3).some(r => r.state === 2 && r.detail === 201), 'Verlauf: Nextcloud ok mit HTTP 201');
    check(res(4).some(r => r.state === 2 && r.detail === 201), 'Verlauf: Webhook ok mit HTTP 201');
    check(hist.indexOf(plan) < hist.findIndex(m => m.SEQ === 4), 'Verlauf: Plan vor dem Ergebnis');
    check(!hist.some(m => m.TOTAL !== undefined && m.SEQ <= 4 && (m.TOTAL & 3) === 3), 'Verlauf: kein Ziel als Fehler gemeldet');
    // helpers
    check(lib.errDetail('Webhook 404') === 404 && lib.errDetail('Nextcloud 507') === 507 && lib.errDetail('Timeline: HTTP 500') === 500, 'errDetail: HTTP-Status');
    check(lib.errDetail('Webhook: Netzwerkfehler') === 1001 && lib.errDetail('Webhook: Timeout') === 1002, 'errDetail: Netzwerk und Timeout');
    check(lib.errDetail('Index: keine Berechtigung (Pebble-App, Wrist01)') === 1003 && lib.errDetail('Index antwortet nicht (Berechtigung?)') === 1003, 'errDetail: Berechtigung');
    check(lib.errDetail('etwas anderes') === 1099, 'errDetail: sonstiger Fehler');
    check(lib.errDetail('Token ungültig') === 401 && lib.errDetail('Token invalid') === 401 && lib.errDetail('Limit erreicht') === 429, 'errDetail: Token und Limit des Dienstes');
    check(lib.cutUtf8('abc', 10) === 'abc' && lib.cutUtf8('\u00e4\u00e4\u00e4', 5) === '\u00e4\u00e4' && lib.cutUtf8('a\u20acb', 3) === 'a', 'cutUtf8 schneidet kein Zeichen entzwei');
    check(lib.cutUtf8('x'.repeat(600), 480).length === 480 && Buffer.byteLength(lib.cutUtf8('\u00fc'.repeat(300), 480)) === 480, 'cutUtf8: höchstens 480 Byte');
  }
  check(notes.length === 1 && notes[0].action === 'create_note' && notes[0].args.text.length > 0, 'Index-Notiz: "' + (notes[0] && notes[0].args.text) + '"');
  check(pins.length === 1 && pins[0].method === 'LOCAL' && pins[0].url === 'local:wrist01-' + ts + '-7', 'Timeline: genau ein lokaler Pin (Pebble.insertTimelinePin) mit stabiler ID: ' + (pins[0] && pins[0].url));
  const pin = pins[0] && JSON.parse(pins[0].body);
  check(pin && new Date(pin.time).getTime() === ts * 1000, 'Timeline: Pin-Zeit = Aufnahmezeit der Uhr (' + (pin && pin.time) + ')');
  check(pin && pin.layout.type === 'genericPin' && pin.layout.body.length > 0 && notes[0].args.text.endsWith(pin.layout.body) && pin.layout.title.length > 0, 'Timeline: genericPin mit Titel und vollem Text: "' + (pin && pin.layout.body) + '"');
  const stamp = new Date(ts * 1000), two = n => String(n).padStart(2, '0');
  const want = `${stamp.getFullYear()}-${two(stamp.getMonth() + 1)}-${two(stamp.getDate())} ${two(stamp.getHours())}:${two(stamp.getMinutes())} \u00b7 `;
  check(notes[0].args.text.startsWith(want), 'Notiz beginnt mit der Aufnahmezeit der Uhr: "' + want + '"');
  check(puts.length === 1 && /\/public\.php\/dav\/files\/AbCdEf123\/rec-.*\.wav$/.test(puts[0].url), 'Nextcloud-PUT: ' + (puts[0] && puts[0].url));
  check(puts[0] && puts[0].body.slice(0, 4).toString() === 'RIFF' && puts[0].body.slice(8, 12).toString() === 'WAVE', 'Nextcloud: gültige WAV-Datei (' + (puts[0] && puts[0].body.length) + ' Bytes)');
  check(puts[0] && puts[0].h.authorization === 'Basic ' + Buffer.from('AbCdEf123:').toString('base64'), 'Nextcloud: Basic-Auth mit Freigabe-Token');
  check(hooks.length === 1, 'Webhook genau einmal aufgerufen');
  if (hooks[0]) {
    const h = hooks[0].h, body = hooks[0].body;
    check(h['x-index-webhook-version'] === '1' && h['x-index-trigger'] === 'watch' && h['x-widget-token'] === 'abc', 'Webhook-Header (Version, Trigger, eigener Header)');
    const signed = Buffer.concat([Buffer.from(`v1\n${h['x-index-timestamp']}\n${h['x-index-delivery']}\nwatch\n0\n`), body]);
    const want = crypto.createHmac('sha256', SECRET).update(signed).digest('hex');
    check(h['x-index-signature'] === want, 'Webhook-Signatur stimmt (HMAC-SHA256)');
    const s = body.toString('latin1');
    check(/name="audio"; filename="[^"]+\.wav"/.test(s) && s.includes('RIFF'), 'Webhook: Teil "audio" mit WAV');
    check(/name="transcription"\r\n\r\n[^\r]+/.test(s), 'Webhook: Teil "transcription"');
    check(new RegExp(`name="recordedAt"\\r\\n\\r\\n${ts * 1000}\\r\\n`).test(s) && /name="client"\r\n\r\nwrist01\r\n/.test(s), 'Webhook: recordedAt (ms) und client');
    check(Number(h['x-audio-size']) === puts[0].body.length, 'Webhook: X-Audio-Size = Größe der WAV-Datei');
    console.log('Transkript im Webhook: ' + /name="transcription"\r\n\r\n([^\r]+)/.exec(s)[1]);
  }

  console.log('--- dieselbe Aufnahme noch einmal (Uhr hat DONE nicht bekommen)');
  const before = [notes.length, puts.length, hooks.length], nMsg = toWatch.length, pinsBefore = pins.length;
  sendRecording(7);
  await waitFor(() => toWatch.length > nMsg && toWatch.slice(nMsg).some(m => m.TYPE === 2 || m.TYPE === 3), 60000, 'DONE bei Wiederholung');
  check(toWatch[toWatch.length - 1].TYPE === 2, 'DONE ohne erneutes Transkribieren');
  check(notes.length === before[0] && puts.length === before[1] && hooks.length === before[2] && pins.length === pinsBefore, 'nichts doppelt: Notiz, Nextcloud, Webhook, Timeline-Pin');

  console.log('--- Uhr fragt nur nach (merkt sich, dass das Handy die Aufnahme hat), kein erneuter Upload');
  const nAsk = toWatch.length, postsBefore = hooks.length + puts.length + notes.length;
  handlers.appmessage({ payload: { TYPE: 7, REC: 7, TS: ts } });
  await waitFor(() => toWatch.length > nAsk, 30000, 'Antwort auf ASK');
  check(toWatch[toWatch.length - 1].TYPE === 2 && toWatch[toWatch.length - 1].INFO && toWatch[toWatch.length - 1].INFO.length > 0, 'ASK -> DONE mit Text: "' + toWatch[toWatch.length - 1].INFO + '"');
  check(hooks.length + puts.length + notes.length === postsBefore, 'ASK löst keine neue Zustellung aus');
  const nAsk2 = toWatch.length;
  handlers.appmessage({ payload: { TYPE: 7, REC: 99, TS: ts } });
  await waitFor(() => toWatch.length > nAsk2, 30000, 'Antwort auf ASK (unbekannt)');
  check(toWatch[toWatch.length - 1].TYPE === 8 && toWatch[toWatch.length - 1].REC === 99, 'unbekannte Aufnahme -> NEED (Uhr sendet das Audio erneut)');

  console.log('--- Index lehnt ab (Berechtigung): Uhr sieht den Fehler und den Text');
  {
    const tsF = ts + 4, nF = toWatch.length;
    global.__failNote = { ok: false, code: 'PERMISSION_DENIED', message: 'wrist01 darf keine Notizen schreiben' };
    store.settings = JSON.stringify(Object.assign(JSON.parse(store.settings), { webhookUrl: '' }));
    const rawF = fs.readFileSync(adpcmFile), totalF = rawF.length / 244;
    for (let seq = 0; seq < totalF; seq += 4) {
      const n = Math.min(4, totalF - seq);
      handlers.appmessage({ payload: { TYPE: 1, REC: 20, SEQ: seq, TOTAL: totalF, TS: tsF, DATA: Array.from(rawF.subarray(seq * 244, (seq + n) * 244)) } });
    }
    await waitFor(() => toWatch.slice(nF).some(m => m.TYPE === 2 || m.TYPE === 3), 120000, 'FAIL bei abgelehntem Index');
    const ff = toWatch.slice(nF).find(m => m.TYPE === 3);
    check(ff && /Index: keine Berechtigung/.test(ff.INFO) && ff.INFO.split('\n').length > 1, 'FAIL zeigt den Fehler (PERMISSION_DENIED in Worten) und den Text: "' + (ff && ff.INFO.replace(/\n/g, ' | ')) + '"');
    {
      const hs = toWatch.slice(nF).filter(m => m.TYPE === 12 && m.REC === 20 && m.SEQ === 2);
      check(hs.some(m => (m.TOTAL & 3) === 3 && (m.TOTAL >> 2) === 1003), 'Verlauf: Index als Fehler gemeldet (keine Berechtigung = 1003)');
      check(toWatch.slice(nF).some(m => m.TYPE === 12 && m.REC === 20 && m.SEQ === 5 && m.INFO && m.INFO.length > 0), 'Verlauf: der Text ist trotz des Fehlers auf der Uhr');
    }
    store.settings = JSON.stringify(Object.assign(JSON.parse(store.settings), { webhookUrl: base + '/hook' }));
  }

  console.log('--- Pebble-App hängt bei der Index-Berechtigung: Uhr bekommt FAIL, spätere Notiz wird nicht doppelt angelegt');
  {
    const tsH = ts + 5, nH = toWatch.length, notesBefore = notes.length;
    global.__hangNote = true;
    store.settings = JSON.stringify(Object.assign(JSON.parse(store.settings), { webhookUrl: '' }));
    const rawH = fs.readFileSync(adpcmFile), totalH = rawH.length / 244;
    for (let seq = 0; seq < totalH; seq += 4) {
      const n = Math.min(4, totalH - seq);
      handlers.appmessage({ payload: { TYPE: 1, REC: 21, SEQ: seq, TOTAL: totalH, TS: tsH, DATA: Array.from(rawH.subarray(seq * 244, (seq + n) * 244)) } });
    }
    await waitFor(() => toWatch.slice(nH).some(m => m.TYPE === 2 || m.TYPE === 3), 120000, 'FAIL bei hängender Index-Berechtigung');
    const fm = toWatch.slice(nH).find(m => m.TYPE === 3);
    check(fm && /Index antwortet nicht/.test(fm.INFO), 'Uhr bekommt FAIL: "' + (fm && fm.INFO) + '"');
    global.__lateNote();                                   // the prompt was answered after all
    await new Promise(r => setTimeout(r, 300));
    check(notes.length === notesBefore + 1, 'Notiz wurde nachträglich angelegt');
    const nR = toWatch.length;
    handlers.appmessage({ payload: { TYPE: 7, REC: 21, TS: tsH } });
    await waitFor(() => toWatch.length > nR, 30000, 'ASK nach späterer Notiz');
    check(toWatch[toWatch.length - 1].TYPE === 2 && notes.length === notesBefore + 1, 'Wiederholung: DONE, keine zweite Notiz');
    store.settings = JSON.stringify(Object.assign(JSON.parse(store.settings), { webhookUrl: base + '/hook' }));
  }

  console.log('--- Webhook fällt aus: Uhr bekommt FAIL und behält das Audio');
  const hookOk = dest.listeners('request')[0];
  dest.removeAllListeners('request');
  dest.on('request', (req, res) => {              // only the webhook (POST) is down, Nextcloud (PUT) still works
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'PUT') puts.push({ url: req.url, h: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(req.method === 'POST' ? 500 : 201); res.end();
    });
  });
  const ts2 = ts + 1;
  const raw = fs.readFileSync(adpcmFile), total = raw.length / 244, n0 = toWatch.length;
  for (let seq = 0; seq < total; seq += 4) {
    const n = Math.min(4, total - seq);
    handlers.appmessage({ payload: { TYPE: 1, REC: 8, SEQ: seq, TOTAL: total, TS: ts2, DATA: Array.from(raw.subarray(seq * 244, (seq + n) * 244)) } });
  }
  await waitFor(() => toWatch.slice(n0).some(m => m.TYPE === 2 || m.TYPE === 3), 180000, 'FAIL bei Webhook-Fehler');
  const last = toWatch[toWatch.length - 1];
  check(last.TYPE === 3 && /Webhook 500/.test(last.INFO), 'FAIL mit Grund: ' + last.INFO);
  {
    const hw = toWatch.slice(n0).filter(m => m.TYPE === 12 && m.REC === 8 && m.SEQ === 4);
    check(hw.length > 0 && (hw[hw.length - 1].TOTAL & 3) === 3 && (hw[hw.length - 1].TOTAL >> 2) === 500, 'Verlauf: Webhook als Fehler mit HTTP 500');
    const hn = toWatch.slice(n0).filter(m => m.TYPE === 12 && m.REC === 8 && m.SEQ === 3);
    check(hn.some(m => (m.TOTAL & 3) === 2 && (m.TOTAL >> 2) === 201), 'Verlauf: Nextcloud trotzdem ok (201)');
  }
  const d = JSON.parse(store.delivered)[`${ts2}-8`];
  check(d && d.text && d.done.audio === 1 && d.done.note === 1 && !d.done.hook, 'Text gemerkt, Audio und Notiz erledigt, Webhook offen');
  dest.removeAllListeners('request'); dest.on('request', hookOk);
  const nNotes = notes.length, nHooks = hooks.length, nPuts = puts.length, n1 = toWatch.length;
  for (let seq = 0; seq < total; seq += 4) {
    const n = Math.min(4, total - seq);
    handlers.appmessage({ payload: { TYPE: 1, REC: 8, SEQ: seq, TOTAL: total, TS: ts2, DATA: Array.from(raw.subarray(seq * 244, (seq + n) * 244)) } });
  }
  await waitFor(() => toWatch.slice(n1).some(m => m.TYPE === 2 || m.TYPE === 3), 60000, 'DONE im zweiten Versuch');
  check(toWatch[toWatch.length - 1].TYPE === 2 && notes.length === nNotes && puts.length === nPuts && hooks.length === nHooks + 1, 'zweiter Versuch: nur der Webhook wird nachgeholt (kein 2. Upload, keine 2. Notiz), DONE');
  {
    const h2 = toWatch.slice(n1).filter(m => m.TYPE === 12 && m.REC === 8);
    const plan2 = h2.find(m => m.SEQ === 6);
    check(plan2 && plan2.TOTAL === 0x1f, 'Verlauf: zweiter Versuch meldet wieder alle Ziele');
    check(h2.filter(m => m.SEQ === 3).some(m => (m.TOTAL & 3) === 2) && h2.filter(m => m.SEQ === 2).some(m => (m.TOTAL & 3) === 2), 'Verlauf: Erledigtes (Nextcloud, Index) wird als ok wiederholt');
    const w2 = h2.filter(m => m.SEQ === 4);
    check(w2.length > 0 && (w2[w2.length - 1].TOTAL & 3) === 2, 'Verlauf: Webhook jetzt ok');
  }

  console.log('--- Index aus, kein anderes Ziel: Uhr behält die Aufnahme');
  {
    const saved = store.settings;
    store.settings = JSON.stringify(Object.assign(JSON.parse(saved), { indexNote: false, timeline: false, nextcloudUrl: '', webhookUrl: '' }));
    const nI = toWatch.length, rawI = fs.readFileSync(adpcmFile), totalI = rawI.length / 244, notesI = notes.length;
    for (let seq = 0; seq < totalI; seq += 4) {
      const n = Math.min(4, totalI - seq);
      handlers.appmessage({ payload: { TYPE: 1, REC: 30, SEQ: seq, TOTAL: totalI, TS: ts + 9, DATA: Array.from(rawI.subarray(seq * 244, (seq + n) * 244)) } });
    }
    await waitFor(() => toWatch.slice(nI).some(m => m.TYPE === 2 || m.TYPE === 3), 30000, 'FAIL ohne Ziel');
    const fI = toWatch.slice(nI).find(m => m.TYPE === 3);
    check(fI && /Kein Ziel/.test(fI.INFO) && notes.length === notesI, 'Index aus und kein Ziel: FAIL "' + (fI && fI.INFO) + '", keine Notiz');
    store.settings = JSON.stringify(Object.assign(JSON.parse(saved), { indexNote: false }));   // webhook + Nextcloud remain
    const nJ = toWatch.length, notesJ = notes.length, hooksJ = hooks.length;
    for (let seq = 0; seq < totalI; seq += 4) {
      const n = Math.min(4, totalI - seq);
      handlers.appmessage({ payload: { TYPE: 1, REC: 31, SEQ: seq, TOTAL: totalI, TS: ts + 10, DATA: Array.from(rawI.subarray(seq * 244, (seq + n) * 244)) } });
    }
    await waitFor(() => toWatch.slice(nJ).some(m => m.TYPE === 2 || m.TYPE === 3), 120000, 'DONE mit Index aus');
    check(toWatch[toWatch.length - 1].TYPE === 2 && notes.length === notesJ && hooks.length === hooksJ + 1, 'Index aus: keine Notiz, Webhook trotzdem einmal, DONE');
    store.settings = saved;
  }

  console.log('--- Timeline ist das einzige Ziel (Index, Nextcloud und Webhook aus)');
  {
    const saved = store.settings, nT = toWatch.length, pinsT = pins.length, notesT = notes.length;
    store.settings = JSON.stringify(Object.assign(JSON.parse(saved), { indexNote: false, timeline: true, nextcloudUrl: '', webhookUrl: '' }));
    const rawT = fs.readFileSync(adpcmFile), totalT = rawT.length / 244;
    for (let seq = 0; seq < totalT; seq += 4) {
      const n = Math.min(4, totalT - seq);
      handlers.appmessage({ payload: { TYPE: 1, REC: 40, SEQ: seq, TOTAL: totalT, TS: ts + 20, DATA: Array.from(rawT.subarray(seq * 244, (seq + n) * 244)) } });
    }
    await waitFor(() => toWatch.slice(nT).some(m => m.TYPE === 2 || m.TYPE === 3), 120000, 'DONE nur Timeline');
    check(toWatch[toWatch.length - 1].TYPE === 2 && pins.length === pinsT + 1 && notes.length === notesT, 'nur Timeline: DONE, ein Pin, keine Index-Notiz');
    store.settings = saved;
  }

  console.log('--- Pin kann nicht angelegt werden (Fehler): Text geht trotzdem an Index, Uhr bekommt DONE mit Hinweis');
  {
    const nD = toWatch.length, pinsD = pins.length, notesD = notes.length;
    global.__pinThrows = true;
    store.settings = JSON.stringify(Object.assign(JSON.parse(store.settings), { webhookUrl: '', nextcloudUrl: '' }));
    const rawD = fs.readFileSync(adpcmFile), totalD = rawD.length / 244;
    for (let seq = 0; seq < totalD; seq += 4) {
      const n = Math.min(4, totalD - seq);
      handlers.appmessage({ payload: { TYPE: 1, REC: 42, SEQ: seq, TOTAL: totalD, TS: ts + 22, DATA: Array.from(rawD.subarray(seq * 244, (seq + n) * 244)) } });
    }
    await waitFor(() => toWatch.slice(nD).some(m => m.TYPE === 2 || m.TYPE === 3), 120000, 'DONE bei Pin-Fehler');
    const fe = toWatch[toWatch.length - 1];
    check(fe.TYPE === 2 && /Timeline: kaputt/.test(fe.INFO) && pins.length === pinsD && notes.length === notesD + 1, 'Pin-Fehler: DONE mit Hinweis "' + fe.INFO.replace(/\n/g, ' | ') + '", Index-Notiz kam an');
    global.__pinThrows = false;
    store.settings = JSON.stringify(Object.assign(JSON.parse(store.settings), { webhookUrl: base + '/hook', nextcloudUrl: `${base}/s/AbCdEf123` }));
  }

  console.log('--- Ältere Pebble-App ohne insertTimelinePin: Weg über Token und PUT (Timeline-Berechtigung abgelehnt)');
  const insertPin = Pebble.insertTimelinePin; delete Pebble.insertTimelinePin;
  {
    const nD = toWatch.length, pinsD = pins.length, notesD = notes.length;
    global.__noTimeline = true;
    store.settings = JSON.stringify(Object.assign(JSON.parse(store.settings), { webhookUrl: '', nextcloudUrl: '' }));
    const rawD = fs.readFileSync(adpcmFile), totalD = rawD.length / 244;
    for (let seq = 0; seq < totalD; seq += 4) {
      const n = Math.min(4, totalD - seq);
      handlers.appmessage({ payload: { TYPE: 1, REC: 41, SEQ: seq, TOTAL: totalD, TS: ts + 21, DATA: Array.from(rawD.subarray(seq * 244, (seq + n) * 244)) } });
    }
    await waitFor(() => toWatch.slice(nD).some(m => m.TYPE === 2 || m.TYPE === 3), 120000, 'DONE bei abgelehnter Timeline');
    const fd = toWatch[toWatch.length - 1];
    check(fd.TYPE === 2 && /Timeline: abgelehnt/.test(fd.INFO) && fd.INFO.split('\n').length === 2, 'DONE mit Hinweis: "' + fd.INFO.replace(/\n/g, ' | ') + '"');
    check(pins.length === pinsD && notes.length === notesD + 1, 'kein Pin, aber die Index-Notiz kam an');
    global.__noTimeline = false;
    // token granted: the PUT reaches the (intercepted) timeline API
    const nE = toWatch.length, pinsE = pins.length;
    const rawE = fs.readFileSync(adpcmFile), totalE = rawE.length / 244;
    for (let seq = 0; seq < totalE; seq += 4) {
      const n = Math.min(4, totalE - seq);
      handlers.appmessage({ payload: { TYPE: 1, REC: 43, SEQ: seq, TOTAL: totalE, TS: ts + 23, DATA: Array.from(rawE.subarray(seq * 244, (seq + n) * 244)) } });
    }
    await waitFor(() => toWatch.slice(nE).some(m => m.TYPE === 2 || m.TYPE === 3), 120000, 'DONE über den alten Weg');
    check(pins.length === pinsE + 1 && pins[pins.length - 1].method === 'PUT' && pins[pins.length - 1].h['X-User-Token'] === 'emulated-dummy-token', 'alter Weg: PUT mit Token kommt an');
    store.settings = JSON.stringify(Object.assign(JSON.parse(store.settings), { webhookUrl: base + '/hook', nextcloudUrl: `${base}/s/AbCdEf123` }));
  }
  Pebble.insertTimelinePin = insertPin;

  console.log('--- Transkriptionsdienst aus: nur Audio an Nextcloud und Webhook');
  store.settings = JSON.stringify(Object.assign(JSON.parse(store.settings), { useService: false }));
  const m0 = [notes.length, puts.length, hooks.length], n2 = toWatch.length, ts3 = ts + 2;
  for (let seq = 0; seq < total; seq += 4) {
    const n = Math.min(4, total - seq);
    handlers.appmessage({ payload: { TYPE: 1, REC: 9, SEQ: seq, TOTAL: total, TS: ts3, DATA: Array.from(raw.subarray(seq * 244, (seq + n) * 244)) } });
  }
  await waitFor(() => toWatch.slice(n2).some(m => m.TYPE === 2 || m.TYPE === 3), 60000, 'DONE ohne Dienst');
  check(toWatch.slice(n2).map(m => m.TYPE).filter(t => t !== 9 && t !== 10 && t !== 12).join(',') === '2', 'nur DONE (kein Warten auf einen Text; Zwischenstationen, Ziele und Verlauf sind erlaubt)');
  {
    // Without the transcription service there is no text and no transcription target: the watch must not wait for one.
    const hh = toWatch.slice(n2).filter(m => m.TYPE === 12 && m.REC === 9);
    const pl = hh.find(m => m.SEQ === 6);
    check(pl && pl.TOTAL === ((1 << 3) | (1 << 4)), 'Verlauf ohne Dienst: nur Nextcloud und Webhook im Plan (' + (pl && pl.TOTAL) + ')');
    check(!hh.some(m => m.SEQ === 5), 'Verlauf ohne Dienst: kein Text');
    check(hh.some(m => m.SEQ === 4 && (m.TOTAL & 3) === 2), 'Verlauf ohne Dienst: Webhook ok');
  }
  check(puts.length === m0[1] + 1 && notes.length === m0[0] && hooks.length === m0[2] + 1, 'Nextcloud + Webhook, keine Index-Notiz');
  const hs = hooks[hooks.length - 1].body.toString('latin1');
  check(/name="audio"/.test(hs) && !/name="transcription"/.test(hs), 'Webhook im Modus "Recording only" (Audio, kein Text)');
  store.settings = JSON.stringify(Object.assign(JSON.parse(store.settings), { nextcloudUrl: '', webhookUrl: '' }));
  const n3 = toWatch.length;
  for (let seq = 0; seq < total; seq += 4) {
    const n = Math.min(4, total - seq);
    handlers.appmessage({ payload: { TYPE: 1, REC: 10, SEQ: seq, TOTAL: total, TS: ts + 3, DATA: Array.from(raw.subarray(seq * 244, (seq + n) * 244)) } });
  }
  await waitFor(() => toWatch.slice(n3).some(m => m.TYPE === 2 || m.TYPE === 3), 20000, 'FAIL ohne Ziel');
  check(toWatch[toWatch.length - 1].TYPE === 3 && /Kein Ziel/.test(toWatch[toWatch.length - 1].INFO), 'ohne Dienst und ohne Ziel: FAIL "' + toWatch[toWatch.length - 1].INFO + '" (Uhr behält das Audio)');

  console.log('--- Englisch: die Sprache der Uhr bestimmt die Texte');
  {
    global.__lang = 'en_US'; lib.resetLang();
    check(lib.T('Fehler') === 'Error' && lib.T('unbekannter Text') === 'unbekannter Text', 'T(): Tabelle auf Englisch, Unbekanntes bleibt');
    const page = lib.settingsPage(lib.loadSettings());
    check(/Longest recording/.test(page) && /Save<\/button>/.test(page) && !/Maximale L/.test(page) && !/Speichern/.test(page), 'Einstellungsseite auf Englisch');
    const nE = toWatch.length;
    for (let seq = 0; seq < total; seq += 4) {
      const n = Math.min(4, total - seq);
      handlers.appmessage({ payload: { TYPE: 1, REC: 11, SEQ: seq, TOTAL: total, TS: ts + 4, DATA: Array.from(raw.subarray(seq * 244, (seq + n) * 244)) } });
    }
    await waitFor(() => toWatch.slice(nE).some(m => m.TYPE === 2 || m.TYPE === 3), 20000, 'FAIL ohne Ziel (englisch)');
    const fe = toWatch[toWatch.length - 1];
    check(fe.TYPE === 3 && /^No target set/.test(fe.INFO), 'FAIL auf Englisch: "' + fe.INFO + '"');
    check(lib.errDetail('Webhook: Network error') === 1001 && lib.errDetail('Index: no permission (Pebble app, Wrist01)') === 1003 && lib.errDetail('Index not answering (permission?)') === 1003, 'errDetail versteht auch die englischen Fehlertexte');
    global.__lang = 'de_DE'; lib.resetLang();
    check(lib.T('Fehler') === 'Fehler' && /Maximale L/.test(lib.settingsPage(lib.loadSettings())), 'Deutsch, wenn die Uhr auf Deutsch steht');
    global.__lang = ''; lib.resetLang();
    const nav = globalThis.navigator;
    check(lib.T('Fehler') === 'Error' || typeof navigator !== 'undefined', 'ohne Uhrsprache: Standard Englisch (oder Sprache des Handys)');
    global.__lang = 'de_DE'; lib.resetLang();
  }

  dest.close();
  console.log(fails ? `\n${fails} FEHLER` : '\nalle Prüfungen ok');
  process.exit(fails ? 1 : 0);
})();

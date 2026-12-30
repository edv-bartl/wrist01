// Wrist01
//
// Records speech on the watch (no phone needed), keeps it in persistent storage
// and sends it to the phone later. The watch only deletes a recording once the
// phone confirms that the server accepted it, so any failure (Bluetooth drop,
// phone app killed, server down) just means "send again next time".
//
// Audio: 16 kHz mic frames are halved to 8 kHz and IMA-ADPCM coded (4 bit/sample,
// ~4 KB/s). Every 244-byte block carries its own decoder state so a block can
// be decoded on its own.
//
// Buttons: SELECT = start/stop recording, UP = send now, DOWN = history of the last recordings,
// hold DOWN = delete all audio.

#include <pebble.h>

// UI language: German if the watch's system language is German, English otherwise (set in init).
static bool s_de;
#define L(de, en) (s_de ? (de) : (en))

// ---------------------------------------------------------------- constants --
#define BLOCK_SAMPLES    480                        // 8 kHz samples per block (60 ms)
#define BLOCK_HDR        4                          // int16 predictor, u8 index, u8 reserved
#define BLOCK_DATA       (BLOCK_SAMPLES / 2)        // 240 bytes of 4-bit codes
#define BLOCK_SIZE       (BLOCK_HDR + BLOCK_DATA)   // 244 < 256 persist value cap
#define BLOCKS_PER_MSG   4                          // one AppMessage carries this many blocks
#define MAX_REC_BLOCKS   2000                       // ~2 min: the most the settings can ask for
#define DEFAULT_MAX_SECS 20                         // longest recording unless the phone says otherwise
#define BLOCK_STORE_COST 270                        // pessimistic bytes of storage per block
#define REC_SAVE_EVERY   16                         // persist rec.nblocks every N blocks
#define DEL_PER_TICK     20
#define DONE_TIMEOUT_MS  90000     // phone must acknowledge the data within this
#define TEXT_TIMEOUT_MS  120000    // ...and after MSG_WAIT it may take this long to deliver the text (the phone gives up after 90 s)
#define RETRY_MS         30000
#define WATCH_MS         45000       // while the app is open: look for unsent recordings this often
#define AUTO_SEND_MS     500         // after a recording ends: show "Gespeichert" briefly, then send

#define MSG_DATA   1   // watch -> phone: audio blocks
#define MSG_DONE   2   // phone -> watch: text of REC is delivered, audio may go
#define MSG_FAIL   3   // phone -> watch: upload failed (INFO = reason)
#define MSG_READY  5   // phone -> watch: PKJS is up, good moment to sync
#define MSG_WAIT   6   // phone -> watch: recording REC was accepted, text is being produced - keep the audio
#define MSG_ASK    7   // watch -> phone: you already have recording REC: where is it? (instead of sending it again)
#define MSG_NEED   8   // phone -> watch: I do not know REC (any more): send the audio
#define MSG_STATE  9   // phone -> watch: what the phone is doing with REC right now (INFO), e.g. L("Nextcloud: lade hoch", "Nextcloud: uploading")
#define MSG_DEST  10   // phone -> watch: where REC is going (INFO), e.g. "to transcription + Nextcloud"
#define MSG_CONFIG 11  // phone -> watch: settings (REC = longest recording in s, SEQ = 1: record at once on Quick Launch)
#define MSG_HIST  12   // phone -> watch: history of REC. SEQ = what: 0-4 a target's result (TOTAL = state | detail << 2),
                       //   5 the text (INFO), 6 the targets in use (TOTAL = bit mask), 7 clear the history. TS = when it was recorded

#define KEY_META   1u
#define KEY_CFG    2u
#define KEY_REC(r) (0x10000u + (r))
#define KEY_BLK(b) (0x100000u + (b))
#define KEY_ACC(r) (0x20000u + (r))     // set once the phone has accepted recording r: ask for the text, do not resend

typedef struct { uint32_t first_rec; uint32_t next_rec; } Meta;
typedef struct { uint16_t max_secs; uint8_t quick; } Cfg;
typedef struct { uint32_t first_block; uint32_t nblocks; uint32_t start_time; } Rec;

// ------------------------------------------------------------------ ADPCM ----
static const int16_t s_step_table[89] = {
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
  11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767
};
static const int8_t s_index_table[8] = { -1, -1, -1, -1, 2, 4, 6, 8 };

typedef struct { int16_t pred; uint8_t idx; } AdpcmState;

static uint8_t adpcm_encode(AdpcmState *s, int16_t sample) {
  int step = s_step_table[s->idx];
  int diff = sample - s->pred;
  uint8_t code = 0;
  if (diff < 0) { code = 8; diff = -diff; }
  int vpdiff = step >> 3;
  if (diff >= step) { code |= 4; diff -= step; vpdiff += step; }
  step >>= 1;
  if (diff >= step) { code |= 2; diff -= step; vpdiff += step; }
  step >>= 1;
  if (diff >= step) { code |= 1; vpdiff += step; }
  int p = s->pred + ((code & 8) ? -vpdiff : vpdiff);
  if (p > 32767) p = 32767;
  if (p < -32768) p = -32768;
  s->pred = (int16_t)p;
  int i = s->idx + s_index_table[code & 7];
  if (i < 0) i = 0;
  if (i > 88) i = 88;
  s->idx = (uint8_t)i;
  return code;
}

// ------------------------------------------------------------------- state ---
static AppTimer *s_light_timer;
static Window *s_window;
static TextLayer *s_title_layer, *s_status_layer, *s_info_layer;
static char s_status[288], s_info[64];

static Meta s_meta;
static Cfg s_cfg = { DEFAULT_MAX_SECS, 1 };            // set in the phone's settings, kept here for the next start

static uint32_t max_blocks(void) {
  uint32_t b = (uint32_t)s_cfg.max_secs * 1000 / 60;
  return b > MAX_REC_BLOCKS ? MAX_REC_BLOCKS : (b ? b : 1);
}
static void cfg_load(void) {
  Cfg c;
  if (persist_read_data(KEY_CFG, &c, sizeof(c)) == (int)sizeof(c) && c.max_secs >= 5 && c.max_secs <= 120) s_cfg = c;
}

// recording
static bool s_recording;
static uint32_t s_cur_id;
static Rec s_cur_rec;
static AdpcmState s_enc;
static int16_t s_pcm8[BLOCK_SAMPLES];
static int s_pcm8_n;
static uint8_t s_blk[BLOCK_SIZE];
static AppTimer *s_ui_timer;
static bool s_stop_pending;

// sync
static bool s_sync_active, s_waiting_done, s_asking, s_got_wait;
static time_t s_phone_seen;                          // when the phone last said anything (shown while waiting)
static AppTimer *s_wait_tick;
static bool s_quick_pending;                         // started by Quick Launch: record first, send nothing until then
static char s_last_text[256];
static char s_dest[96];                             // destinations, shown while the audio is sent to the phone
static char s_phase[256];                            // what the phone says it is doing (destination), shown while waiting                       // text of the last delivered recording, shown when done
static uint32_t s_sync_id, s_sync_seq;
static Rec s_sync_rec;
static uint32_t s_sync_count, s_sync_bytes;
static int64_t s_sync_t0_ms;
static uint32_t s_msg_blocks;                       // blocks in the message in flight
static uint8_t s_tx[BLOCKS_PER_MSG * BLOCK_SIZE];
static AppTimer *s_done_timer, *s_retry_timer;

// delete
static bool s_deleting, s_wipe;
static bool s_outbox_busy;                          // a message is on its way, even if its sync was broken off
static uint32_t s_del_id, s_del_block, s_del_end;

static int64_t now_ms(void) {
  time_t s; uint16_t ms;
  time_ms(&s, &ms);
  return (int64_t)s * 1000 + ms;
}

// ---------------------------------------------------------------- storage ----
static void meta_load(void) {
  if (persist_read_data(KEY_META, &s_meta, sizeof(s_meta)) != (int)sizeof(s_meta)) {
    s_meta.first_rec = 0;
    s_meta.next_rec = 0;
  }
}
static void meta_save(void) { persist_write_data(KEY_META, &s_meta, sizeof(s_meta)); }

static bool rec_load(uint32_t id, Rec *r) {
  return persist_read_data(KEY_REC(id), r, sizeof(*r)) == (int)sizeof(*r);
}
static void rec_save(uint32_t id, const Rec *r) {
  persist_write_data(KEY_REC(id), r, sizeof(*r));
}

static uint32_t pending_blocks(void) {
  uint32_t total = 0;
  for (uint32_t id = s_meta.first_rec; id < s_meta.next_rec; id++) {
    Rec r;
    if (id == s_cur_id && s_recording) r = s_cur_rec;
    else if (!rec_load(id, &r)) continue;
    total += r.nblocks;
  }
  return total;
}

static uint32_t capacity_blocks(void) {
  return (uint32_t)((persist_get_max_size() * 85ull / 100ull) / BLOCK_STORE_COST);
}

static uint32_t next_free_block(void) {
  if (s_meta.next_rec == s_meta.first_rec) return 0;
  Rec last;
  if (!rec_load(s_meta.next_rec - 1, &last)) return 0;
  return last.first_block + last.nblocks;
}

// ---------------------------------------------------------------- history ----
// The last HIST_N recordings: when they were made, the text, and how each target answered. Kept compact, no JSON:
// one 32-byte header per slot (slot = id % HIST_N) and the text in up to two persist values. It holds no audio.
#define HIST_N       10
#define HIST_TEXT    480                         // bytes of text kept per recording
#define HIST_CHUNK   240                         // a persist value holds at most 256 bytes
#define NTARGETS     5                           // transcription, timeline, index, nextcloud, webhook
#define KEY_HIST(s)        (0x30000u + (s))
#define KEY_HISTTXT(s, p)  (0x31000u + (s) * 2u + (p))
#define HS_OFF   0
#define HS_PEND  1
#define HS_OK    2
#define HS_FAIL  3

typedef struct __attribute__((packed)) {
  uint32_t id;                  // recording id; its slot is id % HIST_N
  uint32_t ts;                  // when it was recorded
  uint16_t st;                  // 2 bits per target: 0 not used, 1 waiting, 2 done, 3 failed
  uint16_t det[NTARGETS];       // 0, or an HTTP status, or 1000+ for an error that has no status
  uint16_t off5[NTARGETS];      // when the target answered: seconds after the recording / 5 (about 3.8 days at most)
  uint16_t tlen;                // bytes of text
} Hist;

static const char *target_name(int t) {
  static const char *const names[NTARGETS] = { "", "Timeline", "Index", "Nextcloud", "Webhook" };
  return t == 0 ? L("Transkription", "Transcription") : names[t];
}

static void hist_refresh(void);

static unsigned hs_get(const Hist *h, int t) { return (h->st >> (t * 2)) & 3u; }
static void hs_set(Hist *h, int t, unsigned v) { h->st = (uint16_t)((h->st & ~(3u << (t * 2))) | (v << (t * 2))); }

static bool hist_read(uint32_t id, Hist *h) {
  return persist_read_data(KEY_HIST(id % HIST_N), h, sizeof(*h)) == (int)sizeof(*h) && h->id == id;
}
static void hist_write(const Hist *h) { persist_write_data(KEY_HIST(h->id % HIST_N), h, sizeof(*h)); }

// The entry of recording id: the one that exists, or a new one that takes the place of the oldest in its slot.
// False if the slot already holds a newer recording (a late message about an old one must not replace it).
static bool hist_open(uint32_t id, uint32_t ts, Hist *h) {
  if (hist_read(id, h)) return true;
  uint32_t slot = id % HIST_N;
  Hist old;
  if (persist_read_data(KEY_HIST(slot), &old, sizeof(old)) == (int)sizeof(old) && old.id > id) return false;
  memset(h, 0, sizeof(*h));
  h->id = id;
  h->ts = ts ? ts : (uint32_t)time(NULL);
  persist_delete(KEY_HISTTXT(slot, 0));
  persist_delete(KEY_HISTTXT(slot, 1));
  return true;
}

static void hist_new(uint32_t id, uint32_t ts) {
  Hist h;
  if (hist_open(id, ts, &h)) hist_write(&h);
}

static void hist_target(uint32_t id, uint32_t ts, int t, unsigned state, unsigned detail) {
  Hist h;
  if (t < 0 || t >= NTARGETS || !hist_open(id, ts, &h)) return;
  hs_set(&h, t, state);
  h.det[t] = (uint16_t)detail;
  if (state >= HS_OK) {
    long m = ((long)time(NULL) - (long)h.ts) / 5;
    h.off5[t] = (uint16_t)(m < 0 ? 0 : (m > 65535 ? 65535 : m));
  }
  hist_write(&h);
}

// Which targets this recording goes to: whatever is not done yet is waiting again (a retry), the rest is not used.
static void hist_plan(uint32_t id, uint32_t ts, unsigned mask) {
  Hist h;
  if (!hist_open(id, ts, &h)) return;
  for (int t = 0; t < NTARGETS; t++) {
    if (hs_get(&h, t) == HS_OK) continue;
    hs_set(&h, t, ((mask >> t) & 1u) ? HS_PEND : HS_OFF);
  }
  hist_write(&h);
}

static void hist_text(uint32_t id, uint32_t ts, const char *txt) {
  Hist h;
  if (!hist_open(id, ts, &h)) return;
  size_t n = strlen(txt);
  if (n > HIST_TEXT) {
    n = HIST_TEXT;
    while (n > 0 && ((uint8_t)txt[n] & 0xC0) == 0x80) n--;      // never cut a character in two
  }
  uint32_t slot = id % HIST_N;
  for (int p = 0; p < 2; p++) {
    size_t off = (size_t)p * HIST_CHUNK;
    if (off < n) persist_write_data(KEY_HISTTXT(slot, p), txt + off, (n - off) > HIST_CHUNK ? HIST_CHUNK : (n - off));
    else persist_delete(KEY_HISTTXT(slot, p));
  }
  h.tlen = (uint16_t)n;
  hist_write(&h);
}

static size_t hist_read_text(const Hist *h, char *out, size_t cap) {
  uint32_t slot = h->id % HIST_N;
  size_t n = 0;
  for (int p = 0; p < 2 && n < h->tlen && n + 1 < cap; p++) {
    size_t want = h->tlen - n;
    if (want > HIST_CHUNK) want = HIST_CHUNK;
    if (n + want + 1 > cap) want = cap - 1 - n;
    int r = persist_read_data(KEY_HISTTXT(slot, p), out + n, want);
    if (r <= 0) break;
    n += (size_t)r;
  }
  out[n] = 0;
  return n;
}

static void hist_clear(void) {
  for (uint32_t sl = 0; sl < HIST_N; sl++) {
    persist_delete(KEY_HIST(sl));
    persist_delete(KEY_HISTTXT(sl, 0));
    persist_delete(KEY_HISTTXT(sl, 1));
  }
}

// -------------------------------------------------------------------- UI -----
// The status text in the biggest font that still fits its box (short messages large, a returned text smaller).
static void fit_status_font(void) {
  static const char *const keys[] = { FONT_KEY_GOTHIC_28_BOLD, FONT_KEY_GOTHIC_24_BOLD, FONT_KEY_GOTHIC_24,
                                      FONT_KEY_GOTHIC_18_BOLD, FONT_KEY_GOTHIC_18 };
  GRect box = layer_get_bounds(text_layer_get_layer(s_status_layer));
  GFont f = NULL;
  for (unsigned i = 0; i < sizeof(keys) / sizeof(keys[0]); i++) {
    f = fonts_get_system_font(keys[i]);
    GSize sz = graphics_text_layout_get_content_size(s_status, f, GRect(0, 0, box.size.w, 2000),
                                                     GTextOverflowModeWordWrap, GTextAlignmentCenter);
    if (sz.h <= box.size.h) break;
  }
  text_layer_set_font(s_status_layer, f);
}

static void ui_refresh(void) {
  uint32_t blocks = pending_blocks();
  uint32_t recs = s_meta.next_rec - s_meta.first_rec;
  if (s_sync_active && s_waiting_done) {
    // Waiting for the phone: show how long ago it last answered, so a stalled phone is visible.
    long ago = (long)(time(NULL) - s_phone_seen);
    if (ago < 0) ago = 0;
    snprintf(s_info, sizeof(s_info), L("Offen: %lu Aufn., %lu KB\nLetzte Antwort: vor %ld:%02ld", "Pending: %lu rec., %lu KB\nLast reply: %ld:%02ld ago"),
             (unsigned long)recs, (unsigned long)(blocks * BLOCK_SIZE / 1024), ago / 60, ago % 60);
  } else {
    snprintf(s_info, sizeof(s_info), L("Offen: %lu Aufn., %lu KB\nFrei: ~%lu s", "Pending: %lu rec., %lu KB\nFree: ~%lu s"),
             (unsigned long)recs, (unsigned long)(blocks * BLOCK_SIZE / 1024),
             (unsigned long)((capacity_blocks() > blocks ? capacity_blocks() - blocks : 0) * 60 / 1000));
  }
  text_layer_set_text(s_info_layer, s_info);
  text_layer_set_text(s_status_layer, s_status);
  fit_status_font();
}

// Backlight: the system turns it off after a few seconds, too soon to read a returned text. Keep it on while
// there is something to read, and switch it off again afterwards (and when the app ends).
static void light_off_cb(void *ctx) { s_light_timer = NULL; light_enable(false); }
static void light_hold(uint32_t ms) {
  light_enable(true);
  if (s_light_timer) app_timer_reschedule(s_light_timer, ms);
  else s_light_timer = app_timer_register(ms, light_off_cb, NULL);
}

#define set_status(...) do { snprintf(s_status, sizeof(s_status), __VA_ARGS__); ui_refresh(); } while (0)

static void layout(void) {
  Layer *root = window_get_root_layer(s_window);
  GRect b = layer_get_unobstructed_bounds(root);
  int title_h = 26, info_h = 44;
  layer_set_frame(text_layer_get_layer(s_title_layer), GRect(0, b.origin.y, b.size.w, title_h));
  layer_set_frame(text_layer_get_layer(s_status_layer),
                  GRect(4, b.origin.y + title_h, b.size.w - 8, b.size.h - title_h - info_h));
  layer_set_frame(text_layer_get_layer(s_info_layer),
                  GRect(4, b.origin.y + b.size.h - info_h, b.size.w - 8, info_h));
}
static void unobstructed_did_change(void *ctx) { layout(); }

// ---------------------------------------------------------------- recording --
static void rec_ui_tick(void *ctx) {
  s_ui_timer = NULL;
  if (!s_recording) return;
  uint32_t ms = s_cur_rec.nblocks * 60;
  set_status("REC %lu:%02lu\nmax. %u s", (unsigned long)(ms / 60000), (unsigned long)((ms / 1000) % 60), (unsigned)s_cfg.max_secs);
  s_ui_timer = app_timer_register(500, rec_ui_tick, NULL);
}

// Encode the buffered 8 kHz samples as one block and append it to storage.
static bool write_block(void) {
  AdpcmState start = s_enc;
  s_blk[0] = (uint8_t)(start.pred & 0xff);
  s_blk[1] = (uint8_t)((start.pred >> 8) & 0xff);
  s_blk[2] = start.idx;
  s_blk[3] = 0;
  for (int i = 0; i < BLOCK_SAMPLES; i += 2) {
    uint8_t lo = adpcm_encode(&s_enc, s_pcm8[i]);
    uint8_t hi = adpcm_encode(&s_enc, s_pcm8[i + 1]);
    s_blk[BLOCK_HDR + i / 2] = (uint8_t)(lo | (hi << 4));
  }
  s_pcm8_n = 0;
  int w = persist_write_data(KEY_BLK(s_cur_rec.first_block + s_cur_rec.nblocks), s_blk, BLOCK_SIZE);
  if (w != BLOCK_SIZE) return false;
  s_cur_rec.nblocks++;
  if (s_cur_rec.nblocks % REC_SAVE_EVERY == 0) rec_save(s_cur_id, &s_cur_rec);
  return true;
}

static void finish_recording(bool stop_mic, const char *why);
static void auto_sync_cb(void *ctx);

static void deferred_stop(void *ctx) {
  s_stop_pending = false;
  if (s_recording) finish_recording(true, (const char *)ctx);
}

static void capture_data(const int16_t *samples, size_t count, void *ctx) {
  if (!s_recording || s_stop_pending) return;
  // 16 kHz -> 8 kHz by averaging sample pairs
  for (size_t i = 0; i + 1 < count; i += 2) {
    s_pcm8[s_pcm8_n++] = (int16_t)(((int32_t)samples[i] + samples[i + 1]) / 2);
    if (s_pcm8_n == BLOCK_SAMPLES) {
      if (!write_block()) {
        s_stop_pending = true;
        app_timer_register(0, deferred_stop, L("Speicher voll/Fehler", "Storage full/error"));
        return;
      }
    }
  }
  if (s_cur_rec.nblocks >= max_blocks()) {
    s_stop_pending = true;
    app_timer_register(0, deferred_stop, L("Maximale Länge erreicht", "Maximum length reached"));
  } else if (pending_blocks() >= capacity_blocks()) {
    s_stop_pending = true;
    app_timer_register(0, deferred_stop, L("Speicher voll", "Storage full"));
  }
}

static void capture_stopped(MicCaptureStopReason reason, void *ctx) {
  // Called only when the system ended capture (focus lost, dictation, permission).
  if (s_recording) finish_recording(false, L("Mikrofon unterbrochen", "Microphone interrupted"));
}

static void finish_recording(bool stop_mic, const char *why) {
  if (stop_mic) mic_capture_stop();
  s_recording = false;
  if (s_pcm8_n > 0) {
    int16_t last = s_pcm8[s_pcm8_n - 1];
    while (s_pcm8_n < BLOCK_SAMPLES) s_pcm8[s_pcm8_n++] = last;
    write_block();
  }
  if (s_cur_rec.nblocks == 0) {
    persist_delete(KEY_REC(s_cur_id));
    if (s_meta.next_rec > s_meta.first_rec) { s_meta.next_rec--; meta_save(); }
  } else {
    rec_save(s_cur_id, &s_cur_rec);
    hist_new(s_cur_id, s_cur_rec.start_time);      // shows up in the history at once, as "waiting"
  }
  vibes_short_pulse();
  uint32_t ms = s_cur_rec.nblocks * 60;
  set_status(L("Gespeichert: %lu.%lu s%s%s", "Saved: %lu.%lu s%s%s"), (unsigned long)(ms / 1000), (unsigned long)((ms / 100) % 10),
             why ? "\n" : "", why ? why : "");
  // There is no background app: the watch can only send while this app is open, so send at once.
  if (s_cur_rec.nblocks > 0) app_timer_register(AUTO_SEND_MS, auto_sync_cb, NULL);
}

static void cancel_timers(void);

static void start_recording(void) {
  if (s_wipe) { set_status(L("Lösche – bitte warten", "Deleting – please wait")); return; }
  if (pending_blocks() >= capacity_blocks()) { set_status(L("Speicher voll – erst senden (UP)", "Storage full – send first (UP)")); return; }
  // Sending or waiting for the text must not block a new note: break off, the audio stays on the watch and is
  // sent again later, from the start (the service recognises the same recording, so nothing is done twice).
  // A delivered recording that is still being deleted can go on being deleted while we record.
  if (s_sync_active) {
    cancel_timers();
    s_sync_active = false;
    s_waiting_done = false;
    s_asking = false;
  }
  s_cur_id = s_meta.next_rec;
  s_cur_rec = (Rec){ .first_block = next_free_block(), .nblocks = 0, .start_time = (uint32_t)time(NULL) };
  s_enc = (AdpcmState){ 0, 0 };
  s_pcm8_n = 0;
  s_stop_pending = false;
  // Write the rec record first, then the meta that points at it, so a crash never
  // leaves a dangling reference.
  rec_save(s_cur_id, &s_cur_rec);
  s_meta.next_rec++;
  meta_save();
  s_recording = true;
  MicCaptureStartResult r = mic_capture_start(
      (MicCaptureHandlers){ .data = capture_data, .stopped = capture_stopped }, NULL);
  if (r != MicCaptureStartOk) {
    s_recording = false;
    persist_delete(KEY_REC(s_cur_id));
    s_meta.next_rec--;
    meta_save();
    switch (r) {
      case MicCaptureStartErrPermissionDenied: set_status(L("Mikro in der Pebble-App erlauben", "Allow the microphone in the Pebble app")); break;
      case MicCaptureStartErrBusy: set_status(L("Mikro belegt", "Microphone busy")); break;
      case MicCaptureStartErrNotForeground: set_status(L("App nicht im Vordergrund", "App not in the foreground")); break;
      case MicCaptureStartErrNoMemory: set_status(L("Zu wenig RAM", "Not enough RAM")); break;
      default: set_status(L("Mikro-Fehler %d", "Microphone error %d"), (int)r); break;
    }
    return;
  }
  vibes_short_pulse();
  rec_ui_tick(NULL);
}

// ------------------------------------------------------------------ delete ---
static void sync_next_record(void);
static void sync_finish(void);

static void begin_delete(uint32_t id) {
  Rec r;
  s_del_id = id;
  if (rec_load(id, &r)) {
    s_del_block = r.first_block;
    s_del_end = r.first_block + r.nblocks;
  } else {
    s_del_block = s_del_end = 0;
  }
  s_deleting = true;
}

static void del_tick(void *ctx) {
  for (int i = 0; i < DEL_PER_TICK && s_del_block < s_del_end; i++) persist_delete(KEY_BLK(s_del_block++));
  if (s_del_block < s_del_end) {
    app_timer_register(5, del_tick, NULL);
    return;
  }
  persist_delete(KEY_REC(s_del_id));
  persist_delete(KEY_ACC(s_del_id));
  if (s_meta.first_rec == s_del_id) s_meta.first_rec++;
  meta_save();
  s_deleting = false;
  if (s_wipe) {
    if (s_meta.first_rec < s_meta.next_rec) {
      begin_delete(s_meta.first_rec);
      app_timer_register(5, del_tick, NULL);
    } else {
      s_wipe = false;
      set_status(L("Alles gelöscht", "All deleted"));
    }
    return;
  }
  if (s_sync_active) sync_next_record();
}

static void start_delete_ticks(void) { app_timer_register(5, del_tick, NULL); }

// -------------------------------------------------------------------- sync ---
static void cancel_timers(void) {
  if (s_done_timer) { app_timer_cancel(s_done_timer); s_done_timer = NULL; }
}

static void retry_cb(void *ctx);

static void schedule_retry(void) {
  if (s_retry_timer) app_timer_cancel(s_retry_timer);
  s_retry_timer = app_timer_register(RETRY_MS, retry_cb, NULL);
}

static void sync_start(void);

static void retry_cb(void *ctx) {
  s_retry_timer = NULL;
  if (!s_recording && !s_sync_active && !s_deleting && s_meta.first_rec < s_meta.next_rec) sync_start();
}

static void sync_fail(const char *why) {
  cancel_timers();
  s_sync_active = false;
  s_waiting_done = false;
  s_asking = false;
  vibes_double_pulse();
  set_status(L("Senden fehlgeschlagen:\n%s\n(neuer Versuch in 30 s)", "Sending failed:\n%s\n(retry in 30 s)"), why);
  light_hold(30000);                                          // read the reason
  schedule_retry();
}

static void done_timeout(void *ctx);

// Once a second while waiting: refresh the "last answer ago" line.
static void wait_tick_cb(void *ctx) {
  s_wait_tick = NULL;
  if (!(s_sync_active && s_waiting_done)) return;
  ui_refresh();
  s_wait_tick = app_timer_register(1000, wait_tick_cb, NULL);
}

// The phone has everything it needs from us (or we asked it): now we only wait for its word.
static void await_phone(void) {
  s_waiting_done = true;
  s_phone_seen = time(NULL);
  if (!s_wait_tick) s_wait_tick = app_timer_register(1000, wait_tick_cb, NULL);
  if (s_done_timer) app_timer_cancel(s_done_timer);
  if (s_phase[0]) {
    set_status("%s", s_phase);
    light_hold(20000);                                       // station and, once there, the text
    s_done_timer = app_timer_register(TEXT_TIMEOUT_MS, done_timeout, NULL);
  } else if (s_got_wait) {
    set_status(L("Aufnahme ist beim\nTelefon. Warte auf\nText vom Telefon…", "Recording is on the\nphone. Waiting for\nthe text…"));
    s_done_timer = app_timer_register(TEXT_TIMEOUT_MS, done_timeout, NULL);
  } else {
    set_status(L("Aufnahme ans Telefon\ngesendet. Warte auf\nAntwort vom Telefon…", "Recording sent to the\nphone. Waiting for\nthe phone…"));
    s_done_timer = app_timer_register(DONE_TIMEOUT_MS, done_timeout, NULL);
  }
}

static void send_next(void) {
  if (s_sync_seq >= s_sync_rec.nblocks) {
    await_phone();                                 // everything delivered
    return;
  }
  uint32_t n = s_sync_rec.nblocks - s_sync_seq;
  if (n > BLOCKS_PER_MSG) n = BLOCKS_PER_MSG;
  for (uint32_t i = 0; i < n; i++) {
    if (persist_read_data(KEY_BLK(s_sync_rec.first_block + s_sync_seq + i), s_tx + i * BLOCK_SIZE, BLOCK_SIZE) != BLOCK_SIZE) {
      sync_fail("Speicherfehler");
      return;
    }
  }
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) { sync_fail(L("Telefon nicht erreichbar", "Phone not reachable")); return; }
  dict_write_int32(it, MESSAGE_KEY_TYPE, MSG_DATA);
  dict_write_int32(it, MESSAGE_KEY_REC, (int32_t)s_sync_id);
  dict_write_int32(it, MESSAGE_KEY_SEQ, (int32_t)s_sync_seq);
  dict_write_int32(it, MESSAGE_KEY_TOTAL, (int32_t)s_sync_rec.nblocks);
  dict_write_int32(it, MESSAGE_KEY_TS, (int32_t)s_sync_rec.start_time);
  dict_write_data(it, MESSAGE_KEY_DATA, s_tx, (uint16_t)(n * BLOCK_SIZE));
  dict_write_end(it);
  s_msg_blocks = n;
  if (app_message_outbox_send() != APP_MSG_OK) sync_fail(L("Senden nicht möglich", "Cannot send"));
  else s_outbox_busy = true;
}

static void done_timeout(void *ctx) {
  s_done_timer = NULL;
  if (s_sync_active && s_waiting_done) sync_fail(s_asking ? L("Telefon antwortet nicht\n(Pebble-App offen?)", "Phone not answering\n(Pebble app open?)") : L("Keine Antwort vom Telefon\n(Pebble-App offen?)", "No answer from the phone\n(Pebble app open?)"));
}

// The phone accepted this recording earlier: ask for its state instead of sending the audio again.
static void ask_phone(void) {
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) { sync_fail(L("Telefon nicht erreichbar", "Phone not reachable")); return; }
  dict_write_int32(it, MESSAGE_KEY_TYPE, MSG_ASK);
  dict_write_int32(it, MESSAGE_KEY_REC, (int32_t)s_sync_id);
  dict_write_int32(it, MESSAGE_KEY_TS, (int32_t)s_sync_rec.start_time);
  dict_write_end(it);
  s_asking = true;
  s_msg_blocks = 0;
  s_waiting_done = true;
  set_status(L("Aufnahme liegt beim\nTelefon. Frage nach…", "Recording is on the\nphone. Asking…"));
  if (s_done_timer) app_timer_cancel(s_done_timer);
  s_done_timer = app_timer_register(DONE_TIMEOUT_MS, done_timeout, NULL);
  if (app_message_outbox_send() != APP_MSG_OK) sync_fail(L("Senden nicht möglich", "Cannot send"));
  else s_outbox_busy = true;
}

static void sync_next_record(void) {
  if (s_meta.first_rec >= s_meta.next_rec) { sync_finish(); return; }
  s_sync_id = s_meta.first_rec;
  if (!rec_load(s_sync_id, &s_sync_rec) || s_sync_rec.nblocks == 0) {
    // Broken/empty record: drop it and move on.
    begin_delete(s_sync_id);
    start_delete_ticks();
    return;
  }
  s_sync_seq = 0;
  s_waiting_done = false;
  s_asking = false;
  s_got_wait = false;
  s_phase[0] = 0;
  s_dest[0] = 0;
  if (persist_exists(KEY_ACC(s_sync_id))) { ask_phone(); return; }   // the phone has it: do not send it again
  send_next();
}

static void sync_finish(void) {
  int64_t ms = now_ms() - s_sync_t0_ms;
  s_sync_active = false;
  cancel_timers();
  vibes_short_pulse();
  APP_LOG(APP_LOG_LEVEL_INFO, "SYNC DONE recs=%lu bytes=%lu ms=%ld", (unsigned long)s_sync_count,
          (unsigned long)s_sync_bytes, (long)ms);
  if (s_last_text[0]) {
    set_status("%s", s_last_text);                 // the text that came back
    light_hold(40000);
    return;
  }
  set_status(L("Gesendet: %lu Aufn.\n%lu KB in %lu.%lu s", "Sent: %lu rec.\n%lu KB in %lu.%lu s"),
             (unsigned long)s_sync_count, (unsigned long)(s_sync_bytes / 1024),
             (unsigned long)(ms / 1000), (unsigned long)((ms / 100) % 10));
}

static void sync_start(void) {
  if (s_quick_pending || s_recording || s_sync_active || s_deleting) return;
  if (s_meta.first_rec >= s_meta.next_rec) { set_status(L("Nichts zu senden", "Nothing to send")); return; }
  // The last message of a broken off transfer is still under way: try again in a moment.
  if (s_outbox_busy) { app_timer_register(AUTO_SEND_MS, auto_sync_cb, NULL); return; }
  s_sync_active = true;
  s_sync_count = 0;
  s_sync_bytes = 0;
  s_last_text[0] = 0;
  s_sync_t0_ms = now_ms();
  set_status(L("Sende ans Telefon…", "Sending to the phone…"));
  sync_next_record();
}

// --------------------------------------------------------------- AppMessage --
static void outbox_sent(DictionaryIterator *it, void *ctx) {
  s_outbox_busy = false;
  if (!s_sync_active || s_asking) return;          // the question to the phone carries no audio
  s_sync_seq += s_msg_blocks;
  s_sync_bytes += s_msg_blocks * BLOCK_SIZE;
  if (s_sync_seq < s_sync_rec.nblocks) {
    set_status(L("Sende ans Telefon %lu/%lu\n(%lu%%)\n%s", "Sending to the phone %lu/%lu\n(%lu%%)\n%s"), (unsigned long)(s_sync_id - s_meta.first_rec + 1),
               (unsigned long)(s_meta.next_rec - s_meta.first_rec),
               (unsigned long)(s_sync_seq * 100 / s_sync_rec.nblocks), s_dest);
    send_next();
  } else {
    await_phone();
  }
}

static void outbox_failed(DictionaryIterator *it, AppMessageResult reason, void *ctx) {
  s_outbox_busy = false;
  if (s_sync_active) sync_fail(L("Übertragung abgebrochen", "Transfer aborted"));
}

static void auto_sync_cb(void *ctx) { sync_start(); }

// Whenever the app is open and something is waiting, try to send it: on start, after each recording, when
// the Bluetooth link comes back, after a failure (retry_cb) and as a safety net every WATCH_MS.
static void watch_cb(void *ctx) {
  app_timer_register(WATCH_MS, watch_cb, NULL);
  if (!s_recording && !s_sync_active && !s_deleting && s_meta.first_rec < s_meta.next_rec) sync_start();
}

static void phone_connection_cb(bool connected) {
  if (connected && !s_recording && !s_sync_active && !s_deleting && s_meta.first_rec < s_meta.next_rec) {
    app_timer_register(1500, auto_sync_cb, NULL);   // give the phone side a moment to come up
  }
}

static void inbox_received(DictionaryIterator *it, void *ctx) {
  Tuple *t = dict_find(it, MESSAGE_KEY_TYPE);
  if (!t) return;
  s_phone_seen = time(NULL);                       // any message proves the phone side is alive
  switch (t->value->int32) {
    case MSG_READY:
      if (!s_sync_active && !s_recording && s_meta.first_rec < s_meta.next_rec) {
        app_timer_register(500, auto_sync_cb, NULL);
      }
      break;
    case MSG_DONE: {
      Tuple *r = dict_find(it, MESSAGE_KEY_REC);
      if (!s_sync_active || !s_waiting_done || !r || (uint32_t)r->value->int32 != s_sync_id) break;
      cancel_timers();
      s_waiting_done = false;
      s_asking = false;
      s_sync_count++;
      Tuple *tx = dict_find(it, MESSAGE_KEY_INFO);
      snprintf(s_last_text, sizeof(s_last_text), "%s", (tx && tx->type == TUPLE_CSTRING) ? tx->value->cstring : "");
      begin_delete(s_sync_id);
      start_delete_ticks();
      break;
    }
    case MSG_WAIT: {
      Tuple *r = dict_find(it, MESSAGE_KEY_REC);
      if (!s_sync_active || !r || (uint32_t)r->value->int32 != s_sync_id) break;
      s_got_wait = true;
      persist_write_bool(KEY_ACC(s_sync_id), true);    // from now on: ask for the text, never send this audio again
      if (s_waiting_done) await_phone();
      break;
    }
    case MSG_CONFIG: {
      Tuple *m = dict_find(it, MESSAGE_KEY_REC), *q = dict_find(it, MESSAGE_KEY_SEQ);
      if (!m) break;
      int secs = m->value->int32;
      if (secs < 5) secs = 5;
      if (secs > 120) secs = 120;
      s_cfg.max_secs = (uint16_t)secs;
      s_cfg.quick = (q && q->value->int32) ? 1 : 0;
      persist_write_data(KEY_CFG, &s_cfg, sizeof(s_cfg));
      break;
    }
    case MSG_DEST: {
      Tuple *r = dict_find(it, MESSAGE_KEY_REC), *i = dict_find(it, MESSAGE_KEY_INFO);
      if (!s_sync_active || !r || !i || (uint32_t)r->value->int32 != s_sync_id) break;
      snprintf(s_dest, sizeof(s_dest), "%s", i->value->cstring);
      break;
    }
    case MSG_STATE: {
      Tuple *r = dict_find(it, MESSAGE_KEY_REC), *i = dict_find(it, MESSAGE_KEY_INFO);
      if (!s_sync_active || !r || !i || (uint32_t)r->value->int32 != s_sync_id) break;
      snprintf(s_phase, sizeof(s_phase), "%s", i->value->cstring);
      if (s_waiting_done) await_phone();             // shows it and re-arms the timeout: the phone is alive
      break;
    }
    case MSG_HIST: {
      Tuple *r = dict_find(it, MESSAGE_KEY_REC), *o = dict_find(it, MESSAGE_KEY_SEQ);
      if (!r || !o) break;
      Tuple *tt = dict_find(it, MESSAGE_KEY_TS), *tot = dict_find(it, MESSAGE_KEY_TOTAL), *i = dict_find(it, MESSAGE_KEY_INFO);
      uint32_t id = (uint32_t)r->value->int32, ts = tt ? (uint32_t)tt->value->int32 : 0;
      int32_t op = o->value->int32, v = tot ? tot->value->int32 : 0;
      if (op >= 0 && op < NTARGETS) hist_target(id, ts, (int)op, (unsigned)v & 3u, ((unsigned)v >> 2) & 0xFFFFu);
      else if (op == 5 && i && i->type == TUPLE_CSTRING) hist_text(id, ts, i->value->cstring);
      else if (op == 6) hist_plan(id, ts, (unsigned)v);
      else if (op == 7) hist_clear();
      hist_refresh();
      break;
    }
    case MSG_NEED: {
      Tuple *r = dict_find(it, MESSAGE_KEY_REC);
      if (!s_sync_active || !s_asking || !r || (uint32_t)r->value->int32 != s_sync_id) break;
      persist_delete(KEY_ACC(s_sync_id));
      s_asking = false;
      s_got_wait = false;
      s_waiting_done = false;
      if (s_done_timer) { app_timer_cancel(s_done_timer); s_done_timer = NULL; }
      s_sync_seq = 0;
      set_status(L("Telefon kennt die\nAufnahme nicht.\nSende erneut…", "Phone does not know\nthe recording.\nSending again…"));
      send_next();
      break;
    }
    case MSG_FAIL: {
      Tuple *i = dict_find(it, MESSAGE_KEY_INFO);
      if (s_sync_active) sync_fail(i ? i->value->cstring : L("Upload fehlgeschlagen", "Upload failed"));
      break;
    }
  }
}

// ------------------------------------------------------------ history UI -----
typedef struct { Hist h; char snip[40]; } HistRow;
static HistRow s_rows[HIST_N];
static int s_nrows;
static Window *s_hist_win, *s_hd_win;
static MenuLayer *s_hist_menu;
static ScrollLayer *s_hd_scroll;
static TextLayer *s_hd_text, *s_hd_stat;
static char s_hd_txt[HIST_TEXT + 8], s_hd_st[400];
static uint32_t s_hd_id;

static void hist_time_str(uint32_t ts, bool with_date, char *out, size_t cap) {
  time_t t = (time_t)ts;
  struct tm *tm = localtime(&t);
  bool h24 = clock_is_24h_style();
  strftime(out, cap, with_date ? (h24 ? "%d.%m. %H:%M" : "%d.%m. %I:%M%p") : (h24 ? "%H:%M" : "%I:%M%p"), tm);
}

static void hist_detail_str(unsigned d, char *out, size_t cap) {
  const char *w = "";
  if (d >= 100 && d <= 599) { snprintf(out, cap, "HTTP %u", d); return; }
  switch (d) {
    case 0: break;
    case 1001: w = L("Netzwerkfehler", "Network error"); break;
    case 1002: w = L("Zeitüberschreitung", "Timeout"); break;
    case 1003: w = L("keine Berechtigung", "no permission"); break;
    case 1004: w = L("nicht verfügbar", "not available"); break;
    case 1005: w = L("keine Antwort", "no reply"); break;
    default: w = L("Fehler", "Error"); break;
  }
  snprintf(out, cap, "%s", w);
}

// The saved recordings, newest first, with the start of the text for the list.
static void hist_collect(void) {
  s_nrows = 0;
  for (uint32_t sl = 0; sl < HIST_N; sl++) {
    HistRow *r = &s_rows[s_nrows];
    if (persist_read_data(KEY_HIST(sl), &r->h, sizeof(r->h)) != (int)sizeof(r->h) || r->h.id % HIST_N != sl) continue;
    r->snip[0] = 0;
    if (r->h.tlen) {
      int n = persist_read_data(KEY_HISTTXT(sl, 0), r->snip, sizeof(r->snip) - 1);
      if (n < 0) n = 0;
      r->snip[n] = 0;
      for (int i = 0; i < n; i++) if (r->snip[i] == '\n') r->snip[i] = ' ';
      if (r->h.tlen > n) {                                       // cut short: drop a character that was split
        int i = n;
        while (i > 0 && ((uint8_t)r->snip[i - 1] & 0xC0) == 0x80) i--;
        if (i > 0 && ((uint8_t)r->snip[i - 1] & 0xC0) == 0xC0) i--;
        r->snip[i] = 0;
      }
    }
    s_nrows++;
  }
  for (int i = 1; i < s_nrows; i++) {
    HistRow tmp = s_rows[i];
    int j = i - 1;
    while (j >= 0 && s_rows[j].h.id < tmp.h.id) { s_rows[j + 1] = s_rows[j]; j--; }
    s_rows[j + 1] = tmp;
  }
}

static const char *hist_marker(const Hist *h) {
  bool pend = false, any = false;
  for (int t = 0; t < NTARGETS; t++) {
    unsigned st = hs_get(h, t);
    if (st == HS_FAIL) return L("Fehler", "Error");
    if (st == HS_PEND) pend = true;
    if (st != HS_OFF) any = true;
  }
  return pend ? "..." : (any ? "OK" : "");
}

#if defined(PBL_ROUND)
static GTextAttributes *s_flow;                       // text follows the curve of the display instead of running into the corners
#define FLOW s_flow
#else
#define FLOW NULL
#endif

static uint16_t hist_num_rows(MenuLayer *m, uint16_t section, void *ctx) { return s_nrows ? (uint16_t)s_nrows : 1; }
static int16_t hist_cell_height(MenuLayer *m, MenuIndex *idx, void *ctx) { return 44; }

static void hist_draw_row(GContext *ctx, const Layer *cell, MenuIndex *idx, void *data) {
  GRect b = layer_get_bounds(cell);
  int inset = PBL_IF_ROUND_ELSE(16, 4);
  graphics_context_set_text_color(ctx, menu_cell_layer_is_highlighted(cell) ? GColorWhite : GColorBlack);
  if (!s_nrows) {
    graphics_draw_text(ctx, L("Noch keine Aufnahmen", "No recordings yet"), fonts_get_system_font(FONT_KEY_GOTHIC_18), GRect(inset, 10, b.size.w - 2 * inset, 24),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, FLOW);
    return;
  }
  const HistRow *r = &s_rows[idx->row];
  char when[24];
  hist_time_str(r->h.ts, true, when, sizeof(when));
  graphics_draw_text(ctx, when, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                     GRect(inset, 0, b.size.w - 2 * inset - 48, 22), GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, FLOW);
  graphics_draw_text(ctx, hist_marker(&r->h), fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD),
                     GRect(b.size.w - inset - 52, 4, 52, 18), GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, FLOW);
  graphics_draw_text(ctx, r->snip[0] ? r->snip : L("(kein Text)", "(no text)"), fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(inset, 22, b.size.w - 2 * inset, 18), GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, FLOW);
}

// Detail: the text first, below it one line per target (scroll down).
static void hd_build(const Hist *h) {
  s_hd_id = h->id;
  if (h->tlen) hist_read_text(h, s_hd_txt, sizeof(s_hd_txt));
  else snprintf(s_hd_txt, sizeof(s_hd_txt), "%s", hs_get(h, 0) == HS_OFF ? L("(nur Audio, kein Text)", "(audio only, no text)") : L("(noch kein Text)", "(no text yet)"));
  size_t n = 0, cap = sizeof(s_hd_st);
  char tm[24], dt[24];
  s_hd_st[0] = 0;
  hist_time_str(h->ts, true, tm, sizeof(tm));
  n += (size_t)snprintf(s_hd_st + n, cap - n, L("Aufgenommen %s\n", "Recorded %s\n"), tm);
  for (int t = 0; t < NTARGETS && n < cap; t++) {
    unsigned st = hs_get(h, t);
    if (st == HS_OFF) continue;
    if (st == HS_PEND) {
      n += (size_t)snprintf(s_hd_st + n, cap - n, L("%s: wartet…\n", "%s: waiting…\n"), target_name(t));
      continue;
    }
    hist_time_str(h->ts + (uint32_t)h->off5[t] * 5u, false, tm, sizeof(tm));
    hist_detail_str(h->det[t], dt, sizeof(dt));
    if (st == HS_OK) n += (size_t)snprintf(s_hd_st + n, cap - n, "%s: ok %s%s%s%s\n", target_name(t), tm, dt[0] ? " (" : "", dt, dt[0] ? ")" : "");
    else n += (size_t)snprintf(s_hd_st + n, cap - n, L("%s: FEHLER %s\n   %s\n", "%s: FAILED %s\n   %s\n"), target_name(t), tm, dt[0] ? dt : L("unbekannt", "unknown"));
    if (n >= cap) n = cap - 1;
  }
}

static void hd_layout(void) {
  if (!s_hd_win || !s_hd_scroll) return;
  GRect b = layer_get_bounds(window_get_root_layer(s_hd_win));
  int inset = PBL_IF_ROUND_ELSE(40, 4), top = PBL_IF_ROUND_ELSE(34, 2), w = b.size.w - 2 * inset;   // round: the chord is short at the top
  text_layer_set_text(s_hd_text, s_hd_txt);
  text_layer_set_text(s_hd_stat, s_hd_st);
  layer_set_frame(text_layer_get_layer(s_hd_text), GRect(inset, top, w, 2000));
  GSize a = text_layer_get_content_size(s_hd_text);
  layer_set_frame(text_layer_get_layer(s_hd_text), GRect(inset, top, w, a.h + 4));
  int y = top + a.h + 14;
  layer_set_frame(text_layer_get_layer(s_hd_stat), GRect(inset, y, w, 2000));
  GSize c = text_layer_get_content_size(s_hd_stat);
  layer_set_frame(text_layer_get_layer(s_hd_stat), GRect(inset, y, w, c.h + 4));
  scroll_layer_set_content_size(s_hd_scroll, GSize(b.size.w, y + c.h + PBL_IF_ROUND_ELSE(70, 16)));
}

static void hd_window_load(Window *w) {
  Layer *root = window_get_root_layer(w);
  s_hd_scroll = scroll_layer_create(layer_get_bounds(root));
  scroll_layer_set_click_config_onto_window(s_hd_scroll, w);
  s_hd_text = text_layer_create(GRectZero);
  text_layer_set_font(s_hd_text, fonts_get_system_font(FONT_KEY_GOTHIC_24));
  text_layer_set_overflow_mode(s_hd_text, GTextOverflowModeWordWrap);
  s_hd_stat = text_layer_create(GRectZero);
  text_layer_set_font(s_hd_stat, fonts_get_system_font(FONT_KEY_GOTHIC_18));
  text_layer_set_overflow_mode(s_hd_stat, GTextOverflowModeWordWrap);
  scroll_layer_add_child(s_hd_scroll, text_layer_get_layer(s_hd_text));
  scroll_layer_add_child(s_hd_scroll, text_layer_get_layer(s_hd_stat));
  layer_add_child(root, scroll_layer_get_layer(s_hd_scroll));
  hd_layout();
}

static void hd_window_unload(Window *w) {
  text_layer_destroy(s_hd_text);
  text_layer_destroy(s_hd_stat);
  scroll_layer_destroy(s_hd_scroll);
  s_hd_scroll = NULL;
}

static void hist_select(MenuLayer *m, MenuIndex *idx, void *ctx) {
  if (!s_nrows || idx->row >= s_nrows) return;
  hd_build(&s_rows[idx->row].h);
  if (!s_hd_win) s_hd_win = window_create();
  window_set_window_handlers(s_hd_win, (WindowHandlers){ .load = hd_window_load, .unload = hd_window_unload });
  window_stack_push(s_hd_win, true);
}

static void hist_window_load(Window *w) {
  Layer *root = window_get_root_layer(w);
  s_hist_menu = menu_layer_create(layer_get_bounds(root));
  menu_layer_set_callbacks(s_hist_menu, NULL, (MenuLayerCallbacks){
    .get_num_rows = hist_num_rows, .get_cell_height = hist_cell_height, .draw_row = hist_draw_row, .select_click = hist_select });
  menu_layer_set_click_config_onto_window(s_hist_menu, w);
#if defined(PBL_ROUND)
  menu_layer_set_center_focused(s_hist_menu, true);      // the rows at the edge of a round display are cut off
  s_flow = graphics_text_attributes_create();
  graphics_text_attributes_enable_screen_text_flow(s_flow, 8);
#endif
  layer_add_child(root, menu_layer_get_layer(s_hist_menu));
}

static void hist_window_unload(Window *w) {
  menu_layer_destroy(s_hist_menu);
  s_hist_menu = NULL;
#if defined(PBL_ROUND)
  graphics_text_attributes_destroy(s_flow);
  s_flow = NULL;
#endif
}

static void hist_refresh(void) {
  if (s_hist_win && s_hist_menu && window_stack_contains_window(s_hist_win)) {
    hist_collect();
    menu_layer_reload_data(s_hist_menu);
  }
  if (s_hd_win && s_hd_scroll && window_stack_contains_window(s_hd_win)) {
    Hist h;
    if (hist_read(s_hd_id, &h)) { hd_build(&h); hd_layout(); }
  }
}

static void hist_show(void) {
  hist_collect();
  if (!s_hist_win) {
    s_hist_win = window_create();
    window_set_window_handlers(s_hist_win, (WindowHandlers){ .load = hist_window_load, .unload = hist_window_unload });
  }
  window_stack_push(s_hist_win, true);
}

// ----------------------------------------------------------------- buttons ---
static void select_click(ClickRecognizerRef r, void *c) {
  if (s_recording) finish_recording(true, NULL);
  else start_recording();
}
static void up_click(ClickRecognizerRef r, void *c) { sync_start(); }
static void down_click(ClickRecognizerRef r, void *c) {
  if (s_recording || s_deleting) return;
  hist_show();
}
static void down_long(ClickRecognizerRef r, void *c) {
  if (s_recording || s_sync_active || s_deleting) return;
  if (s_meta.first_rec >= s_meta.next_rec) { set_status(L("Nichts zu löschen", "Nothing to delete")); return; }
  s_wipe = true;
  set_status(L("Lösche alles…", "Deleting all…"));
  begin_delete(s_meta.first_rec);
  start_delete_ticks();
}
static void click_config(void *c) {
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click);
  window_single_click_subscribe(BUTTON_ID_UP, up_click);
  window_single_click_subscribe(BUTTON_ID_DOWN, down_click);
  window_long_click_subscribe(BUTTON_ID_DOWN, 800, down_long, NULL);
}

// ------------------------------------------------------------- window/app ----
static TextLayer *make_text(Layer *root, GFont font, GTextAlignment align) {
  TextLayer *l = text_layer_create(GRectZero);
  text_layer_set_font(l, font);
  text_layer_set_text_alignment(l, align);
  text_layer_set_background_color(l, GColorClear);
  layer_add_child(root, text_layer_get_layer(l));
  return l;
}

static void window_load(Window *w) {
  Layer *root = window_get_root_layer(w);
  s_title_layer = make_text(root, fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD), GTextAlignmentCenter);
  s_status_layer = make_text(root, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD), GTextAlignmentCenter);
  s_info_layer = make_text(root, fonts_get_system_font(FONT_KEY_GOTHIC_18), GTextAlignmentCenter);
  text_layer_set_text(s_title_layer, "Wrist01");
  layout();
  strcpy(s_status, L("SELECT: Aufnahme\nUP: senden\nDOWN: Verlauf", "SELECT: record\nUP: send\nDOWN: history"));
  ui_refresh();
}

static void window_unload(Window *w) {
  text_layer_destroy(s_title_layer);
  text_layer_destroy(s_status_layer);
  text_layer_destroy(s_info_layer);
}

// Started with the Quick Launch button: the user wants to talk now, not to press SELECT first.
static void quick_rec_cb(void *ctx) {
  s_quick_pending = false;                         // from here on the recording itself keeps sync_start away
  if (!s_recording && !s_sync_active && !s_deleting) start_recording();
}

#ifdef HIST_DEMO
// Only for taking screenshots: three made-up entries.
static void hist_demo(void) {
  hist_clear();
  uint32_t now = (uint32_t)time(NULL);
  for (uint32_t i = 0; i < 3; i++) {
    uint32_t id = 200 + i, ts = now - (3 - i) * 1500;
    hist_new(id, ts);
    hist_plan(id, ts, 0x1f);
    hist_target(id, ts, 0, HS_OK, 0);
    hist_target(id, ts, 1, HS_OK, 0);
    hist_target(id, ts, 2, HS_OK, 0);
    hist_target(id, ts, 3, HS_OK, 201);
    if (i == 0) hist_target(id, ts, 4, HS_OK, 200);
    if (i == 1) hist_target(id, ts, 4, HS_FAIL, 1002);
  }
  hist_text(200, now - 4500, "Milch, Eier und Brot besorgen, danach Paket zur Post bringen.");
  hist_text(201, now - 3000, "Idee für die Wrist01-Seite: Link zum Appstore ganz oben und die Liste der unterstützten Uhren darunter, dazu ein Screenshot.");
  hist_text(202, now - 1500, "Termin mit Franz nächsten Dienstag um zehn.");
}
#endif

static void init(void) {
  const char *loc = i18n_get_system_locale();
  s_de = loc && loc[0] == 'd' && loc[1] == 'e';
  meta_load();
#ifdef HIST_DEMO
  hist_demo();
#endif
  cfg_load();
  s_quick_pending = (launch_reason() == APP_LAUNCH_QUICK_LAUNCH && s_cfg.quick);   // before any timer or message can start a sync
  app_message_register_inbox_received(inbox_received);
  app_message_register_outbox_sent(outbox_sent);
  app_message_register_outbox_failed(outbox_failed);
  // Inbox: stations and the returned text come from the phone (up to ~450 bytes); 128 would silently drop them.
  app_message_open(640, BLOCKS_PER_MSG * BLOCK_SIZE + 64);

  s_window = window_create();
  window_set_click_config_provider(s_window, click_config);
  window_set_window_handlers(s_window, (WindowHandlers){ .load = window_load, .unload = window_unload });
  window_stack_push(s_window, true);
  unobstructed_area_service_subscribe((UnobstructedAreaHandlers){ .did_change = unobstructed_did_change }, NULL);
  // Try to send leftovers shortly after start, in case the PKJS "ready" ping is missed.
  app_timer_register(4000, auto_sync_cb, NULL);
  app_timer_register(WATCH_MS, watch_cb, NULL);
  connection_service_subscribe((ConnectionHandlers){ .pebble_app_connection_handler = phone_connection_cb });
  if (launch_reason() == APP_LAUNCH_QUICK_LAUNCH && s_cfg.quick) app_timer_register(600, quick_rec_cb, NULL);
}

static void deinit(void) {
  connection_service_unsubscribe();
  if (s_recording) finish_recording(true, NULL);
  unobstructed_area_service_unsubscribe();
  if (s_light_timer) { app_timer_cancel(s_light_timer); s_light_timer = NULL; }
  light_enable(false);
  window_stack_pop_all(false);
  if (s_hist_win) window_destroy(s_hist_win);
  if (s_hd_win) window_destroy(s_hd_win);
  window_destroy(s_window);
}

int main(void) {
  init();
  app_event_loop();
  deinit();
}

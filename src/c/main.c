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
// Buttons: SELECT = start/stop recording, UP = send now, hold DOWN = delete all.

#include <pebble.h>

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
#define MSG_STATE  9   // phone -> watch: what the phone is doing with REC right now (INFO), e.g. "Nextcloud: lade hoch"
#define MSG_DEST  10   // phone -> watch: where REC is going (INFO), e.g. "an Transkription + Nextcloud"
#define MSG_CONFIG 11  // phone -> watch: settings (REC = longest recording in s, SEQ = 1: record at once on Quick Launch)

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
    snprintf(s_info, sizeof(s_info), "Offen: %lu Aufn., %lu KB\nLetzte Antwort: vor %ld:%02ld",
             (unsigned long)recs, (unsigned long)(blocks * BLOCK_SIZE / 1024), ago / 60, ago % 60);
  } else {
    snprintf(s_info, sizeof(s_info), "Offen: %lu Aufn., %lu KB\nFrei: ~%lu s",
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
        app_timer_register(0, deferred_stop, "Speicher voll/Fehler");
        return;
      }
    }
  }
  if (s_cur_rec.nblocks >= max_blocks()) {
    s_stop_pending = true;
    app_timer_register(0, deferred_stop, "Maximale Länge erreicht");
  } else if (pending_blocks() >= capacity_blocks()) {
    s_stop_pending = true;
    app_timer_register(0, deferred_stop, "Speicher voll");
  }
}

static void capture_stopped(MicCaptureStopReason reason, void *ctx) {
  // Called only when the system ended capture (focus lost, dictation, permission).
  if (s_recording) finish_recording(false, "Mikrofon unterbrochen");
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
  }
  vibes_short_pulse();
  uint32_t ms = s_cur_rec.nblocks * 60;
  set_status("Gespeichert: %lu.%lu s%s%s", (unsigned long)(ms / 1000), (unsigned long)((ms / 100) % 10),
             why ? "\n" : "", why ? why : "");
  // There is no background app: the watch can only send while this app is open, so send at once.
  if (s_cur_rec.nblocks > 0) app_timer_register(AUTO_SEND_MS, auto_sync_cb, NULL);
}

static void cancel_timers(void);

static void start_recording(void) {
  // Waiting for the text must not block a new note: stop waiting, the audio stays and is sent
  // again later (the service recognises the same recording, so nothing is done twice).
  if (s_sync_active && s_waiting_done && !s_deleting) {
    cancel_timers();
    s_sync_active = false;
    s_waiting_done = false;
  }
  if (s_sync_active || s_deleting) { set_status("Sync läuft – bitte warten"); return; }
  if (pending_blocks() >= capacity_blocks()) { set_status("Speicher voll – erst senden (UP)"); return; }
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
      case MicCaptureStartErrPermissionDenied: set_status("Mikro in der Pebble-App erlauben"); break;
      case MicCaptureStartErrBusy: set_status("Mikro belegt"); break;
      case MicCaptureStartErrNotForeground: set_status("App nicht im Vordergrund"); break;
      case MicCaptureStartErrNoMemory: set_status("Zu wenig RAM"); break;
      default: set_status("Mikro-Fehler %d", (int)r); break;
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
      set_status("Alles gelöscht");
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
  set_status("Senden fehlgeschlagen:\n%s\n(neuer Versuch in 30 s)", why);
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
    set_status("Aufnahme ist beim\nTelefon. Warte auf\nText vom Telefon…");
    s_done_timer = app_timer_register(TEXT_TIMEOUT_MS, done_timeout, NULL);
  } else {
    set_status("Aufnahme ans Telefon\ngesendet. Warte auf\nAntwort vom Telefon…");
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
  if (app_message_outbox_begin(&it) != APP_MSG_OK) { sync_fail("Telefon nicht erreichbar"); return; }
  dict_write_int32(it, MESSAGE_KEY_TYPE, MSG_DATA);
  dict_write_int32(it, MESSAGE_KEY_REC, (int32_t)s_sync_id);
  dict_write_int32(it, MESSAGE_KEY_SEQ, (int32_t)s_sync_seq);
  dict_write_int32(it, MESSAGE_KEY_TOTAL, (int32_t)s_sync_rec.nblocks);
  dict_write_int32(it, MESSAGE_KEY_TS, (int32_t)s_sync_rec.start_time);
  dict_write_data(it, MESSAGE_KEY_DATA, s_tx, (uint16_t)(n * BLOCK_SIZE));
  dict_write_end(it);
  s_msg_blocks = n;
  if (app_message_outbox_send() != APP_MSG_OK) sync_fail("Senden nicht möglich");
}

static void done_timeout(void *ctx) {
  s_done_timer = NULL;
  if (s_sync_active && s_waiting_done) sync_fail(s_asking ? "Telefon antwortet nicht\n(Pebble-App offen?)" : "Keine Antwort vom Telefon\n(Pebble-App offen?)");
}

// The phone accepted this recording earlier: ask for its state instead of sending the audio again.
static void ask_phone(void) {
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) { sync_fail("Telefon nicht erreichbar"); return; }
  dict_write_int32(it, MESSAGE_KEY_TYPE, MSG_ASK);
  dict_write_int32(it, MESSAGE_KEY_REC, (int32_t)s_sync_id);
  dict_write_int32(it, MESSAGE_KEY_TS, (int32_t)s_sync_rec.start_time);
  dict_write_end(it);
  s_asking = true;
  s_msg_blocks = 0;
  s_waiting_done = true;
  set_status("Aufnahme liegt beim\nTelefon. Frage nach…");
  if (s_done_timer) app_timer_cancel(s_done_timer);
  s_done_timer = app_timer_register(DONE_TIMEOUT_MS, done_timeout, NULL);
  if (app_message_outbox_send() != APP_MSG_OK) sync_fail("Senden nicht möglich");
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
  set_status("Gesendet: %lu Aufn.\n%lu KB in %lu.%lu s",
             (unsigned long)s_sync_count, (unsigned long)(s_sync_bytes / 1024),
             (unsigned long)(ms / 1000), (unsigned long)((ms / 100) % 10));
}

static void sync_start(void) {
  if (s_quick_pending || s_recording || s_sync_active || s_deleting) return;
  if (s_meta.first_rec >= s_meta.next_rec) { set_status("Nichts zu senden"); return; }
  s_sync_active = true;
  s_sync_count = 0;
  s_sync_bytes = 0;
  s_last_text[0] = 0;
  s_sync_t0_ms = now_ms();
  set_status("Sende ans Telefon…");
  sync_next_record();
}

// --------------------------------------------------------------- AppMessage --
static void outbox_sent(DictionaryIterator *it, void *ctx) {
  if (!s_sync_active || s_asking) return;          // the question to the phone carries no audio
  s_sync_seq += s_msg_blocks;
  s_sync_bytes += s_msg_blocks * BLOCK_SIZE;
  if (s_sync_seq < s_sync_rec.nblocks) {
    set_status("Sende ans Telefon %lu/%lu\n(%lu%%)\n%s", (unsigned long)(s_sync_id - s_meta.first_rec + 1),
               (unsigned long)(s_meta.next_rec - s_meta.first_rec),
               (unsigned long)(s_sync_seq * 100 / s_sync_rec.nblocks), s_dest);
    send_next();
  } else {
    await_phone();
  }
}

static void outbox_failed(DictionaryIterator *it, AppMessageResult reason, void *ctx) {
  if (s_sync_active) sync_fail("Übertragung abgebrochen");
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
    case MSG_NEED: {
      Tuple *r = dict_find(it, MESSAGE_KEY_REC);
      if (!s_sync_active || !s_asking || !r || (uint32_t)r->value->int32 != s_sync_id) break;
      persist_delete(KEY_ACC(s_sync_id));
      s_asking = false;
      s_got_wait = false;
      s_waiting_done = false;
      if (s_done_timer) { app_timer_cancel(s_done_timer); s_done_timer = NULL; }
      s_sync_seq = 0;
      set_status("Telefon kennt die\nAufnahme nicht.\nSende erneut…");
      send_next();
      break;
    }
    case MSG_FAIL: {
      Tuple *i = dict_find(it, MESSAGE_KEY_INFO);
      if (s_sync_active) sync_fail(i ? i->value->cstring : "Upload fehlgeschlagen");
      break;
    }
  }
}

// ----------------------------------------------------------------- buttons ---
static void select_click(ClickRecognizerRef r, void *c) {
  if (s_recording) finish_recording(true, NULL);
  else start_recording();
}
static void up_click(ClickRecognizerRef r, void *c) { sync_start(); }
static void down_long(ClickRecognizerRef r, void *c) {
  if (s_recording || s_sync_active || s_deleting) return;
  if (s_meta.first_rec >= s_meta.next_rec) { set_status("Nichts zu löschen"); return; }
  s_wipe = true;
  set_status("Lösche alles…");
  begin_delete(s_meta.first_rec);
  start_delete_ticks();
}
static void click_config(void *c) {
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click);
  window_single_click_subscribe(BUTTON_ID_UP, up_click);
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
  // Which build is this? Day of the month and time of the build ("Wrist01 15. 18:40"), taken from the compiler.
  static char s_title[24];
  snprintf(s_title, sizeof(s_title), "Wrist01 %.2s. %.5s", __DATE__ + 4, __TIME__);
  text_layer_set_text(s_title_layer, s_title);
  layout();
  strcpy(s_status, "SELECT: Aufnahme\nUP: senden");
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

static void init(void) {
  meta_load();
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
  window_destroy(s_window);
}

int main(void) {
  init();
  app_event_loop();
  deinit();
}

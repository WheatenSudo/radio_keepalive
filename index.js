'use strict';

/*
 * Radio Keepalive - Volumio plugin
 *
 * Problem: when the internet blips, MPD gives up on the radio stream and
 * Volumio ends up in "stop" and never retries.
 *
 * Approach:
 *  1. Poll Volumio's state once a second and remember the last web radio that was playing.
 *  2. Watch for play -> stop/pause transitions. We wrap the core commandRouter's
 *     stop/pause/toggle/clear-queue methods so we know when the *user* (UI, API,
 *     buttons, sleep timer...) caused a stop. A stop with no such command = a drop.
 *  3. After a drop, wait until the internet is reachable (TCP probe), then resume with
 *     exponential backoff: first volumioPlay(), then replaceAndPlay() of the saved item.
 *  4. Optional stall watchdog: MPD says "play" but "elapsed" is frozen -> restart stream.
 */

var net = require('net');
var fs = require('fs');
var path = require('path');

// Plugins live in /data/plugins and can't see Volumio's own node_modules,
// so fall back to the copies shipped with Volumio core.
function loadModule(name) {
  try { return require(name); } catch (e) { /* try core copy */ }
  return require('/volumio/node_modules/' + name);
}
var libQ = loadModule('kew');
var VConf = loadModule('v-conf');

module.exports = ControllerRadioKeepalive;

var LOG = '[radio_keepalive] ';
var INTENT_WINDOW_MS = 4000;   // a user stop/pause this recent explains a state change
var STABLE_PLAY_MS = 15000;    // playing this long = recovery succeeded
var MAX_BACKOFF_MS = 60000;
var MPD_HOST = '127.0.0.1';
var MPD_PORT = 6600;

var INTENT_METHODS = ['volumioStop', 'volumioPause', 'volumioToggle',
  'volumioClearQueue', 'volumioRemoveQueueItem'];

var DEFAULTS = {
  enabled: true,
  check_host: '',   // empty = probe the radio stream's own server
  check_port: 443,
  check_interval: 5,
  retry_delay: 5,
  max_attempts: 60,
  stall_watchdog: false,
  stall_seconds: 30
};

function ControllerRadioKeepalive(context) {
  this.context = context;
  this.commandRouter = context.coreCommand;
  this.logger = context.logger;
  this.configManager = context.configManager;

  this.config = new VConf();
  this.stats = { drops: 0, resumes: 0, ignored: 0, stalls: 0, lastDropAt: 0, lastResumeAt: 0, lastStallAt: 0 };
  this.wrapped = {};
  this.timers = [];
  this.resetState();
}

ControllerRadioKeepalive.prototype.resetState = function () {
  this.active = false;
  this.online = true;
  this.checking = false;
  this.lastRadio = null;
  this.prevPlayingRadio = false;
  this.playingSince = 0;
  this.recovery = null;
  this.intentAt = 0;
  this.ignoreIntentUntil = 0;
  this.ignoreDropUntil = 0;
  this.mpdElapsed = null;
  this.mpdChangedAt = Date.now();
  this.mpdBusy = false;
  this.lagBase = null;
  this.lagEstimate = 0;
};

/* ---------- Volumio plugin lifecycle ---------- */

ControllerRadioKeepalive.prototype.onVolumioStart = function () {
  var configFile = this.commandRouter.pluginManager.getConfigurationFile(this.context, 'config.json');
  try {
    this.config.loadFile(configFile);
  } catch (e) {
    this.log('Could not load config, using defaults: ' + e);
  }
  // Migrate the old 1.0.0 default (1.1.1.1:443) to "use the radio's own server"
  if (this.cfg('check_host') === '1.1.1.1' && Number(this.cfg('check_port')) === 443) {
    this.config.set('check_host', '');
    if (typeof this.config.save === 'function') {
      try { this.config.save(); } catch (e) { /* autosave */ }
    }
  }
  this.loadStats();
  return libQ.resolve();
};

ControllerRadioKeepalive.prototype.onStart = function () {
  if (this.cfg('enabled')) {
    this.startMonitoring();
  }
  return libQ.resolve();
};

ControllerRadioKeepalive.prototype.onStop = function () {
  this.stopMonitoring();
  return libQ.resolve();
};

ControllerRadioKeepalive.prototype.onRestart = function () {};

ControllerRadioKeepalive.prototype.getConfigurationFiles = function () {
  return ['config.json'];
};

/* ---------- Config / UI ---------- */

// Look up a translated string for the current Volumio language, falling back to English.
ControllerRadioKeepalive.prototype.t = function (key) {
  var load = function (code) {
    try {
      return JSON.parse(fs.readFileSync(path.join(__dirname, 'i18n', 'strings_' + code + '.json'), 'utf8'));
    } catch (e) { return {}; }
  };
  var lang = 'en';
  try { lang = this.commandRouter.sharedVars.get('language_code') || 'en'; } catch (e) { /* default */ }
  var cur = load(lang);
  return cur[key] || load('en')[key] || key;
};

ControllerRadioKeepalive.prototype.cfg = function (key) {
  var v;
  try { v = this.config.get(key); } catch (e) { v = undefined; }
  return (v === undefined || v === null) ? DEFAULTS[key] : v;
};

ControllerRadioKeepalive.prototype.getUIConfig = function () {
  var self = this;
  var defer = libQ.defer();
  var lang = this.commandRouter.sharedVars.get('language_code');

  this.commandRouter.i18nJson(
    __dirname + '/i18n/strings_' + lang + '.json',
    __dirname + '/i18n/strings_en.json',
    __dirname + '/UIConfig.json')
    .then(function (uiconf) {
      uiconf.sections.forEach(function (sec) {
        if (sec.id === 'section_general') {
          sec.content.forEach(function (el) {
            if (el.id && DEFAULTS.hasOwnProperty(el.id)) el.value = self.cfg(el.id);
          });
        } else if (sec.id === 'section_status') {
          var rows = self.getStatus();
          var summary = [];
          sec.content.forEach(function (el) {
            if (el.id && rows.hasOwnProperty(el.id)) {
              el.value = rows[el.id];
              summary.push(el.label + ': ' + rows[el.id]);
            }
          });
          // Also as plain text, in case the UI does not render values of read-only fields
          sec.description = summary.join('  \u2022  ');
        }
      });
      defer.resolve(uiconf);
    })
    .fail(function () { defer.reject(new Error('Radio Keepalive: UI config failed')); });

  return defer.promise;
};

/* ---------- Persistent counters and event history (survive restarts / journal rotation) ---------- */

ControllerRadioKeepalive.prototype.dataDir = function () {
  try {
    return path.dirname(this.commandRouter.pluginManager.getConfigurationFile(this.context, 'config.json'));
  } catch (e) { return null; }
};

ControllerRadioKeepalive.prototype.loadStats = function () {
  var dir = this.dataDir();
  if (!dir) return;
  try {
    var saved = JSON.parse(fs.readFileSync(path.join(dir, 'stats.json'), 'utf8'));
    var stats = this.stats;
    Object.keys(stats).forEach(function (k) {
      if (typeof saved[k] === 'number') stats[k] = saved[k];
    });
  } catch (e) { /* first run or unreadable: start from zero */ }
  try {   // keep the history file small
    var file = path.join(dir, 'events.log');
    var lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > 300) fs.writeFileSync(file, lines.slice(-300).join('\n') + '\n');
  } catch (e) { /* no history yet */ }
};

// type: drop | resumed | stall | ignored | gaveup. Appends to events.log and saves counters.
ControllerRadioKeepalive.prototype.recordEvent = function (type, text) {
  var dir = this.dataDir();
  if (!dir) return;
  try {
    fs.appendFileSync(path.join(dir, 'events.log'),
      new Date().toISOString() + '\t' + type + '\t' + text + '\n');
    fs.writeFileSync(path.join(dir, 'stats.json'), JSON.stringify(this.stats));
  } catch (e) { /* never let bookkeeping break playback */ }
};

ControllerRadioKeepalive.prototype.getStatus = function () {
  var self = this;
  var t = function (k) { return self.t(k); };
  var now = Date.now();
  var dash = '\u2013';
  var st = null;
  try { st = this.commandRouter.volumioGetState(); } catch (e) { /* ignore */ }
  var playingRadio = !!(st && st.status === 'play' && this.isRadio(st));

  if (!this.active) {
    return { status_state: dash, status_network: dash, status_connected: dash,
             status_lag: dash, status_events: dash, status_lastdrop: dash, status_stalls: dash,
             status_last: dash, status_ignored: dash };
  }

  var state;
  if (this.recovery) {
    state = t('V_WAITING') + ' (' + t('V_ATTEMPT') + ' ' + this.recovery.attempts + ')';
  } else if (playingRadio) {
    state = t('V_PLAYING') + ': ' + (st.title || st.name || st.uri);
  } else {
    state = t('V_IDLE');
  }

  var host = '';
  try { host = this.getTargets()[0][0]; } catch (e) { /* ignore */ }

  var measuring = playingRadio && this.lagBase;
  return {
    status_state: state,
    status_network: (this.online ? t('V_REACHABLE') : t('V_UNREACHABLE')) + (host ? ' (' + host + ')' : ''),
    status_connected: measuring ? Math.round((now - this.lagBase.since) / 60000) + ' min' : dash,
    status_lag: measuring ? Math.round(this.lagEstimate) + ' s' : dash,
    status_events: this.stats.drops + ' / ' + this.stats.resumes,
    status_lastdrop: this.stats.lastDropAt ? new Date(this.stats.lastDropAt).toLocaleString() : t('V_NEVER'),
    status_stalls: this.stats.stalls ? this.stats.stalls + ' (' + new Date(this.stats.lastStallAt).toLocaleString() + ')' : '0',
    status_ignored: String(this.stats.ignored),
    status_last: this.stats.lastResumeAt ? new Date(this.stats.lastResumeAt).toLocaleString() : t('V_NEVER')
  };
};

// Re-sends the settings page so the status block shows current values.
ControllerRadioKeepalive.prototype.refreshStatus = function () {
  var cr = this.commandRouter;
  var self = this;
  try {
    var r = this.getStatus();
    var msg = [
      this.t('ROW_EVENTS') + ': ' + r.status_events,
      this.t('ROW_LASTDROP') + ': ' + r.status_lastdrop,
      this.t('ROW_STALLS') + ': ' + r.status_stalls,
      this.t('ROW_LAST') + ': ' + r.status_last,
      this.t('ROW_IGNORED') + ': ' + r.status_ignored
    ].join(' | ');
    cr.pushToastMessage('info', 'Radio Keepalive', msg);   // always works, even if the page can't be redrawn
  } catch (e) {
    this.log('Status toast failed: ' + e);
  }
  try {
    return cr.getUIConfigOnPlugin('miscellanea', 'radio_keepalive', {})
      .then(function (config) { cr.broadcastMessage('pushUiConfig', config); });
  } catch (e) {
    self.log('Status page refresh failed: ' + e);
    return libQ.resolve();
  }
};

ControllerRadioKeepalive.prototype.saveConfig = function (data) {
  var self = this;
  Object.keys(DEFAULTS).forEach(function (k) {
    if (!data || data[k] === undefined) return;
    var v = data[k];
    var def = DEFAULTS[k];
    if (typeof def === 'number') {
      v = parseInt(v, 10);
      if (isNaN(v)) v = def;
      v = Math.max(v, k === 'max_attempts' ? 0 : 1);
    } else if (typeof def === 'boolean') {
      v = (v === true || v === 'true');
    } else {
      v = String(v).trim() || def;
    }
    self.config.set(k, v);
  });
  if (typeof this.config.save === 'function') {
    try { this.config.save(); } catch (e) { /* autosave */ }
  }

  this.stopMonitoring();
  if (this.cfg('enabled')) this.startMonitoring();

  this.commandRouter.pushToastMessage('success', 'Radio Keepalive', this.t('TOAST_SAVED'));
  return libQ.resolve();
};

/* ---------- Monitoring control ---------- */

ControllerRadioKeepalive.prototype.startMonitoring = function () {
  if (this.active) return;
  this.resetState();
  this.active = true;
  this.wrapIntentMethods();

  var self = this;
  this.timers.push(setInterval(function () { self.safe(self.tick); }, 1000));
  this.timers.push(setInterval(function () { self.safe(self.checkConnectivity); },
    this.cfg('check_interval') * 1000));
  this.timers.push(setInterval(function () { self.safe(self.checkMpd); }, 3000));
  this.checkConnectivity();
  var ver = '';
  try { ver = ' v' + require('./package.json').version; } catch (e) { /* ignore */ }
  this.log('Monitoring started' + ver);
};

ControllerRadioKeepalive.prototype.stopMonitoring = function () {
  this.active = false;
  this.timers.forEach(function (t) { clearInterval(t); });
  this.timers = [];
  this.unwrapIntentMethods();
  this.recovery = null;
};

ControllerRadioKeepalive.prototype.safe = function (fn) {
  try { fn.call(this); } catch (e) { this.log('Error: ' + (e && e.stack || e)); }
};

/* ---------- Detect user intent (so we don't fight a real stop) ---------- */

ControllerRadioKeepalive.prototype.wrapIntentMethods = function () {
  var self = this;
  var cr = this.commandRouter;
  INTENT_METHODS.forEach(function (name) {
    if (typeof cr[name] !== 'function' || cr[name].__rkWrapped) return;
    var orig = cr[name];
    var wrapper = function () {
      if (self.active) self.markIntent(name);
      return orig.apply(cr, arguments);
    };
    wrapper.__rkWrapped = true;
    wrapper.__rkOrig = orig;
    cr[name] = wrapper;
    self.wrapped[name] = wrapper;
  });
};

ControllerRadioKeepalive.prototype.unwrapIntentMethods = function () {
  var cr = this.commandRouter;
  var self = this;
  Object.keys(this.wrapped).forEach(function (name) {
    // Only restore if nobody wrapped on top of us; otherwise our wrapper goes inert (active=false)
    if (cr[name] === self.wrapped[name]) cr[name] = self.wrapped[name].__rkOrig;
  });
  this.wrapped = {};
};

ControllerRadioKeepalive.prototype.markIntent = function (name) {
  var now = Date.now();
  if (now < this.ignoreIntentUntil) return; // triggered internally by our own resume attempt
  if (name === 'volumioToggle') {
    var st;
    try { st = this.commandRouter.volumioGetState(); } catch (e) { return; }
    if (!st || st.status !== 'play') return; // toggle to *start* playing isn't a stop
  }
  this.intentAt = now;
  this.intentName = name;
  if (this.recovery) {
    this.log('User action (' + name + ') - cancelling auto-resume');
    this.recovery = null;
    this.lastRadio = null;
  }
};

/* ---------- Main state loop ---------- */

ControllerRadioKeepalive.prototype.isRadio = function (state) {
  if (!state) return false;
  if (state.service === 'webradio') return true;
  var uri = state.uri || '';
  return /^https?:\/\//i.test(uri) && !(state.duration > 0);
};

ControllerRadioKeepalive.prototype.snapshot = function (state) {
  return {
    service: state.service,
    type: 'webradio',
    uri: state.uri,
    title: state.title || state.name || state.uri,
    name: state.name,
    albumart: state.albumart
  };
};

ControllerRadioKeepalive.prototype.tick = function () {
  var now = Date.now();
  var state = this.commandRouter.volumioGetState();
  if (!state) return;

  var radio = this.isRadio(state);
  var playing = state.status === 'play';

  if (playing && radio) {
    this.lastRadio = this.snapshot(state);
    if (!this.playingSince) this.playingSince = now;
    if (this.recovery && now - this.playingSince > STABLE_PLAY_MS) {
      this.log('Radio playing stably again after ' + this.recovery.attempts + ' attempt(s)');
      this.stats.resumes++;
      this.stats.lastResumeAt = now;
      this.recordEvent('resumed', 'playing stably after ' + this.recovery.attempts + ' attempt(s)');
      this.recovery = null;
    }
  } else {
    this.playingSince = 0;
  }

  if (playing && !radio) {          // user moved on to something else
    this.recovery = null;
    this.lastRadio = null;
  }

  var wasPlayingRadio = this.prevPlayingRadio;
  this.prevPlayingRadio = playing && radio;

  if (wasPlayingRadio && !playing && now >= this.ignoreDropUntil) {
    if (now - this.intentAt < INTENT_WINDOW_MS) {
      this.stats.ignored++;
      this.recordEvent('ignored', 'stop treated as user action (' + (this.intentName || '?') + ')');
      this.log('Radio stopped by user action (' + (this.intentName || '?') + ') - not resuming');
      this.recovery = null;
      this.lastRadio = null;
    } else {
      this.stats.drops++;
      this.stats.lastDropAt = now;
      this.recordEvent('drop', 'radio stopped unexpectedly (status: ' + state.status + ')');
      this.startRecovery('radio stopped unexpectedly (status: ' + state.status + ')');
    }
  }

  this.runRecovery(now, state);
};

/* ---------- Recovery ---------- */

ControllerRadioKeepalive.prototype.startRecovery = function (reason) {
  if (!this.lastRadio) return;
  if (!this.recovery) {
    this.recovery = { attempts: 0, nextAt: Date.now() + 2000, since: Date.now() };
    this.log('Drop detected: ' + reason + ' - will resume "' + this.lastRadio.title + '"');
  } else {
    this.log('Dropped again during recovery: ' + reason);
  }
};

ControllerRadioKeepalive.prototype.runRecovery = function (now, state) {
  var r = this.recovery;
  if (!r || !this.lastRadio) return;
  if (state.status === 'play') return;   // wait for it to prove stable, or drop again
  if (!this.online) return;              // wait for the internet to return
  if (now < r.nextAt) return;

  var max = this.cfg('max_attempts');
  r.attempts++;
  if (max > 0 && r.attempts > max) {
    this.log('Giving up after ' + max + ' attempts');
    this.recordEvent('gaveup', 'gave up after ' + max + ' attempts');
    this.commandRouter.pushToastMessage('warning', 'Radio Keepalive', this.t('TOAST_GAVE_UP'));
    this.recovery = null;
    return;
  }

  var delay = Math.min(this.cfg('retry_delay') * 1000 * Math.pow(2, r.attempts - 1), MAX_BACKOFF_MS);
  r.nextAt = now + delay;
  this.resume(r.attempts);
};

ControllerRadioKeepalive.prototype.resume = function (attempt) {
  var self = this;
  var cr = this.commandRouter;
  this.ignoreIntentUntil = Date.now() + 4000;   // core may call stop/clear internally right after our call
  this.log('Resume attempt ' + attempt + ': ' +
    (attempt === 1 ? 'volumioPlay()' : 'replaceAndPlay(' + this.lastRadio.uri + ')'));
  try {
    var p = (attempt === 1) ? cr.volumioPlay() : cr.replaceAndPlay(Object.assign({}, this.lastRadio));
    var onErr = function (e) { self.log('Resume attempt failed: ' + e); };
    if (p && typeof p.fail === 'function') p.fail(onErr);
    else if (p && typeof p.catch === 'function') p.catch(onErr);
  } catch (e) {
    this.log('Resume threw: ' + e);
  }
};

/* ---------- Connectivity ---------- */

ControllerRadioKeepalive.prototype.probe = function (host, port, timeoutMs) {
  return new Promise(function (resolve) {
    var done = false;
    var s = net.connect({ host: host, port: port });
    var fin = function (ok) {
      if (done) return;
      done = true;
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, function () { fin(false); });
    s.once('connect', function () { fin(true); });
    s.once('error', function () { fin(false); });
  });
};

// Which server to probe: a custom host if set, otherwise the radio stream's own server.
ControllerRadioKeepalive.prototype.getTargets = function () {
  var custom = String(this.cfg('check_host') || '').trim();
  if (custom) return [[custom, this.cfg('check_port')]];
  if (this.lastRadio && this.lastRadio.uri) {
    try {
      var u = new URL(this.lastRadio.uri);
      if (u.hostname) {
        return [[u.hostname, Number(u.port) || (u.protocol === 'https:' ? 443 : 80)]];
      }
    } catch (e) { /* not a URL, fall through */ }
  }
  return [['1.1.1.1', 443], ['8.8.8.8', 443]];   // nothing playing yet
};

ControllerRadioKeepalive.prototype.checkConnectivity = function () {
  var self = this;
  if (this.checking) return;
  this.checking = true;
  var targets = this.getTargets();

  (async function () {
    var ok = false;
    for (var i = 0; i < targets.length && !ok; i++) {
      ok = await self.probe(targets[i][0], targets[i][1], 3000);
    }
    self.checking = false;
    if (!self.active) return;
    if (ok && !self.online) {
      self.log('Connection restored (' + targets[0][0] + ')');
      if (self.recovery) self.recovery.nextAt = Math.min(self.recovery.nextAt, Date.now() + 2000);
    } else if (!ok && self.online) {
      self.log('Cannot reach ' + targets[0][0] + ':' + targets[0][1]);
    }
    self.online = ok;
  })();
};

/* ---------- Optional stall watchdog (talks to MPD directly) ---------- */

ControllerRadioKeepalive.prototype.mpdStatus = function () {
  return new Promise(function (resolve) {
    var buf = '';
    var sent = false;
    var done = false;
    var s = net.connect({ host: MPD_HOST, port: MPD_PORT });
    var fin = function (val) {
      if (done) return;
      done = true;
      s.destroy();
      resolve(val);
    };
    s.setTimeout(2000, function () { fin(null); });
    s.on('error', function () { fin(null); });
    s.on('data', function (d) {
      buf += d.toString();
      if (!sent && /^OK MPD [^\n]*\n/.test(buf)) {
        sent = true;
        buf = '';
        s.write('status\n');
      } else if (sent && /(^|\n)(OK|ACK[^\n]*)\n$/.test(buf)) {
        var out = {};
        buf.split('\n').forEach(function (line) {
          var i = line.indexOf(': ');
          if (i > 0) out[line.slice(0, i)] = line.slice(i + 2);
        });
        fin(out);
      }
    });
  });
};

// Polls MPD every 3s for: frozen audio (stall watchdog, only acts if enabled) and an
// estimated lag behind live (written to the log only - it never interrupts playback).
//
// Lag estimate = wall-clock time since the stream was (re)connected minus the audio that
// was actually played ("elapsed"). When the network stalls, elapsed freezes while the
// server keeps queueing data, so every stalled second becomes permanent delay.
ControllerRadioKeepalive.prototype.checkMpd = function () {
  var self = this;
  if (this.mpdBusy) return;
  if (!this.prevPlayingRadio) {
    this.mpdElapsed = null;
    this.mpdChangedAt = Date.now();
    this.lagBase = null;
    return;
  }
  this.mpdBusy = true;
  this.mpdStatus().then(function (st) {
    self.mpdBusy = false;
    if (!self.active || !st) return;
    var now = Date.now();
    var elapsed = parseFloat(st.elapsed);
    if (st.state !== 'play' || isNaN(elapsed)) {
      self.mpdChangedAt = now;
      self.mpdElapsed = null;
      self.lagBase = null;
      return;
    }

    // frozen-audio tracking
    var moved = self.mpdElapsed === null || Math.abs(elapsed - self.mpdElapsed) > 0.2;
    self.mpdElapsed = elapsed;
    if (moved) self.mpdChangedAt = now;

    // lag tracking (new baseline whenever the stream (re)starts)
    var b = self.lagBase;
    if (!b || elapsed < b.elapsed || st.songid !== b.songid) {
      b = self.lagBase = { t: now, elapsed: elapsed, songid: st.songid, since: now, lastLog: now };
    }
    var lag = Math.max(0, (now - b.t) / 1000 - (elapsed - b.elapsed));
    self.lagEstimate = lag;
    if (now - b.lastLog > 600000) {
      b.lastLog = now;
      self.log('Connected for ' + Math.round((now - b.since) / 60000) +
        ' min, estimated lag behind live: ' + Math.round(lag) + 's');
    }

    if (self.cfg('stall_watchdog') && self.online && self.lastRadio &&
        now - self.mpdChangedAt > self.cfg('stall_seconds') * 1000) {
      self.log('Audio frozen for ' + self.cfg('stall_seconds') + 's - restarting stream');
      self.stats.stalls++;
      self.stats.lastStallAt = now;
      self.recordEvent('stall', 'audio frozen for ' + self.cfg('stall_seconds') + 's, stream restarted');
      self.mpdChangedAt = now;
      self.ignoreDropUntil = now + 8000;   // the stop/play we cause is not a "drop"
      self.lagBase = null;
      self.mpdElapsed = null;
      self.resume(2);
    }
  });
};

/* ---------- Helpers ---------- */

ControllerRadioKeepalive.prototype.log = function (msg) {
  try { this.logger.info(LOG + msg); } catch (e) { console.log(LOG + msg); }
};

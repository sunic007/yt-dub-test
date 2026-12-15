/* YT Dub Test 0.2.2 - TizenBrew site-modification module.
   Runs inside youtube.com/tv and reports on screen whether the page script
   can get the video sound. Three independent methods are tested:
     A. MSE interception: copy the audio segments the player appends and decode them
     B. video.captureStream()
     C. AudioContext.createMediaElementSource(video)
   Written in ES5 for old TV browser engines. Sends nothing anywhere except
   one empty test connection to Google's Gemini endpoint (no key, no audio). */
(function () {
  'use strict';
  if (window !== window.top || location.origin !== 'https://www.youtube.com') { return; }
  if (window.__ytDubTest) { return; }
  window.__ytDubTest = true;
  var VERSION = '0.2.2';

  /* ================= on-screen panel ================= */
  var rows = {};
  var order = [];
  var box = null;
  var hidden = false;

  function ensureBox() {
    if (box && box.parentNode) { return box; }
    if (!document.body) { return null; }
    box = document.createElement('div');
    box.setAttribute('style',
      'position:fixed;top:20px;right:20px;width:900px;z-index:2147483647;' +
      'background:rgba(0,0,0,0.9);color:#fff;font:23px/1.3 Arial,sans-serif;' +
      'padding:14px 18px;border:3px solid #3ea6ff;border-radius:12px;' +
      'pointer-events:none;white-space:pre-wrap;word-wrap:break-word;');
    document.body.appendChild(box);
    return box;
  }
  function render() {
    var b = ensureBox();
    if (!b) { return; }
    b.style.display = hidden ? 'none' : 'block';
    var text = 'YT Dub Test ' + VERSION + '\n';
    for (var i = 0; i < order.length; i++) { text += order[i] + ': ' + rows[order[i]] + '\n'; }
    text += 'Красная: скрыть/показать. Удерживать красную 1,2 с: тест Gemini. Возврат: Назад или открыть плитку снова. Зелёная: писк.';
    b.textContent = text;
  }
  function set(name, value) {
    if (!(name in rows)) { order.push(name); }
    rows[name] = value;
    render();
  }

  /* ================= A. MSE interception (installed first) ================= */
  var mse = { buffers: 0, audioMime: '', init: null, segs: [], segCount: 0, bytes: 0,
              decodeState: 'idle', decodeTries: 0, result: '' };

  function toBytes(data) {
    try {
      if (data instanceof ArrayBuffer) { return new Uint8Array(data.slice(0)); }
      if (data && data.buffer) {
        return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      }
    } catch (e) {}
    return null;
  }
  function hasTag(u8, tag, limit) {
    var n = Math.min(u8.length - 4, limit);
    var a = tag.charCodeAt(0), b = tag.charCodeAt(1), c = tag.charCodeAt(2), d = tag.charCodeAt(3);
    for (var i = 0; i < n; i++) {
      if (u8[i] === a && u8[i + 1] === b && u8[i + 2] === c && u8[i + 3] === d) { return true; }
    }
    return false;
  }
  function isInit(u8) {
    if (u8.length >= 4 && u8[0] === 0x1A && u8[1] === 0x45 && u8[2] === 0xDF && u8[3] === 0xA3) { return true; } /* webm EBML */
    return hasTag(u8, 'moov', 4096) || hasTag(u8, 'ftyp', 64);
  }
  function hasMedia(u8) {
    if (hasTag(u8, 'moof', 4096)) { return true; }
    /* webm Cluster id 1F43B675 */
    var n = Math.min(u8.length - 4, 65536);
    for (var i = 0; i < n; i++) {
      if (u8[i] === 0x1F && u8[i + 1] === 0x43 && u8[i + 2] === 0xB6 && u8[i + 3] === 0x75) { return true; }
    }
    return false;
  }

  function onAppend(sb, data) {
    var mime = sb.__ydtMime || '';
    if (mime.indexOf('audio') !== 0) { return; }
    var u8 = toBytes(data);
    if (!u8 || !u8.length) { return; }
    mse.audioMime = mime;
    mse.bytes += u8.length;
    if (isInit(u8)) {
      mse.init = u8; mse.segs = [];
      if (hasMedia(u8)) { mse.segCount++; mse.segs.push(new Uint8Array(0)); }
    } else {
      mse.segCount++;
      if (mse.segs.length < 3) { mse.segs.push(u8); }
    }
  }

  try {
    if (window.MediaSource && window.SourceBuffer) {
      var origAdd = MediaSource.prototype.addSourceBuffer;
      MediaSource.prototype.addSourceBuffer = function (mime) {
        var sb = origAdd.apply(this, arguments);
        try { sb.__ydtMime = String(mime); mse.buffers++; } catch (e) {}
        return sb;
      };
      var origAppend = SourceBuffer.prototype.appendBuffer;
      SourceBuffer.prototype.appendBuffer = function (data) {
        try { onAppend(this, data); } catch (e) {}
        return origAppend.apply(this, arguments);
      };
      mse.hooked = true;
    }
  } catch (e) { mse.hookError = e.message; }

  /* ================= audio context ================= */
  var AC = window.AudioContext || window.webkitAudioContext;
  var ctx = null;
  function getCtx() {
    if (!ctx && AC) { try { ctx = new AC(); } catch (e) {} }
    if (ctx && ctx.state === 'suspended' && ctx.resume) { try { ctx.resume(); } catch (e2) {} }
    return ctx;
  }

  function tryDecode() {
    if (mse.decodeState === 'busy' || mse.decodeState === 'ok') { return; }
    if (!mse.init || !mse.segs.length || mse.decodeTries >= 3) { return; }
    var c = getCtx();
    if (!c) { mse.result = 'нет AudioContext'; return; }
    var need = mse.decodeTries + 1;           /* try with 1, then 2, then 3 segments */
    if (mse.segs.length < need) { return; }
    var total = mse.init.length;
    var i;
    for (i = 0; i < need; i++) { total += mse.segs[i].length; }
    var all = new Uint8Array(total);
    all.set(mse.init, 0);
    var off = mse.init.length;
    for (i = 0; i < need; i++) { all.set(mse.segs[i], off); off += mse.segs[i].length; }
    mse.decodeState = 'busy';
    mse.decodeTries++;
    var done = function (ab) {
      var d = ab.getChannelData(0);
      var peak = 0;
      for (var k = 0; k < d.length; k += 16) { var v = d[k] < 0 ? -d[k] : d[k]; if (v > peak) { peak = v; } }
      mse.decodeState = 'ok';
      mse.result = 'ДЕКОДИРОВАНО ' + ab.duration.toFixed(1) + ' с, ' + ab.sampleRate + ' Гц, каналов ' +
        ab.numberOfChannels + ', пик ' + Math.round(peak * 100) + '%';
      mse.peak = peak;
    };
    var fail = function (err) {
      mse.decodeState = 'fail';
      mse.result = 'декодер отказал (попытка ' + mse.decodeTries + '): ' + (err && err.message ? err.message : err);
    };
    try {
      var p = c.decodeAudioData(all.buffer, done, fail);
      if (p && p.catch) { p.catch(function () {}); }
    } catch (e) { fail(e); }
  }

  /* ================= environment ================= */
  function yes(v) { return v ? 'есть' : 'НЕТ'; }
  var ua = navigator.userAgent || '';
  function envRows() {
    var tizen = /Tizen (\d+(?:\.\d+)?)/.exec(ua);
    var chrome = /Chrom(?:e|ium)\/(\d+)/.exec(ua);
    var web = /AppleWebKit\/([\d.]+)/.exec(ua);
    set('ТВ', (tizen ? 'Tizen ' + tizen[1] : 'Tizen ?') + ', ' +
        (chrome ? 'Chromium ' + chrome[1] : (web ? 'WebKit ' + web[1] : 'движок ?')));
    var vproto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
    set('Возможности', 'AudioContext ' + yes(!!AC) + ', captureStream ' +
        yes(!!(vproto && vproto.captureStream)) + ', перехват MSE ' +
        (mse.hooked ? 'установлен' : 'НЕ установлен' + (mse.hookError ? ' (' + mse.hookError + ')' : '')));
  }

  document.addEventListener('securitypolicyviolation', function (e) {
    set('CSP блокирует', (e.violatedDirective || '') + ' ' + (e.blockedURI || ''));
  });

  /* ================= network path to Gemini ================= */
  function testSocket() {
    if (!window.WebSocket) { set('Связь с Gemini', 'WebSocket отсутствует'); return; }
    var opened = false, done = false, ws;
    try {
      ws = new WebSocket('wss://generativelanguage.googleapis.com/ws/' +
        'google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
    } catch (e) { set('Связь с Gemini', 'ЗАПРЕЩЕНО: ' + e.message); return; }
    ws.onopen = function () { opened = true; set('Связь с Gemini', 'ОК'); try { ws.close(); } catch (e) {} };
    ws.onclose = function (ev) {
      if (done) { return; } done = true;
      if (!opened) { set('Связь с Gemini', 'закрыто сервером, код ' + ev.code); }
    };
    setTimeout(function () { if (!opened && !done) { set('Связь с Gemini', 'нет ответа за 10 с'); } }, 10000);
  }

  function beep() {
    var c = getCtx();
    if (!c) { return; }
    try {
      var osc = c.createOscillator(), gain = c.createGain();
      osc.frequency.value = 880; gain.gain.value = 0.25;
      osc.connect(gain); gain.connect(c.destination);
      osc.start(0); osc.stop(c.currentTime + 0.4);
    } catch (e) {}
  }

  /* ================= B and C: live taps ================= */
  function Tap(name) { this.name = name; this.analyser = null; this.buf = null; this.peak = 0; this.ticks = 0; this.error = ''; }
  Tap.prototype.attach = function (node) {
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.buf = new Uint8Array(2048);
    node.connect(this.analyser);
  };
  Tap.prototype.measure = function () {
    if (!this.analyser) { return 0; }
    this.analyser.getByteTimeDomainData(this.buf);
    var max = 0;
    for (var i = 0; i < this.buf.length; i++) { var d = Math.abs(this.buf[i] - 128); if (d > max) { max = d; } }
    if (max > this.peak) { this.peak = max; }
    this.ticks++;
    return max;
  };
  Tap.prototype.text = function () {
    if (this.error) { return 'ошибка: ' + this.error; }
    if (!this.analyser) { return 'ждёт'; }
    if (this.peak >= 4) { return 'ЗВУК ЕСТЬ, пик ' + this.peak + '/128'; }
    return (this.ticks >= 8 ? 'ТИШИНА' : 'слушаю ' + this.ticks + '/8') + ', пик ' + this.peak;
  };

  var tapB = new Tap('B');
  var tapC = new Tap('C');
  var playTicks = 0;
  var tappedB = null;

  function startB(video) {
    tappedB = video;
    tapB = new Tap('B');
    try {
      var stream = video.captureStream();
      if (!stream.getAudioTracks().length) { throw new Error('нет звуковой дорожки'); }
      tapB.attach(ctx.createMediaStreamSource(stream));
    } catch (e) { tapB.error = e.message; }
  }
  function startC(video) {
    tapC = new Tap('C');
    try {
      /* an element can be bound to a source node only once: keep it on the element */
      if (!video.__ydtSrc) {
        video.__ydtSrc = ctx.createMediaElementSource(video);
        video.__ydtSrc.connect(ctx.destination); /* keep the original sound audible */
      }
      tapC.attach(video.__ydtSrc);
    } catch (e) { tapC.error = e.message; }
  }

  function tick() {
    envRows();
    var video = document.querySelector('video');
    var playing = !!video && !video.paused && video.readyState >= 2 && video.currentTime > 0;
    set('Видео', !video ? 'не найдено. Включи эфир' : (playing ? 'играет' : 'не играет. Включи эфир'));

    /* A: works from the data, independent of playback state */
    tryDecode();
    set('A. Перехват данных', 'буферов ' + mse.buffers + ', звук: ' + (mse.audioMime || 'пока нет') +
        ', сегментов ' + mse.segCount + ', ' + Math.round(mse.bytes / 1024) + ' КБ');
    set('A. Декодирование', mse.result || (mse.init ? 'жду сегмент' : 'жду данные'));

    if (playing && getCtx()) {
      playTicks++;
      if (video !== tappedB && video.captureStream) { startB(video); }
      tapB.measure();
      /* C is started last: it reroutes the element sound through Web Audio */
      if (playTicks === 12) { startC(video); }
      if (playTicks > 12) { tapC.measure(); }
    }
    set('B. captureStream', tapB.text());
    set('C. ElementSource', playTicks < 12 ? 'начнётся через ' + (12 - playTicks) + ' с игры' : tapC.text());

    var okA = mse.decodeState === 'ok' && mse.peak > 0.01;
    var okB = tapB.peak >= 4, okC = tapC.peak >= 4;
    if (okA || okB || okC) {
      set('ИТОГ', 'ЗВУК ЕСТЬ, способы: ' + (okA ? 'A ' : '') + (okB ? 'B ' : '') + (okC ? 'C' : ''));
    } else if (playTicks > 24 && (mse.decodeState === 'fail' || mse.segCount === 0) && mse.decodeTries >= (mse.segCount ? 3 : 0)) {
      set('ИТОГ', 'пока звука нет ни одним способом');
    }
  }

  var redTimer = null;
  function cancelRed() {
    clearTimeout(redTimer);
    redTimer = null;
  }
  window.addEventListener('blur', cancelRed);
  window.addEventListener('pagehide', cancelRed);
  document.addEventListener('keyup', function (e) {
    if (e.keyCode === 403 && redTimer !== null) {
      cancelRed(); hidden = !hidden; render();
    }
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.keyCode === 403 && !e.repeat && redTimer === null) {
      redTimer = setTimeout(function () {
        cancelRed();
        window.location.assign('https://sunic007.github.io/yt-dub-test/');
      }, 1200);
    }
    if (e.keyCode === 404) { beep(); }
    getCtx();
  }, true);

  function start() {
    envRows();
    testSocket();
    setInterval(tick, 1000);
  }
  if (document.body) { start(); }
  else { document.addEventListener('DOMContentLoaded', start); }
})();

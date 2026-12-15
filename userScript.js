/* YT Dub Test 0.1.0 - TizenBrew site-modification module.
   Runs inside youtube.com/tv and reports on screen whether the page script
   can read the video sound. Written in ES5 for old TV browser engines.
   It sends nothing anywhere except one empty test connection to Google's
   Gemini endpoint (no key, no audio). */
(function () {
  'use strict';
  if (window.__ytDubTest) { return; }
  window.__ytDubTest = true;

  var rows = {};
  var order = [];
  var box = null;
  var hidden = false;

  function ensureBox() {
    if (box && box.parentNode) { return box; }
    if (!document.body) { return null; }
    box = document.createElement('div');
    box.setAttribute('style',
      'position:fixed;top:24px;right:24px;width:820px;z-index:2147483647;' +
      'background:rgba(0,0,0,0.88);color:#fff;font:26px/1.35 Arial,sans-serif;' +
      'padding:18px 22px;border:3px solid #3ea6ff;border-radius:12px;' +
      'pointer-events:none;white-space:pre-wrap;word-wrap:break-word;');
    document.body.appendChild(box);
    return box;
  }

  function render() {
    var b = ensureBox();
    if (!b) { return; }
    b.style.display = hidden ? 'none' : 'block';
    var text = 'YT Dub Test 0.1.0\n';
    for (var i = 0; i < order.length; i++) {
      text += order[i] + ': ' + rows[order[i]] + '\n';
    }
    text += '\nКрасная кнопка: скрыть/показать. Зелёная: повторить тест.';
    b.textContent = text;
  }

  function set(name, value) {
    if (!(name in rows)) { order.push(name); }
    rows[name] = value;
    render();
  }

  function yes(v) { return v ? 'есть' : 'НЕТ'; }

  /* ---------- 1. Environment ---------- */
  var ua = navigator.userAgent || '';
  var chrome = /Chrom(?:e|ium)\/(\d+)/.exec(ua);
  var tizen = /Tizen (\d+(?:\.\d+)?)/.exec(ua);
  set('Движок', (chrome ? 'Chromium ' + chrome[1] : 'неизвестен') +
      (tizen ? ', Tizen ' + tizen[1] : ''));

  var AC = window.AudioContext || window.webkitAudioContext;
  var ctx = null;
  try { if (AC) { ctx = new AC(); } } catch (e) { set('AudioContext', 'ошибка: ' + e.message); }

  var vproto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
  var hasCapture = !!(vproto && (vproto.captureStream || vproto.mozCaptureStream));
  set('Возможности',
      'AudioContext ' + yes(!!ctx) +
      ', captureStream ' + yes(hasCapture) +
      ', WebSocket ' + yes(!!window.WebSocket) +
      ', AudioWorklet ' + yes(!!(ctx && ctx.audioWorklet)));

  document.addEventListener('securitypolicyviolation', function (e) {
    set('CSP блокирует', (e.violatedDirective || '') + ' ' + (e.blockedURI || ''));
  });

  /* ---------- 2. Network path to Gemini ---------- */
  function testSocket() {
    if (!window.WebSocket) { set('Связь с Gemini', 'WebSocket отсутствует'); return; }
    set('Связь с Gemini', 'проверяю...');
    var opened = false;
    var done = false;
    var ws;
    try {
      ws = new WebSocket('wss://generativelanguage.googleapis.com/ws/' +
        'google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
    } catch (e) {
      set('Связь с Gemini', 'ЗАПРЕЩЕНО страницей: ' + e.message);
      return;
    }
    ws.onopen = function () {
      opened = true;
      set('Связь с Gemini', 'ОК, соединение открывается');
      try { ws.close(); } catch (e) {}
    };
    ws.onclose = function (ev) {
      if (done) { return; }
      done = true;
      if (opened) { return; }
      set('Связь с Gemini', 'сервер ответил и закрыл (код ' + ev.code +
          '). Без ключа это может быть нормально');
    };
    ws.onerror = function () {
      if (!opened) { set('Связь с Gemini', 'ошибка соединения (ждём код закрытия)'); }
    };
    setTimeout(function () {
      if (!opened && !done) { set('Связь с Gemini', 'нет ответа за 10 с'); }
    }, 10000);
  }

  /* ---------- 3. Can we play our own sound over the video ---------- */
  function beep() {
    if (!ctx) { return; }
    try {
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.frequency.value = 880;
      gain.gain.value = 0.25;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(0);
      osc.stop(ctx.currentTime + 0.4);
      set('Свой звук', 'проигран короткий писк. Слышно его? (состояние: ' + ctx.state + ')');
    } catch (e) {
      set('Свой звук', 'ошибка: ' + e.message);
    }
  }

  /* ---------- 4. Tap the video sound ---------- */
  var tappedVideo = null;
  var analyser = null;
  var method = '';
  var peak = 0;
  var silentTicks = 0;
  var triedElementSource = false;
  var buf = null;

  function makeAnalyser() {
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    buf = new Uint8Array(analyser.fftSize);
  }

  function tapByCapture(video) {
    var fn = video.captureStream || video.mozCaptureStream;
    var stream = fn.call(video);
    var tracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
    if (!tracks.length) { throw new Error('в потоке нет звуковой дорожки'); }
    makeAnalyser();
    ctx.createMediaStreamSource(stream).connect(analyser);
    method = 'captureStream';
  }

  function tapByElementSource(video) {
    triedElementSource = true;
    makeAnalyser();
    var src = ctx.createMediaElementSource(video);
    src.connect(analyser);
    src.connect(ctx.destination); /* keep the original sound audible */
    method = 'createMediaElementSource';
  }

  function tap(video) {
    tappedVideo = video;
    peak = 0;
    silentTicks = 0;
    analyser = null;
    if (!ctx) { set('Звук видео', 'AudioContext недоступен, перехват невозможен'); return; }
    if (hasCapture) {
      try { tapByCapture(video); set('Способ', method); return; }
      catch (e) { set('captureStream', 'не сработал: ' + e.message); }
    }
    try { tapByElementSource(video); set('Способ', method); }
    catch (e2) { set('Звук видео', 'перехват не удался: ' + e2.message); }
  }

  function level() {
    if (!analyser) { return 0; }
    analyser.getByteTimeDomainData(buf);
    var max = 0;
    for (var i = 0; i < buf.length; i++) {
      var d = Math.abs(buf[i] - 128);
      if (d > max) { max = d; }
    }
    return max;
  }

  function tick() {
    var video = document.querySelector('video');
    if (!video) { set('Видео', 'не найдено. Запусти любой ролик или эфир'); return; }
    if (video !== tappedVideo) { tap(video); }
    var playing = !video.paused && video.readyState >= 2 && video.currentTime > 0;
    set('Видео', playing ? 'играет' : 'найдено, но не играет. Запусти воспроизведение');
    if (ctx && ctx.state === 'suspended' && ctx.resume) { try { ctx.resume(); } catch (e) {} }
    if (!analyser || !playing) { return; }

    var l = level();
    if (l > peak) { peak = l; }
    if (l < 2) { silentTicks++; } else { silentTicks = 0; }

    if (peak >= 4) {
      set('Звук видео', 'ПОЛУЧЕН. Уровень сейчас ' + l + ', максимум ' + peak + ' из 128');
      set('ИТОГ', 'ЗВУК ЕСТЬ (' + method + '). Перевод сделать можно');
    } else if (silentTicks >= 8) {
      if (method === 'captureStream' && !triedElementSource) {
        set('captureStream', 'даёт тишину, пробую второй способ');
        try { tapByElementSource(video); set('Способ', method); peak = 0; silentTicks = 0; }
        catch (e3) { set('Второй способ', 'не удался: ' + e3.message); triedElementSource = true; }
      } else {
        set('Звук видео', 'ТИШИНА. Браузер не отдаёт звук видео скрипту');
        set('ИТОГ', 'ЗВУКА НЕТ. Нужен другой путь (свой плеер или сервер)');
      }
    } else {
      set('Звук видео', 'слушаю... уровень ' + l + ' (состояние аудио: ' + ctx.state + ')');
    }
  }

  /* ---------- 5. Remote keys ---------- */
  document.addEventListener('keydown', function (e) {
    if (e.keyCode === 403) { hidden = !hidden; render(); }
    if (e.keyCode === 404) {
      tappedVideo = null; triedElementSource = false;
      delete rows['ИТОГ'];
      order = order.filter(function (n) { return n !== 'ИТОГ'; });
      testSocket(); beep();
    }
    if (ctx && ctx.state === 'suspended' && ctx.resume) { try { ctx.resume(); } catch (er) {} }
  }, true);

  function start() {
    render();
    testSocket();
    setTimeout(beep, 3000);
    setInterval(tick, 1000);
  }

  if (document.body) { start(); }
  else { document.addEventListener('DOMContentLoaded', start); }
})();

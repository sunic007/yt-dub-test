(function () {
  'use strict';
  if (top !== self || location.origin !== 'https://www.youtube.com' || window.__pcmProbe) return;
  window.__pcmProbe = true;
  var peerOrigin = 'https://sunic007.github.io', urls = new WeakMap(), buffers = new WeakMap();
  var ctx, peer, id, expires, state = 'idle', sample, reply, chosen, timer;
  var notice = 'Включите свой ролик с речью. Зелёная: взять до 2 с для проверки двух окон.';
  var panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;top:1em;left:1em;max-width:75%;background:#172923;color:white;padding:.7em;font:30px sans-serif;z-index:2147483647;pointer-events:none';
  function show(s) { panel.textContent = 'Gemini 0.2.1 · ' + s; if(document.body && !panel.parentNode) document.body.appendChild(panel); }
  show(notice); document.addEventListener('DOMContentLoaded',function(){if(!panel.parentNode)show(notice);});
  function reset(s) {
    clearTimeout(timer); if (chosen) chosen.removeEventListener('ended', markEnded); state='idle'; sample=reply=chosen=peer=id=null; show(s);
  }
  var sourceURL, originalId, capturedRoute, sourceEnded = false;
  function markEnded() { sourceEnded = true; }
  function validId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{11}$/.test(value) ? value : '';
  }
  function watchId(path) {
    var url;
    try { url = new URL(path, location.origin); } catch (e) { return ''; }
    if (url.origin !== location.origin) return '';
    if (/^\/(?:tv\/)?watch\/?$/.test(url.pathname) || /^\/tv\/?$/.test(url.pathname)) return validId(url.searchParams.get('v'));
    var match = /^\/(?:tv\/)?(?:live|shorts|watch)\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname);
    return match ? match[1] : '';
  }
  function currentId(video) {
    var route = watchId(location.hash.slice(1)) || watchId(location.pathname + location.search);
    var player = video && video.closest('#movie_player, .html5-video-player');
    var dataId = '';
    try { if (player && typeof player.getVideoData === 'function') dataId = validId(player.getVideoData().video_id); } catch (e) {}
    // During a navigation the route and player may briefly refer to different videos.
    return route && dataId && route !== dataId ? 'transition' : route || dataId;
  }
  function currentVideo() {
    var videos = document.querySelectorAll('video'), best = null;
    for (var i = 0; i < videos.length; i++) {
      if (!videos[i].currentSrc) continue;
      if (!best || (!videos[i].paused && best.paused)) best = videos[i];
      if (videos[i] === chosen && !videos[i].paused) return videos[i];
    }
    return best;
  }
  function identity() {
    var video = currentVideo(), nowId = currentId(video);
    if (nowId === 'transition') return 'unknown';
    if (originalId && nowId && originalId !== nowId) return 'different';
    if (!video || video.mediaKeys) return 'unknown';
    if (originalId && nowId) return 'same';
    return !sourceEnded && video === chosen && video.currentSrc === sourceURL &&
      capturedRoute === location.pathname + location.search + location.hash ? 'same' : 'unknown';
  }
  function beforeCaptureDeadline() { return Date.now() < expires; }
  function originalBufferActive() {
    return beforeCaptureDeadline() && chosen && chosen.isConnected && !chosen.mediaKeys &&
      chosen.currentSrc === sourceURL && identity() === 'same';
  }
  function mayUseClip(hasReply) {
    var check = identity();
    if (check === 'same') return true;
    if (check === 'different') reset('Открыт другой ролик. Фрагмент удалён.');
    else show((hasReply ? 'Перевод сохранён.' : 'Фрагмент сохранён.') +
      ' Жду исходный ролик. Вернитесь к нему и нажмите зелёную. Красная: отменить.');
    return false;
  }
  function playReply() {
    if (!mayUseClip(true)) return;
    var token = id;
    state = 'resuming';
    show('Включаю звук. Красная: отменить.');
    function retry() {
      if (id !== token || state !== 'resuming') return;
      state = 'returned'; show('Перевод сохранён. Нажмите зелёную для включения звука.');
    }
    var resumeTimer = setTimeout(retry, 3000);
    function startAudio() {
      clearTimeout(resumeTimer);
      if (id !== token || state !== 'resuming') return;
      if (ctx.state !== 'running') { retry(); return; }
      state = 'returned';
      if (!mayUseClip(true)) return;
      try {
        var pcm = new Int16Array(reply), ab = ctx.createBuffer(1,pcm.length,24000), out = ab.getChannelData(0);
        for (var j=0;j<pcm.length;j++) out[j] = pcm[j]/32768;
        var node=ctx.createBufferSource();node.buffer=ab;node.connect(ctx.destination);node.start();
        reset('Русская озвучка запущена. Проверка завершена.');
      } catch (e) { show('Перевод сохранён. Зелёная: повторить воспроизведение.'); }
    }
    try { Promise.resolve(ctx.resume()).then(startAudio,retry); } catch (e) { retry(); }
  }
  function boxOf(bytes) {
    for(var n=0;n+8<=bytes.length;) {
      var size=new DataView(bytes.buffer,bytes.byteOffset+n,4).getUint32(0);
      var type=String.fromCharCode.apply(null,bytes.subarray(n+4,n+8));
      if(type==='moov'||type==='moof')return type;
      if(size<8)break;
      n+=size;
    }
  }
  try {
    var create=URL.createObjectURL, add=MediaSource.prototype.addSourceBuffer, append=SourceBuffer.prototype.appendBuffer;
    URL.createObjectURL=function(obj){var url=create.apply(this,arguments);if(obj instanceof MediaSource)urls.set(obj,url);return url;};
    MediaSource.prototype.addSourceBuffer=function(mime){var sb=add.apply(this,arguments);if(/^audio\/mp4/i.test(mime))buffers.set(sb,{ms:this});return sb;};
    SourceBuffer.prototype.appendBuffer=function(input){
      var result=append.apply(this,arguments);
      try {
        var rec=buffers.get(this);if(!rec)return result;
        var bytes=ArrayBuffer.isView(input)?new Uint8Array(input.buffer,input.byteOffset,input.byteLength):new Uint8Array(input);
        var type=boxOf(bytes);
        if(type==='moov' && bytes.length<262144)rec.init=bytes.slice();
        if(state==='armed' && originalBufferActive() && urls.get(rec.ms)===sourceURL && type==='moof' && rec.init && bytes.length<=2097152){
          var joined=new Uint8Array(rec.init.length+bytes.length);joined.set(rec.init);joined.set(bytes,rec.init.length);
          state='decoding';var session=id;
          ctx.decodeAudioData(joined.buffer,function(ab){
            if(id!==session||state!=='decoding')return;
            if(!originalBufferActive()){reset('Захват прерван. Зелёная: новый фрагмент.');return;}
            var count=Math.min(32000,Math.floor(ab.length*16000/ab.sampleRate));
            if(!count){reset('Пустой фрагмент.');return;}
            var pcm=new Int16Array(count),channel=ab.getChannelData(0);
            for(var i=0;i<count;i++)pcm[i]=Math.round(Math.max(-1,Math.min(1,channel[Math.floor(i*ab.sampleRate/16000)]))*32767);
            sample=pcm.buffer;state='ready';show('Фрагмент готов. Зелёная: открыть окно проверки. Ключ вводится только на странице перевода.');
          },function(){if(id===session)reset('Этот AAC-фрагмент не декодирован. Зелёная: повторить.');});
        }
      } catch(e){if(state==='decoding')reset('Не удалось подготовить фрагмент.');}
      return result;
    };
  }catch(e){show('MSE недоступен.');return;}
  window.addEventListener('message',function(e){
    var m=e.data;
    if(!peer||e.source!==peer||e.origin!==peerOrigin||!m||m.id!==id)return;
    if(!beforeCaptureDeadline()){reset('Истекло время обмена с Gemini. Зелёная: новый фрагмент.');return;}
    if(m.kind==='failed'){reset('Перевод не получен. Зелёная: новый фрагмент.');return;}
    if(state==='waiting' && m.kind==='accept'){
      if (identity() !== 'same') {
        reset('Не удалось подтвердить исходный ролик перед отправкой. Аудио не отправлено.');return;
      }
      state='sent';var bytes=sample;sample=null;
      peer.postMessage({id:id,kind:'pcm',bytes:bytes},peerOrigin,[bytes]);
    }else if(state==='sent' && m.kind==='translation' && m.bytes instanceof ArrayBuffer && m.bytes.byteLength>0 && m.bytes.byteLength<=960000 && !(m.bytes.byteLength%2)){
      clearTimeout(timer);reply=m.bytes;state='returned';
      show('Перевод сохранён. Зелёная: прослушать в YouTube. Красная: удалить.');
      peer.postMessage({id:id,kind:'ack'},peerOrigin);peer=null;
    }
  });
  document.addEventListener('keydown',function(e){
    if(e.repeat)return;
    if(e.keyCode===403 && state!=='idle'){
      e.preventDefault();e.stopImmediatePropagation();reset('Отменено. Фрагмент удалён.');return;
    }
    if(e.keyCode!==404)return;
    e.preventDefault();e.stopImmediatePropagation();
    if(state==='returned'){playReply();return;}
    if(state==='resuming')return;
    if(state!=='idle' && !beforeCaptureDeadline()){reset('Истекло время обмена. Зелёная: новый фрагмент.');return;}
    if(state==='idle'){
      chosen=currentVideo();
      if(!chosen||chosen.paused||chosen.mediaKeys||!chosen.currentSrc){reset('Сначала включите свой открытый ролик с речью.');return;}
      originalId=currentId(chosen);
      if(originalId==='transition'){reset('Ролик загружается. Нажмите зелёную после начала воспроизведения.');return;}
      capturedRoute=location.pathname+location.search+location.hash;
      sourceEnded=false;chosen.addEventListener('ended',markEnded);
      sourceURL=chosen.currentSrc;ctx=ctx||new (window.AudioContext||window.webkitAudioContext)();ctx.resume();
      id=Array.from(crypto.getRandomValues(new Uint8Array(16)),function(x){return ('0'+x.toString(16)).slice(-2);}).join('');
      expires=Date.now()+240000;timer=setTimeout(function(){if(state!=='returned' && state!=='resuming')reset('Истекло время обмена. Зелёная: новый фрагмент.');},240000);
      state='armed';show('Жду следующий AAC-фрагмент текущего ролика…');
    }else if(state==='ready'){
      if(!mayUseClip(false))return;
      state='waiting';
      try { peer=window.open(peerOrigin+'/yt-dub-test/translated-clip-v020.html#'+id,'_blank'); } catch (e) { peer=null; }
      if(!peer||peer.closed){reset('Второе окно недоступно или связь с ним разорвана.');return;}
      show('Окно запрошено. Подтвердите передачу в окне проверки.');
    }
  },true);
  window.addEventListener('pagehide',function(e){if(!(e.persisted && state==='returned'))reset('Проверка остановлена.');});
})();

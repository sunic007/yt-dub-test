(function () {
  'use strict';
  if (top !== self || location.origin !== 'https://www.youtube.com' || window.__minuteDubTest) return;
  window.__minuteDubTest = true;
/* ISO BMFF decode clock for complete, clear, single-track AAC segments. */
var FragmentClock = (function () {
  'use strict';

  function reader(input) {
    if (input instanceof ArrayBuffer) return new DataView(input);
    if (ArrayBuffer.isView(input)) return new DataView(input.buffer, input.byteOffset, input.byteLength);
    throw Error('Expected an ArrayBuffer or view');
  }

  function uint64(v, pos) {
    var n = v.getUint32(pos) * 4294967296 + v.getUint32(pos + 4);
    if (!Number.isSafeInteger(n)) throw Error('64-bit timestamp or size exceeds exact JS range');
    return n;
  }

  function fourcc(v, pos) {
    return String.fromCharCode(v.getUint8(pos), v.getUint8(pos + 1), v.getUint8(pos + 2), v.getUint8(pos + 3));
  }

  function children(v, start, end) {
    var boxes = [];
    while (start < end) {
      if (end - start < 8) throw Error('Incomplete box header');
      var size = v.getUint32(start), head = 8, type = fourcc(v, start + 4);
      if (size === 1) {
        if (end - start < 16) throw Error('Incomplete extended box header');
        size = uint64(v, start + 8); head = 16;
      } else if (!size) size = end - start;
      if (size < head || size > end - start || boxes.length >= 8192) throw Error('Invalid box boundaries');
      boxes.push({type: type, start: start + head, end: start + size});
      start += size;
    }
    return boxes;
  }

  function one(boxes, type) {
    var found = boxes.filter(function (b) { return b.type === type; });
    if (found.length !== 1) throw Error('Expected one ' + type);
    return found[0];
  }

  function nested(v, box) { return children(v, box.start, box.end); }
  function requireBytes(box, bytes) { if (box.end - box.start < bytes) throw Error('Incomplete ' + box.type); }
  function word(v, box, offset) { requireBytes(box, offset + 4); return v.getUint32(box.start + offset); }
  function timingField(v, box) {
    var version = word(v, box, 0) >>> 24;
    if (version > 1) throw Error('Unsupported box version');
    return word(v, box, version ? 20 : 12);
  }

  function AacFragmentClock() {
    this.trackId = null; this.timescale = 0; this.defaultDuration = 0;
    this.next = null; this.recent = new Set();
  }

  AacFragmentClock.prototype.init = function (input) {
    this.trackId = null; this.next = null; this.recent.clear();
    var v = reader(input), moov = one(children(v, 0, v.byteLength), 'moov');
    var movie = nested(v, moov), track = nested(v, one(movie, 'trak'));
    var media = nested(v, one(track, 'mdia'));
    var handler = one(media, 'hdlr'); requireBytes(handler, 12);
    if (fourcc(v, handler.start + 8) !== 'soun') throw Error('Audio track required');
    var sampleTable = nested(v, one(nested(v, one(media, 'minf')), 'stbl'));
    var stsd = one(sampleTable, 'stsd'); requireBytes(stsd, 8);
    var entries = children(v, stsd.start + 8, stsd.end);
    if (word(v, stsd, 4) !== 1 || entries.length !== 1 || entries[0].type !== 'mp4a') throw Error('Clear mp4a track required');
    var id = timingField(v, one(track, 'tkhd')), scale = timingField(v, one(media, 'mdhd'));
    var trex = one(nested(v, one(movie, 'mvex')), 'trex');
    if (!id || !scale || word(v, trex, 4) !== id) throw Error('Invalid track clock');
    this.defaultDuration = word(v, trex, 12); this.timescale = scale; this.trackId = id;
  };

  AacFragmentClock.prototype.inspect = function (input) {
    if (this.trackId === null) throw Error('Initialize the track first');
    var v = reader(input), top = children(v, 0, v.byteLength);
    one(top, 'mdat');
    var traf = nested(v, one(nested(v, one(top, 'moof')), 'traf'));
    if (traf.some(function (b) { return ['senc','saiz','saio','uuid'].indexOf(b.type) >= 0; })) throw Error('Protected or unsupported track');
    var tfhd = one(traf, 'tfhd'), tfdt = one(traf, 'tfdt');
    if (word(v, tfhd, 4) !== this.trackId) throw Error('Track changed');
    var flags = word(v, tfhd, 0) & 0xffffff;
    var durOffset = 8 + ((flags & 1) ? 8 : 0) + ((flags & 2) ? 4 : 0);
    var def = flags & 8 ? word(v, tfhd, durOffset) : this.defaultDuration;
    var version = word(v, tfdt, 0) >>> 24;
    if (version > 1) throw Error('Unsupported tfdt version');
    requireBytes(tfdt, version ? 12 : 8);
    var start = version ? uint64(v, tfdt.start + 4) : word(v, tfdt, 4), total = 0;
    traf.filter(function (b) { return b.type === 'trun'; }).forEach(function (run) {
      var f = word(v, run, 0) & 0xffffff, count = word(v, run, 4);
      var offset = 8 + (f & 1 ? 4 : 0) + (f & 4 ? 4 : 0);
      var stride = ((f & 256 ? 1 : 0) + (f & 512 ? 1 : 0) + (f & 1024 ? 1 : 0) + (f & 2048 ? 1 : 0)) * 4;
      if (count > 1000000) throw Error('Oversized sample run');
      requireBytes(run, offset + stride * count);
      if (f & 256) {
        for (var i = 0; i < count; i++) {
          var duration = word(v, run, offset + stride * i);
          if (!duration) throw Error('Missing sample duration');
          total += duration;
        }
      } else {
        if (!def) throw Error('Missing default sample duration');
        total += count * def;
      }
    });
    var end = start + total;
    if (!total || !Number.isSafeInteger(end)) throw Error('Invalid decode interval');
    var key = start + '/' + end, delta = this.next === null ? 0 : start - this.next;
    var kind = this.recent.has(key) ? 'duplicate' : delta < 0 ? 'overlap' : delta > 0 ? 'gap' : 'ok';
    if (kind === 'ok' || kind === 'gap') {
      this.next = end; this.recent.add(key);
      if (this.recent.size > 256) this.recent.delete(this.recent.values().next().value);
    }
    return {kind: kind, trackId: this.trackId, timescale: this.timescale, startTicks: start, endTicks: end,
      startSec: start / this.timescale, endSec: end / this.timescale, gapSec: Math.max(0, delta) / this.timescale};
  };

  return AacFragmentClock;
})();
  var pages = 'https://sunic007.github.io', channel = pages + '/yt-dub-test/minute-v1.html';
  var mediaURLs = new WeakMap(), tracks = new WeakMap();
  var active = null, audioContext = null;
  var panel = document.createElement('div');
  panel.id = 'minute-dub-status';
  panel.style.cssText = 'position:fixed;bottom:4%;left:3%;max-width:88%;z-index:2147483647;background:#16362d;color:white;padding:12px;border-radius:8px;font:24px/1.3 sans-serif;pointer-events:none;white-space:pre-line';
  var label = 'Включите ролик. Зелёная — открыть настройки перевода.';
  var lastStats = '';
  function stats(s) {
    return 'Передано '+s.sentSeconds.toFixed(1)+' с · Ответов '+s.played+' · Пропущено '+s.skipped+
      ' · Макс. отставание '+s.maxLag.toFixed(1)+' с';
  }
  function draw() {
    if (document.body && !panel.parentNode) document.body.appendChild(panel);
    var details = active ? '' : lastStats;
    var time = active && active.running ? ' Осталось '+Math.max(0,Math.ceil((active.deadline-Date.now())/1000))+' с.' : '';
    panel.textContent = label+time+(details?'\n'+details:'');
  }
  draw(); document.addEventListener('DOMContentLoaded', draw);
  function post(s, kind, extra, transfer) {
    s.peer.postMessage(Object.assign({kind:kind,id:s.id},extra),pages,transfer||[]);
  }
  function end(reason, notify) {
    var s=active;if(!s)return;
    active=null;
    clearInterval(s.timer);
    s.video.removeEventListener('seeking', s.interrupt);
    s.video.removeEventListener('emptied', s.interrupt);
    s.video.removeEventListener('encrypted', s.interrupt);
    s.video.removeEventListener('ended', s.interrupt);
    s.video.removeEventListener('ratechange', s.interrupt);
    s.video.removeEventListener('pause', s.interrupt);
    if(s.node) {try{s.node.stop();}catch(e){}}
    if(notify!==false && s.peer) {try{post(s,'stop');}catch(e){}}
    s.pending=[]; s.busy=0; s.decoding=false;
    lastStats=stats(s);label='Перевод завершён. '+reason+' Зелёная — настройки.';draw();
  }
  function watchId(video) {
    var url = location.hash.indexOf('#/')===0 ? new URL(location.hash.slice(1),location.origin) : new URL(location.href);
    var id=url.searchParams.get('v');
    if(!id){var m=/\/(?:shorts|live|watch)\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(url.pathname);id=m&&m[1];}
    if(!id){var player=video.closest('#movie_player, .html5-video-player');try{id=player&&player.getVideoData().video_id;}catch(e){}}
    return typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id)?id:'';
  }
  function valid(s) {
    if(active!==s)return false;
    var now=Date.now();
    var currentId=watchId(s.video);
    if((s.watchId && currentId && currentId!==s.watchId) || !s.video.isConnected || s.source!==s.video.currentSrc || s.video.mediaKeys)end('Источник изменился.');
    else if(!s.peer || s.peer.closed)end('Окно Pages закрыто.');
    else if(now>=s.deadline)end(s.geminiReady?'Минута истекла.':'Время ввода ключа истекло.');
    else if((s.lastBeat || s.running) && now-s.lastBeat>6500)end('Окно перевода приостановлено или потеряло связь.');
    else if(s.video.playbackRate!==1 || s.running && (s.video.paused || s.video.seeking))end('Пауза, перемотка или изменение скорости.');
    else if(s.running && (!Number.isFinite(s.video.currentTime) || now < s.lastTick || now-s.lastTick>6500))end('Прерван ход часов воспроизведения.');
    else if(s.running && !s.sent && now-s.started>15000)end('Нет новых фрагментов AAC. Возможно, ролик уже загружен в буфер.');
    else if(s.running && s.video.currentTime>=s.mediaEnd)end('Достигнут предел времени ролика.');
    else if(s.busy && now-s.requestAt>14000)end('Ответ на фрагмент просрочен.');
    return active===s;
  }

  // Observe the normal clear MSE route. Media is retained only during the running minute.
  function attachBuffer(buffer, media) {
    var record={media:media, init:null,clock:null,pending:null}; tracks.set(buffer,record);
    buffer.addEventListener('update',function(){
      var item=record.pending;record.pending=null;if(!item)return;
      try{
        if(item.type==='moov'){
          var clock=new FragmentClock();clock.init(item.bytes);
          if(active && active.track===record)end('Инициализация дорожки изменилась.');
          record.init=item.bytes;record.clock=clock;return;
        }
        var s=item.session;
        if(active!==s || !s.running || !valid(s))return;
        if(!record.clock || !record.init || s.track && s.track!==record){end('Смена AAC-дорожки.');return;}
        s.track=record;
        var t=record.clock.inspect(item.bytes);
        if(t.kind==='duplicate'){s.duplicates++;return;}
        if(t.kind==='overlap'){s.skipped++;return;}
        if(t.kind==='gap')s.gaps++;
        var start=t.startSec, finish=t.endSec;
        if(finish<=s.mediaStart || start>=s.mediaEnd || finish<=s.video.currentTime-0.75){s.skipped++;return;}
        if(s.pending.length>=12 || s.bytes+item.bytes.length>6*1024*1024){s.skipped++;s.droppedSeconds+=Math.max(0,Math.min(finish,s.mediaEnd)-Math.max(start,s.mediaStart));return;}
        s.pending.push({start:start,end:finish,record:record,bytes:item.bytes});
        s.bytes+=item.bytes.length; pump(s);
      }catch(e){
        record.init=record.clock=null;
        if(active && (active.track===record || mediaURLs.get(media)===active.source))end('Неподдерживаемый AAC-фрагмент.');
      }
    });
    function failed(){record.pending=null;if(active && active.track===record)end('MSE прервал фрагмент.');}
    buffer.addEventListener('abort',failed);buffer.addEventListener('error',failed);
  }
  function classify(bytes) {
    var v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    for(var offset=0;offset+8<=bytes.length;){
      var len=v.getUint32(offset),tag=v.getUint32(offset+4);
      if(tag===0x6d6f6f76)return 'moov';
      if(tag===0x6d6f6f66)return 'moof';
      if(len<8 || len>bytes.length-offset)break;
      offset+=len;
    }
  }
  try{
    var createURL=URL.createObjectURL, add=MediaSource.prototype.addSourceBuffer, append=SourceBuffer.prototype.appendBuffer;
    URL.createObjectURL=function(obj){var url=createURL.apply(this,arguments);if(obj instanceof MediaSource)mediaURLs.set(obj,url);return url;};
    MediaSource.prototype.addSourceBuffer=function(type){var sb=add.apply(this,arguments);if(/^audio\/mp4/i.test(type))attachBuffer(sb,this);return sb;};
    SourceBuffer.prototype.appendBuffer=function(input){
      var result=append.apply(this,arguments);
      try{
        var rec=tracks.get(this);if(!rec)return result;
        var view=ArrayBuffer.isView(input)?new Uint8Array(input.buffer,input.byteOffset,input.byteLength):new Uint8Array(input);
        var type=classify(view);
        if(type==='moov' && view.length<=262144)rec.pending={type:type,bytes:view.slice()};
        else if(type==='moof' && active && active.running && mediaURLs.get(rec.media)===active.source){
          if(view.length>2097152 || this.mode!=='segments' || this.timestampOffset!==0 ||
              this.appendWindowStart!==0 || this.appendWindowEnd!==Infinity){end('Неподдерживаемая шкала MSE.');return result;}
          if(!rec.init){end('Пропущена инициализация AAC. Перезапустите ролик.');return result;}
          rec.pending={type:type,bytes:view.slice(),session:active};
        }
      }catch(e){if(active)end('Ошибка чтения MSE.');}
      return result;
    };
  }catch(e){label='Перехват открытого AAC недоступен.';draw();return;}

  function pump(s) {
    if(!valid(s) || !s.running || s.busy || s.decoding || s.node || s.video.paused)return;
    var now=s.video.currentTime;
    while(s.pending.length && s.pending[0].end <= now-0.75){
      var late=s.pending.shift();s.bytes-=late.bytes.length;s.skipped++;s.droppedSeconds+=Math.max(0,Math.min(late.end,s.mediaEnd)-Math.max(late.start,s.mediaStart));
    }
    if(!s.pending.length || s.pending[0].start>now+1)return;
    var item=s.pending.shift();s.bytes-=item.bytes.length;
    var encoded=new Uint8Array(item.record.init.length+item.bytes.length);
    encoded.set(item.record.init);encoded.set(item.bytes,item.record.init.length);
    s.decoding=true;
    function failed(){if(active===s){s.decoding=false;s.skipped++;draw();}}
    try{
      audioContext.decodeAudioData(encoded.buffer,function(ab){
        if(!valid(s))return;
        s.decoding=false;
        var from=Math.max(item.start,s.mediaStart,s.video.currentTime-0.75);
        var upto=Math.min(item.end,s.mediaEnd,from+4,s.mediaStart+60,item.start+ab.duration);
        var count=Math.min(Math.floor((upto-from)*16000),Math.floor((60-s.sentSeconds)*16000));
        if(s.video.paused || count<=0){s.skipped++;return;}
        var channels=[];for(var c=0;c<ab.numberOfChannels;c++)channels.push(ab.getChannelData(c));
        var pcm=new Int16Array(count);
        for(var i=0;i<count;i++){
          var pos=Math.floor((from-item.start+i/16000)*ab.sampleRate),val=0;
          for(var j=0;j<channels.length;j++)val+=channels[j][pos]||0;
          pcm[i]=Math.round(Math.min(1,Math.max(-1,val/channels.length))*32767);
        }
        var dropped=Math.max(0,Math.min(item.end,s.mediaEnd)-Math.max(item.start,s.mediaStart)-count/16000);
        if(dropped>0.001){s.skipped++;s.droppedSeconds+=dropped;}
        s.busy=++s.sent;s.sentSeconds+=count/16000;s.requestAt=Date.now();s.clipEnd=upto;s.clipStart=from;
        try{post(s,'clip',{seq:s.busy,pcm:pcm.buffer},[pcm.buffer]);}catch(e){end('Передача прервана.');}
        draw();
      },failed);
    }catch(e){failed();}
  }
  function tick(s){
    if(!valid(s))return;
    s.lastTick=Date.now();
    if(Date.now()-s.beatAt>=950){
      try{post(s,'beat');}catch(e){end('Окно недоступно.');return;}
      s.beatAt=Date.now();draw();
    }
    if(!s.running && s.geminiReady && s.returnRequested && document.visibilityState==='visible' && document.hasFocus()){
      if(s.video.paused){label='Включите воспроизведение ролика для перевода.';draw();return;}
      s.running=true;s.started=s.lastTick=Date.now();s.mediaStart=s.video.currentTime;s.mediaEnd=s.mediaStart+60;
      label='Перевод включён. Красная — остановить.';post(s,'returnedFocus');draw();
    }
    if(s.running)pump(s);
  }
  function start(){
    var video=document.querySelector('video');
    if(!video || !video.isConnected || video.paused || video.seeking || video.playbackRate!==1 || !Number.isFinite(video.currentTime) || !video.currentSrc || video.mediaKeys){
      label='Включите свой открытый ролик с AAC на скорости 1×. Зелёная: начать.';draw();return;
    }
    var id=Array.from(crypto.getRandomValues(new Uint8Array(16)),function(x){return ('0'+x.toString(16)).slice(-2);}).join('');
    var peer;
    try{
      var AC=window.AudioContext||window.webkitAudioContext;
      audioContext=audioContext||new AC();audioContext.resume().catch(function(){});
      peer=window.open(channel+'#'+id,'_blank');
    }catch(e){}
    if(!peer || peer.closed){label='Второе окно недоступно.';draw();return;}
    var s={id:id,peer:peer,watchId:watchId(video),source:video.currentSrc,video:video,running:false,deadline:Date.now()+180000,
      lastBeat:0,beatAt:0,pending:[],bytes:0,sent:0,sentSeconds:0,played:0,skipped:0,gaps:0,duplicates:0,latency:0,lag:0,maxLag:0,droppedSeconds:0,
      busy:0,decoding:false,node:null,track:null};
    active=s;s.interrupt=function(event){if(!s.running && event.type==='pause')return;if(active===s)end('Пауза, перемотка, смена скорости, конец или смена источника.');};
    ['seeking','emptied','encrypted','ended','ratechange','pause'].forEach(function(ev){video.addEventListener(ev,s.interrupt);});
    label='Ожидаем Gemini. В отдельном окне введите ключ и подтвердите отправку.';draw();
    s.timer=setInterval(function(){tick(s);},200);
  }
  window.addEventListener('message',function(e){
    var s=active,m=e.data;
    if(!s || !m || e.source!==s.peer || e.origin!==pages || m.id!==s.id || !valid(s))return;
    if(m.kind==='stop'){
      var reasons={manual:'Остановлено пользователем.',limit:'Минута истекла.',network:'Связь с Gemini прервана.',timeout:'Истекло время ожидания.',background:'Окно перевода приостановлено или потеряло связь.',auth:'Google отклонил подключение.'};
      end(reasons[m.reason] || 'Сеанс завершён в окне перевода.',false);return;
    }
    if(m.kind==='beat'){s.lastBeat=Date.now();return;}
    if(m.kind==='returnRequested'){s.returnRequested=true;return;}
    if(m.kind==='ready' && !s.geminiReady){
      s.lastBeat=Date.now();s.geminiReady=true;s.deadline=Date.now()+60000;
      label='Gemini готов. Вернитесь к ролику.';draw();return;
    }
    if(m.kind!=='reply' || !s.running || !s.busy || m.seq!==s.busy)return;
    if(!(m.pcm instanceof ArrayBuffer) || m.pcm.byteLength===0 || m.pcm.byteLength%2 || m.pcm.byteLength>960000){
      end('Недопустимый формат ответа.');return;
    }
    s.busy=0;s.latency=(Date.now()-s.requestAt)/1000;
    if(s.video.paused || s.video.currentTime-s.clipEnd>8){s.skipped++;draw();return;}
    try{
      var pcm=new Int16Array(m.pcm),ab=audioContext.createBuffer(1,pcm.length,24000),out=ab.getChannelData(0);
      for(var i=0;i<pcm.length;i++)out[i]=pcm[i]/32768;
      var node=audioContext.createBufferSource();node.buffer=ab;node.connect(audioContext.destination);
      s.node=node;node.onended=function(){if(active===s && s.node===node){s.node=null;pump(s);}};
      if(audioContext.state!=='running'){end('Воспроизведение приостановлено телевизором.');return;}
      var mediaNow=s.video.currentTime;
      var wait=Math.max(0,(s.clipStart-mediaNow)/s.video.playbackRate);
      if(Date.now()+wait*1000>=s.deadline){end('Время пробы истекло до начала озвучки.');return;}
      node.start(audioContext.currentTime+wait);s.played++;s.lag=mediaNow+wait*s.video.playbackRate-s.clipStart;s.maxLag=Math.max(s.maxLag,s.lag);draw();
    }catch(err){end('Не удалось воспроизвести перевод.');}
  });
  document.addEventListener('keydown',function(e){
    if(e.repeat || (e.keyCode!==403 && e.keyCode!==404))return;
    e.preventDefault();e.stopImmediatePropagation();
    if(active)end('Остановлено с пульта.');
    else if(e.keyCode===404)start();
  },true);
  window.addEventListener('pagehide',function(){end('Выход из YouTube.');});
})();

(function () {
  'use strict';
  if (top !== self || location.origin !== 'https://www.youtube.com' || window.__fullDubTest) return;
  window.__fullDubTest = true;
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
    if (word(v, stsd, 4) !== 1 || entries.length !== 1 || entries[0].type !== 'mp4a') throw Error('нужен открытый AAC, а в ролике '+(entries[0]?entries[0].type:'нет дорожки'));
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
  var pages = 'https://sunic007.github.io', channel = pages + '/yt-dub-test/embed-v1.html';
  var mediaURLs = new WeakMap(), tracks = new WeakMap(), protectedSources=new WeakMap();
  document.addEventListener('encrypted',function(e){protectedSources.set(e.target,e.target.currentSrc);},true);
  var active = null, audioContext = null;
  document.addEventListener('securitypolicyviolation',function(e){
    if(active && String(e.blockedURI||'').indexOf('sunic007.github.io')>=0)end('YouTube запретил встроенное окно озвучки.');
  });
  var panel = document.createElement('div');
  panel.id = 'minute-dub-status';
  panel.style.cssText = 'position:fixed;bottom:7%;left:5%;max-width:75%;z-index:2147483647;background:#151927;color:#f7f7ff;border-left:5px solid #b4adff;padding:.6em 1em;border-radius:10px;font:500 24px/1.4 system-ui,sans-serif;font-size:clamp(20px,1.7vw,40px);pointer-events:none';
  var label = 'Зелёная кнопка — настроить озвучку.';
  var lastStats = '', previousPanelText = '', previousTransient = false, panelTimer;
  var languages=['ru','uz','en'], names={ru:'Русский',uz:'Узбекский',en:'Английский'};
  function cycleLanguage(s){
    if(!s.canSwitch || !valid(s))return;
    s.target=languages[(languages.indexOf(s.target||s.language)+1)%languages.length];
    if(!s.switching){
      s.switching=true;
      releaseAudio(s,false);s.replies=[];
    }
    clearTimeout(s.languageTimer);
    s.languageTimer=setTimeout(function(){
      if(active!==s || !valid(s) || !s.geminiReady)return;
      if(!s.outstanding && s.target===s.language){
        s.switching=false;draw();pump(s);return;
      }
      if(s.outstanding && s.target===s.outstanding.target)return;
      var revision=++s.revision;
      s.outstanding={target:s.target,revision:revision};
      s.busy=0;s.switchDeadline=Date.now()+20000;
      try{post(s,'setLanguage',{language:s.target,revision:revision});}catch(e){end('Не удалось сменить язык.');}
    },500);
    draw();
  }
  function stats(s) {
    return s.played ? 'Озвучено фраз: '+s.played : '';
  }
  function draw() {
    panel.style.display=active && active.frameVisible?'none':'';
    if(document.body && !panel.parentNode)document.body.appendChild(panel);
    var text=label;
    if(active && active.running && !active.rotatingUntil && !active.video.paused &&
        !active.sent && Date.now()-active.started>3000){
      var b=active.video.buffered,ahead=0;
      for(var i=0;i<b.length;i++)if(b.start(i)<=active.video.currentTime && b.end(i)>=active.video.currentTime)ahead=b.end(i)-active.video.currentTime;
      text='Ожидаем новые AAC-фрагменты. В буфере ролика '+Math.ceil(ahead)+' с. Красная — стоп.';
      if(lastAudioType && !/^audio\/mp4/i.test(lastAudioType))text='Звук этого ролика в формате '+lastAudioType+', он пока не поддерживается. Красная — стоп.';
    }
    if(active && active.canSwitch)text=active.switching?'Меняем язык: '+names[active.target]+'…':text+' Жёлтая — язык: '+names[active.language]+'.';
    var message=text+(!active && lastStats?' '+lastStats:'');
    var transient=!active || Boolean(!active.switching && active.running && active.sent && !active.video.paused && !active.rotatingUntil);
    if(message===previousPanelText && transient===previousTransient)return;
    previousTransient=transient;
    previousPanelText=message;
    clearTimeout(panelTimer);
    panel.textContent=message;
    panel.style.opacity='1';
    if(transient){
      panelTimer=setTimeout(function(){panel.style.opacity='0';},7500);
    }
  }
  draw(); document.addEventListener('DOMContentLoaded', draw);
  function post(s, kind, extra, transfer) {
    s.peer.postMessage(Object.assign({kind:kind,id:s.id},extra),pages,transfer||[]);
  }
  var frameShown='position:fixed;left:0;top:0;width:100%;height:100%;border:0;z-index:2147483646;background:#101426';
  var frameHidden='position:fixed;left:0;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none;z-index:-1';
  function focusPlayer(s){
    try{s.frame.blur();}catch(e){}
    try{window.focus();}catch(e){}
    try{if(s.previousFocus && s.previousFocus.isConnected)s.previousFocus.focus();}catch(e){}
  }
  // The settings page lives in a frame of this same window, so no TV window switch is needed.
  function hideFrame(s){
    if(!s.frame || !s.frameVisible)return;
    s.frameVisible=false;s.frame.style.cssText=frameHidden;s.frame.tabIndex=-1;
    focusPlayer(s);s.manualReturn=true;draw();
  }
  function dropFrame(s){
    if(!s.frame)return;
    var visible=s.frameVisible;s.frameVisible=false;
    if(visible)focusPlayer(s);
    var keep=document.activeElement;
    try{s.frame.remove();}catch(e){}
    s.frame=null;
    // Detaching a frame can clear focus in the TV browser; give it back to the player UI.
    try{if(keep && keep!==document.body && keep.isConnected && document.activeElement!==keep)keep.focus();}catch(e){}
  }
  function end(reason, notify) {
    var s=active;if(!s)return;
    active=null;
    clearInterval(s.timer);clearTimeout(s.languageTimer);
    unlisten(s);
    releaseAudio(s,false);
    s.decoded=s.voice=null;
    s.replies=[];

    if(notify!==false && s.peer) {try{post(s,'stop',{detail:reason});}catch(e){}}
    s.pending=[]; s.busy=0; s.decoding=false;
    dropFrame(s);
    lastStats=stats(s);label='Перевод завершён. '+reason+' Зелёная — настройки.';draw();
  }
  function unlisten(s){
    if(!s.video)return;
    s.video.removeEventListener('seeking', s.interrupt);
    s.video.removeEventListener('emptied', s.interrupt);
    s.video.removeEventListener('encrypted', s.interrupt);
    s.video.removeEventListener('ended', s.interrupt);
    s.video.removeEventListener('ratechange', s.interrupt);
    s.video.removeEventListener('pause', s.onPause);
    s.video.removeEventListener('playing', s.onPlay);
    s.video.removeEventListener('waiting', s.onPause);
  }
  function watchId(video) {
    var url = location.hash.indexOf('#/')===0 ? new URL(location.hash.slice(1),location.origin) : new URL(location.href);
    var route=url.searchParams.get('v');
    if(!route){var match=/\/(?:shorts|live|watch)\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(url.pathname);route=match&&match[1];}
    var player=video.closest('#movie_player, .html5-video-player'), current='';
    try{current=player && player.getVideoData().video_id;}catch(e){}
    if(route && current && route!==current)return '';
    if(location.hash && !route && !/watch|live|shorts/i.test(url.pathname))return '';
    var id=route||current;
    return typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id)?id:'';
  }
  function selectedLanguage(video){
    var tracks=video.audioTracks, enabled=null;
    if(tracks)for(var i=0;i<tracks.length;i++){
      if(!tracks[i].enabled)continue;
      if(enabled)return '';
      enabled=tracks[i];
    }
    var tag=enabled && enabled.language;
    if(typeof tag!=='string' || /^(und|mis|mul|zxx)(-|$)/i.test(tag) || !/^[a-z]{2,3}(?:-[a-z0-9]+)*$/i.test(tag))return '';
    var base=tag.split('-')[0].toLowerCase();
    return ({rus:'ru',eng:'en',uzb:'uz'})[base] || base;
  }
  function identify(s) {
    var videos=document.querySelectorAll('video'), current=null;
    for(var i=0;i<videos.length;i++){
      var v=videos[i];
      if(!v.isConnected || !v.currentSrc || v.ended || v.paused && v!==s.video)continue;
      if(current)return null;
      current=v;
    }
    if(!current || current.mediaKeys || protectedSources.get(current)===current.currentSrc || current.seeking || current.playbackRate!==1 || !Number.isFinite(current.currentTime))return null;
    var id=watchId(current);
    if(!id || s.previousSource===current.currentSrc && s.previousId!==id)return null;
    return {video:current,id:id,src:current.currentSrc,lang:selectedLanguage(current)};
  }
  function sameTrack(s,t){return t && t.video===s.video && t.id===s.watchId && t.src===s.source && t.lang===s.sourceLanguage;}
  function resetTrack(s,t){
    unlisten(s);releaseAudio(s,false);
    if(s.source){s.previousSource=s.source;s.previousId=s.watchId;}
    s.pending=[];s.bytes=0;s.busy=0;s.decoding=false;s.decoded=null;s.replies=[];s.track=null;s.waitingMedia=false;
    s.running=false;s.trackAck=false;s.video=t?t.video:null;s.watchId=t?t.id:'';s.source=t?t.src:'';
    s.sourceLanguage=t?t.lang:'';s.epoch++;s.trackDeadline=Date.now()+20000;
    post(s,'trackChanged',{epoch:s.epoch,active:!!t,sourceLanguage:s.sourceLanguage||null});
    label=t?'Подготавливаем дорожку нового ролика.':'Озвучка готова. Откройте ролик.';draw();
  }
  function valid(s) {
    if(active!==s)return false;
    var now=Date.now();
    if(s.video && !sameTrack(s,identify(s))){resetTrack(s,null);return false;}
    if(!s.peer || !s.frame || !s.frame.isConnected)end('Окно озвучки закрыто.');
    else if(!s.lastBeat && now-s.created>15000)end('Встроенное окно озвучки не ответило.');
    else if(s.trackDeadline && now>=s.trackDeadline)end('Смена ролика не подтверждена.');
    else if(now>=s.deadline)end('Время ввода ключа истекло.');
    else if(s.geminiReady && now-s.lastBeat>6500)end('Окно перевода приостановлено или потеряло связь.');
    else if(s.running && (s.video.playbackRate!==1 || s.video.seeking))end('Перемотка или изменение скорости.');
    else if(s.running && (!Number.isFinite(s.video.currentTime) || now < s.lastTick || now-s.lastTick>6500))end('Прерван ход часов воспроизведения.');
    else if(s.switchDeadline && now>=s.switchDeadline)end('Смена языка не подтверждена.');
    else if(!s.switching && s.rotatingUntil && now>=s.rotatingUntil)end('Не удалось возобновить соединение.');
    else if(s.busy && !s.rotatingUntil && now>=s.turnDeadline)end('Gemini не ответил вовремя.');
    return active===s;
  }

  // Copy only selected, clear media after the viewer explicitly arms this module.
  /*ACC-BEGIN*/
  // The player may append an init segment and media in one call, several fragments at once,
  // or one fragment split over several calls. Rebuild whole top-level boxes before parsing.
  function joinBytes(x,y){
    if(!x || !x.length)return y;
    var out=new Uint8Array(x.length+y.length);out.set(x,0);out.set(y,x.length);return out;
  }
  function feedBytes(record,bytes,onInit,onFragment){
    var acc=joinBytes(record.acc,bytes);record.acc=null;
    if(acc.length>8*1024*1024){record.moof=record.ftyp=null;return;}
    var v=new DataView(acc.buffer,acc.byteOffset,acc.byteLength),pos=0;
    while(acc.length-pos>=8){
      var size=v.getUint32(pos),head=8,type=String.fromCharCode(acc[pos+4],acc[pos+5],acc[pos+6],acc[pos+7]);
      if(size===1){
        if(acc.length-pos<16)break;
        size=v.getUint32(pos+8)*4294967296+v.getUint32(pos+12);head=16;
      }
      if(!/^[A-Za-z0-9 ]{4}$/.test(type) || size<head || size>16*1024*1024){
        // Not at a box boundary: drop this data and wait for the next clean append.
        record.moof=record.ftyp=null;return;
      }
      if(acc.length-pos<size)break;
      var box=acc.subarray(pos,pos+size);
      if(type==='ftyp')record.ftyp=box.slice();
      else if(type==='moov'){onInit(joinBytes(record.ftyp,box.slice()));record.ftyp=null;record.moof=null;}
      else if(type==='moof')record.moof=box.slice();
      else if(type==='mdat'){
        if(record.moof){var frag=joinBytes(record.moof,box);record.moof=null;onFragment(frag);}
      }
      pos+=size;
    }
    if(pos<acc.length)record.acc=acc.slice(pos);
  }
  /*ACC-END*/
  var lastAudioType='';
  function attachBuffer(buffer, media) {
    var record={media:media, init:null,clock:null,queue:[],acc:null,moof:null,ftyp:null,bad:0,initError:''}; tracks.set(buffer,record);
    function setInit(bytes){
      try{
        var clock=new FragmentClock();clock.init(bytes);
        if(active && active.running && active.track===record && record.init && (record.init.length!==bytes.length ||
          record.init.some(function(byte,i){return byte!==bytes[i];})))end('Инициализация дорожки изменилась.');
        record.init=bytes;record.clock=clock;record.initError='';record.bad=0;
      }catch(e){
        record.init=record.clock=null;record.initError=String(e && e.message || e);
        if(active && active.running && mediaURLs.get(media)===active.source)end('Звуковая дорожка не подходит: '+record.initError+'.');
      }
    }
    function fragment(bytes,item){
      var s=active;
      if(!s || !s.running || item.epoch!==s.epoch || mediaURLs.get(media)!==s.source || !valid(s))return;
      if(!item.scale){end('Неподдерживаемая шкала MSE.');return;}
      if(!record.clock || !record.init){
        end(record.initError?'Звуковая дорожка не подходит: '+record.initError+'.':'Пропущена инициализация AAC. Перезапустите ролик.');return;
      }
      if(s.track && s.track!==record){end('Смена AAC-дорожки.');return;}
      s.track=record;
      var t;
      try{t=record.clock.inspect(bytes);}
      catch(e){
        // One odd fragment must not end the session; a run of them means an unsupported stream.
        s.skipped++;
        if(++record.bad>=8)end('Неподдерживаемый AAC-фрагмент: '+String(e && e.message || e)+'.');
        return;
      }
      record.bad=0;
      if(t.kind==='duplicate'){s.duplicates++;return;}
      if(t.kind==='overlap'){s.skipped++;return;}
      if(t.kind==='gap')s.gaps++;
      var start=t.startSec, finish=t.endSec;
      if(finish<=s.video.currentTime-0.75){s.skipped++;return;}
      while(s.pending.length && s.pending[0].end<s.video.currentTime-0.75)discardHead(s);
      if(s.pending.length>=12 || s.bytes+bytes.length>6*1024*1024){s.skipped++;s.droppedSeconds+=Math.max(0,finish-Math.max(start,s.mediaStart));return;}
      s.pending.push({start:start,end:finish,record:record,bytes:bytes});
      s.bytes+=bytes.length; pump(s);
    }
    buffer.addEventListener('update',function(){
      var items=record.queue;record.queue=[];
      items.forEach(function(item){
        try{feedBytes(record,item.bytes,setInit,function(bytes){fragment(bytes,item);});}
        catch(e){record.acc=record.moof=record.ftyp=null;}
      });
    });
    function failed(){
      record.queue=[];record.acc=record.moof=record.ftyp=null;
      if(active && active.running && active.track===record)end('MSE прервал фрагмент.');
    }
    buffer.addEventListener('abort',failed);buffer.addEventListener('error',failed);
  }
  try{
    var createURL=URL.createObjectURL, add=MediaSource.prototype.addSourceBuffer, append=SourceBuffer.prototype.appendBuffer;
    URL.createObjectURL=function(obj){var url=createURL.apply(this,arguments);if(obj instanceof MediaSource)mediaURLs.set(obj,url);return url;};
    MediaSource.prototype.addSourceBuffer=function(type){
      var sb=add.apply(this,arguments);
      if(/^audio\//i.test(type))lastAudioType=String(type).slice(0,60);
      if(/^audio\/mp4/i.test(type))attachBuffer(sb,this);
      return sb;
    };
    SourceBuffer.prototype.appendBuffer=function(input){
      var result=append.apply(this,arguments);
      try{
        var rec=tracks.get(this);if(!rec)return result;
        var view=ArrayBuffer.isView(input)?new Uint8Array(input.buffer,input.byteOffset,input.byteLength):new Uint8Array(input);
        if(!view.length || view.length>4*1024*1024 || rec.queue.length>=16){rec.acc=rec.moof=rec.ftyp=null;return result;}
        rec.queue.push({bytes:view.slice(),epoch:active?active.epoch:-1,
          scale:this.mode==='segments' && this.timestampOffset===0 && this.appendWindowStart===0 && this.appendWindowEnd===Infinity});
      }catch(e){if(active && active.running)end('Ошибка чтения MSE.');}
      return result;
    };
  }catch(e){label='Перехват открытого AAC недоступен.';draw();return;}

  function discardHead(s) {
    var item=s.pending.shift();
    s.bytes-=item.bytes.length;s.skipped++;
    s.droppedSeconds+=Math.max(0,item.end-Math.max(item.start,s.mediaStart));
  }
  function pump(s) {
    if(!valid(s) || !s.running || s.switching || s.busy || s.decoding || s.rotatingUntil ||
        s.replies.length>=2 || s.video.paused || s.waitingMedia)return;
    var now=s.video.currentTime;
    if(s.decoded){
      var d=s.decoded;
      var from=Math.max(d.next,s.mediaStart,now-0.75);
      if(from>d.next+0.002)s.droppedSeconds+=Math.min(from,d.end)-d.next;
      // Translate ahead while keeping consecutive turns tied to the source timeline.
      if(from>d.end-1/16000){s.decoded=null;s.skipped++;return;}
      if(from>now+3)return;
      var to=Math.min(from+4,d.end),count=Math.floor((to-from)*16000);
      if(!count){s.decoded=null;return;}
      var channels=[],pcm=new Int16Array(count);
      for(var c=0;c<d.audio.numberOfChannels;c++)channels.push(d.audio.getChannelData(c));
      for(var i=0;i<count;i++){
        var pos=Math.min(d.audio.length-1,Math.floor((from-d.start+i/16000)*d.audio.sampleRate)),val=0;
        for(var j=0;j<channels.length;j++)val+=channels[j][pos];
        pcm[i]=Math.round(Math.max(-1,Math.min(1,val/channels.length))*32767);
      }
      d.next=from+count/16000;if(d.end-d.next<=1/16000)s.decoded=null;
      s.busy=++s.sent;s.sentSeconds+=count/16000;s.requestAt=Date.now();s.turnDeadline=s.requestAt+14000;
      s.clipEnd=from+count/16000;s.clipStart=from;
      try{post(s,'clip',{epoch:s.epoch,sourceLanguage:s.sourceLanguage||null,seq:s.busy,pcm:pcm.buffer},[pcm.buffer]);}catch(e){end('Передача прервана.');}
      draw();return;
    }
    while(s.pending.length && s.pending[0].end<=now-0.75)discardHead(s);
    if(!s.pending.length || s.pending[0].start>now+3)return;
    var epoch=s.epoch,item=s.pending.shift();s.bytes-=item.bytes.length;
    var encoded=new Uint8Array(item.record.init.length+item.bytes.length);
    encoded.set(item.record.init);encoded.set(item.bytes,item.record.init.length);s.decoding=true;
    function failed(){if(active===s && epoch===s.epoch){s.decoding=false;s.skipped++;s.droppedSeconds+=item.end-item.start;draw();}}
    try{
      audioContext.decodeAudioData(encoded.buffer,function(ab){
        if(!valid(s) || epoch!==s.epoch)return;
        s.decoding=false;
        if(ab.length*ab.numberOfChannels*4>32*1024*1024){failed();return;}
        s.decoded={audio:ab,start:item.start,next:item.start,end:Math.min(item.end,item.start+ab.duration)};
        pump(s);
      },failed);
    }catch(e){failed();}
  }
  function restoreVolume(s){
    clearTimeout(s.duckTimer);s.duckTimer=0;
    if(!s.duck)return;
    var snapshot=s.duck;s.duck=null;
    // Preserve manual changes made while translated speech was playing.
    if(Math.abs(s.video.volume-snapshot.applied)<0.0001){
      try{s.video.volume=snapshot.original;}catch(e){}
    }
  }
  function duck(s){
    if(active!==s || !s.node || s.duck || s.video.paused || s.video.muted)return;
    var original=s.video.volume,applied=original*0.25;
    try{s.video.volume=applied;s.duck={original:original,applied:applied};}catch(e){}
  }
  function releaseAudio(s,resume){
    var voice=s.voice,node=s.node;
    if(node){
      node.onended=null;
      if(resume && voice){
        voice.offset+=Math.max(0,audioContext.currentTime-voice.scheduled);
        if(voice.offset<voice.pcm.byteLength/48000)s.replies.unshift(voice);
      }
      try{node.stop();}catch(e){}
      try{node.disconnect();}catch(e){}
    }
    s.voice=s.node=null;restoreVolume(s);
  }
  function playNext(s){
    if(!valid(s) || !s.running || s.switching || s.node || s.video.paused || s.waitingMedia)return;
    while(s.replies.length && s.video.currentTime-s.replies[0].end>4){s.replies.shift();s.skipped++;}
    if(!s.replies.length)return;
    var v=s.replies.shift(),pcm=new Int16Array(v.pcm);
    if(audioContext.state!=='running'){s.replies.unshift(v);return;}
    try{
      var ab=audioContext.createBuffer(1,pcm.length,24000),out=ab.getChannelData(0);
      for(var i=0;i<pcm.length;i++)out[i]=pcm[i]/32768;
      var node=audioContext.createBufferSource();node.buffer=ab;node.connect(audioContext.destination);
      var mediaNow=s.video.currentTime,wait=Math.max(0,v.start-mediaNow);
      v.scheduled=audioContext.currentTime+wait;s.node=node;s.voice=v;
      node.onended=function(){
        if(active===s && s.node===node){
          restoreVolume(s);node.disconnect();s.voice=s.node=null;playNext(s);pump(s);
        }
      };
      node.start(v.scheduled,v.offset);
      if(wait>0.01)s.duckTimer=setTimeout(function(){if(s.node===node)duck(s);},wait*1000);
      else duck(s);
      if(!v.offset){s.played++;s.lag=mediaNow+wait-v.start;s.maxLag=Math.max(s.maxLag,s.lag);}
    }catch(e){end('Не удалось воспроизвести перевод.');}
  }
  function recordDeparture(){
    if(active){active.sawDeparture=true;active.manualReturn=false;}
  }
  window.addEventListener('blur',recordDeparture);
  document.addEventListener('visibilitychange',function(){if(document.hidden)recordDeparture();});
  function tick(s){
    if(!valid(s))return;
    if(s.frameVisible && document.activeElement!==s.frame){try{s.frame.focus();}catch(e){}}
    s.lastTick=Date.now();
    if(Date.now()-s.beatAt>=950){
      try{post(s,'beat',{yellow:true,multiVideo:true});}catch(e){end('Окно недоступно.');return;}
      s.beatAt=Date.now();draw();
    }
    var foreground=document.visibilityState==='visible' && document.hasFocus();
    if(!foreground)s.sawDeparture=true;
    var returned=s.manualReturn || (s.sawDeparture && foreground);
    if(s.returnRequested && returned && !s.returnAck){
      s.returnAck=true;post(s,'returnedFocus',{home:!s.video,paused:!s.video || s.video.paused});
      if(s.running)post(s,'playbackStarted');
    }
    if(s.geminiReady && s.returnRequested && returned)s.authorized=true;
    if(!s.running && s.authorized){
      s.deadline=Infinity;
      var candidate=identify(s);
      if(!candidate){label='Озвучка готова. Откройте ролик с подтверждённой открытой дорожкой.';draw();return;}
      if(!sameTrack(s,candidate)){resetTrack(s,candidate);return;}
      if(!s.trackAck)return;
      if(s.sourceLanguage && s.sourceLanguage===s.language){label='Ролик уже звучит на выбранном языке.';draw();return;}
      var video=s.video;
      if(video.paused)return;
      ['seeking','emptied','encrypted','ended','ratechange'].forEach(function(ev){video.addEventListener(ev,s.interrupt);});
      video.addEventListener('pause',s.onPause);video.addEventListener('waiting',s.onPause);video.addEventListener('playing',s.onPlay);
      s.deadline=Infinity;s.running=true;s.started=s.lastTick=Date.now();s.mediaStart=s.video.currentTime;
      label='Gemini подключён. Перевод включён. Красная — остановить.';post(s,'playbackStarted');draw();
    }
    if(s.running){playNext(s);pump(s);}
  }
  function start(){
    var id=Array.from(crypto.getRandomValues(new Uint8Array(16)),function(x){return ('0'+x.toString(16)).slice(-2);}).join('');
    var peer;
    try{
      var AC=window.AudioContext||window.webkitAudioContext;
      audioContext=audioContext||new AC();audioContext.resume().catch(function(){});
      var previousFocus=document.activeElement;
      var frame=document.createElement('iframe');
      frame.setAttribute('allow','autoplay');
      frame.style.cssText=frameShown;
      frame.src=channel+'#'+id;
      (document.body||document.documentElement).appendChild(frame);
      peer=frame.contentWindow;
    }catch(e){}
    if(!peer || !frame){label='Встроенное окно озвучки недоступно.';draw();return;}
    var s={id:id,peer:peer,frame:frame,frameVisible:true,previousFocus:previousFocus,created:Date.now(),epoch:0,watchId:'',source:'',video:null,running:false,deadline:Date.now()+180000,
      lastBeat:0,beatAt:0,pending:[],bytes:0,sent:0,sentSeconds:0,played:0,skipped:0,gaps:0,duplicates:0,latency:0,lag:0,maxLag:0,droppedSeconds:0,
      busy:0,decoding:false,node:null,track:null,mediaStart:0,decoded:null,replies:[],
      voice:null,duck:null,duckTimer:0,rotatingUntil:0,totalRtt:0,received:0,silent:0,waitingMedia:false};
    active=s;
    s.interrupt=function(){if(active===s && s.video)resetTrack(s,null);};
    s.onPause=function(){
      if(active!==s || !s.running)return;
      s.waitingMedia=true;releaseAudio(s,true);
      label='Перевод на паузе. Продолжите воспроизведение ролика.';draw();
    };
    s.onPlay=function(){
      if(active!==s)return;
      s.waitingMedia=false;
      if(s.running){label='Gemini подключён. Перевод включён. Красная — остановить.';playNext(s);pump(s);draw();}
    };
    frame.onload=function(){if(active===s && s.frameVisible){try{frame.focus();}catch(e){}}};
    try{frame.focus();}catch(e){}
    label='Gemini: подключение…';draw();
    s.timer=setInterval(function(){tick(s);},200);
  }
  window.addEventListener('message',function(e){
    var s=active,m=e.data;
    if(!s || !m || e.source!==s.peer || e.origin!==pages || m.id!==s.id)return;
    if(m.kind==='stop'){
      var reasons={quota:'Google ограничил квоту или частоту запросов.',rate_limit:'Google временно ограничил частоту запросов.',expired:'Google сообщил, что срок действия ключа истёк.',access:'Google не разрешил доступ к Gemini.',return_failed:'Телевизор не подтвердил возврат к ролику. Озвучка остановлена.',manual:'Остановлено пользователем.',network:'Связь с Gemini прервана.',timeout:'Истекло время ожидания.',background:'Окно перевода приостановлено или потеряло связь.',auth:'Google отклонил подключение.'};
      end(reasons[m.reason] || 'Сеанс завершён в окне перевода.',false);return;
    }
    if(!valid(s))return;
    if(m.kind==='beat'){s.lastBeat=Date.now();return;}
    if(m.kind==='returnRequested'){s.returnRequested=true;s.returnAck=false;hideFrame(s);return;}
    if(m.kind==='ready' && !s.geminiReady){
      if(m.multiVideo!==true){end('Обновите страницу озвучки для режима просмотра.');return;}
      s.canSwitch=m.canSwitch===true && languages.indexOf(m.language)>=0;
      s.language=s.target=s.canSwitch?m.language:null;s.revision=0;
      s.lastBeat=Date.now();s.geminiReady=true;s.deadline=Date.now()+60000;
      label='Gemini подключён. Зелёная — продолжить просмотр.';draw();return;
    }
    if(m.kind==='trackReady' && s.trackDeadline && m.epoch===s.epoch){s.trackAck=true;s.trackDeadline=0;s.rotatingUntil=0;return;}
    if(m.kind==='languageReady'){
      var change=s.outstanding;
      if(!change || m.language!==change.target || m.revision!==change.revision)return;
      s.outstanding=null;s.switchDeadline=0;s.rotatingUntil=0;s.language=m.language;
      if(s.running && s.sourceLanguage===s.language)resetTrack(s,null);
      s.switching=s.target!==s.language;draw();pump(s);return;
    }
    if(m.kind==='rotating' && s.geminiReady){
      if(!s.rotatingUntil)s.rotatingUntil=Date.now()+25000;
      label='Gemini возобновляет соединение…';draw();return;
    }
    if(m.kind==='rotated' && s.rotatingUntil){
      s.rotatingUntil=0;if(s.busy)s.turnDeadline=Date.now()+14000;
      label='Gemini подключён. Перевод включён. Красная — остановить.';draw();return;
    }
    if(m.kind!=='reply' || m.epoch!==s.epoch || !s.running || !s.busy || m.seq!==s.busy)return;
    s.busy=0;s.latency=(Date.now()-s.requestAt)/1000;s.totalRtt+=s.latency;s.received++;
    if(s.switching){s.skipped++;return;}
    if(m.silent===true){s.silent++;pump(s);draw();return;}
    if(!(m.pcm instanceof ArrayBuffer) || m.pcm.byteLength===0 || m.pcm.byteLength%2 || m.pcm.byteLength>960000){
      end('Недопустимый формат ответа.');return;
    }
    if(s.video.currentTime-s.clipEnd>4 || s.replies.length>=2){s.skipped++;draw();return;}
    s.replies.push({start:s.clipStart,end:s.clipEnd,pcm:m.pcm,offset:0});
    playNext(s);pump(s);draw();
  });
  document.addEventListener('keydown',function(e){
    if(active && active.frameVisible){
      e.preventDefault();e.stopImmediatePropagation();
      if(e.keyCode===403 && !e.repeat)end('Остановлено с пульта.');
      else{try{active.frame.focus();}catch(err){}}
      return;
    }
    if(e.repeat || (e.keyCode!==403 && e.keyCode!==404 && e.keyCode!==405))return;
    if(e.keyCode===405 && (!e.isTrusted || !active || !active.canSwitch))return;
    e.preventDefault();e.stopImmediatePropagation();
    if(active){
      if(e.keyCode===405)cycleLanguage(active);
      else if(e.keyCode===403)end('Остановлено с пульта.');
      else if(e.isTrusted && (active.geminiReady || active.returnRequested)){
        active.manualReturn=true;active.returnRequested=true;active.returnAck=false;
        previousPanelText='';
        tick(active);draw();
      }
    }
    else if(e.keyCode===404 && e.isTrusted)start();
  },true);
  window.addEventListener('pagehide',function(){end('Выход из YouTube.');});
})();

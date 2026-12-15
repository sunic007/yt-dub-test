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
    if (kind !== 'duplicate') {
      this.next = end; this.recent.add(key);
      if (this.recent.size > 256) this.recent.delete(this.recent.values().next().value);
    }
    return {kind: kind, trackId: this.trackId, timescale: this.timescale, startTicks: start, endTicks: end,
      startSec: start / this.timescale, endSec: end / this.timescale, gapSec: Math.max(0, delta) / this.timescale};
  };

  return AacFragmentClock;
})();
  var pages = 'https://sunic007.github.io', channel = pages + '/yt-dub-test/embed-v5.html';
  var mediaURLs = new WeakMap(), tracks = new WeakMap(), protectedSources=new WeakMap();
  document.addEventListener('encrypted',function(e){protectedSources.set(e.target,e.target.currentSrc);},true);
  var active = null, audioContext = null;
  document.addEventListener('securitypolicyviolation',function(e){
    if(active && String(e.blockedURI||'').indexOf('sunic007.github.io')>=0)end('YouTube запретил встроенное окно озвучки.');
  });
  var panel = document.createElement('div');
  panel.id = 'minute-dub-status';
  panel.style.cssText = 'position:fixed;bottom:7%;left:5%;max-width:60%;z-index:2147483647;background:#151927;color:#f7f7ff;border-left:5px solid #b4adff;padding:.6em 1em;border-radius:10px;font:500 20px/1.35 system-ui,sans-serif;font-size:clamp(16px,1.25vw,30px);pointer-events:none';
  var label = 'Зелёная кнопка — перевод.';
  var lastStats = '', previousPanelText = '', previousTransient = false, panelTimer;
  var languages=['ru','uz','en'], names={ru:'Русский',uz:'Узбекский',en:'Английский'};
  function cycleLanguage(s){
    if(!s.canSwitch || !valid(s))return;
    s.usageNote='';
    s.target=languages[(languages.indexOf(s.target||s.language)+1)%languages.length];
    if(!s.switching){
      s.switching=true;
      releaseAudio(s);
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
      s.switchDeadline=Date.now()+20000;
      try{post(s,'setLanguage',{language:s.target,revision:revision});}catch(e){end('Не удалось сменить язык.');}
    },500);
    draw();
  }
  // Usage estimate. Google bills Live audio at 25 tokens per second; the prices are the published
  // paid-tier rates of the Live Translate models (USD per 1M audio tokens). On the free tier the
  // same tokens count against the project's limits instead of money.
  var TOKENS_PER_SECOND=25, PRICE_IN=3.5, PRICE_OUT=21;
  function minutesText(sec){return sec<90?Math.round(sec)+' с':Math.round(sec/60)+' мин';}
  function costText(inSec,outSec){
    var cost=(inSec*PRICE_IN+outSec*PRICE_OUT)*TOKENS_PER_SECOND/1e6;
    return '≈$'+cost.toFixed(cost<1?2:1);
  }
  function today(){var d=new Date();return d.getFullYear()+'-'+(d.getMonth()+1)+'-'+d.getDate();}
  function dayTotals(){
    try{var t=JSON.parse(localStorage.getItem('ytDubUsage'));if(t && t.day===today() && t.inSec>=0 && t.outSec>=0)return t;}catch(e){}
    return {day:today(),inSec:0,outSec:0};
  }
  function saveUsage(s){
    // add what this session used since the last save to today's total
    var t=dayTotals();
    t.inSec+=s.sentSeconds-s.savedIn;t.outSec+=s.voiceSeconds-s.savedOut;
    s.savedIn=s.sentSeconds;s.savedOut=s.voiceSeconds;
    try{localStorage.setItem('ytDubUsage',JSON.stringify(t));}catch(e){}
    return t;
  }
  function noteUsage(s){
    var t=saveUsage(s);
    s.usageNote=' · сеанс '+minutesText(s.sentSeconds)+' '+costText(s.sentSeconds,s.voiceSeconds)+' · сегодня '+costText(t.inSec,t.outSec);
  }
  function stats(s) {
    if(!(s.sentSeconds>=1))return '';
    var t=saveUsage(s);
    return 'Сеанс '+minutesText(s.sentSeconds)+' '+costText(s.sentSeconds,s.voiceSeconds)+' · сегодня '+costText(t.inSec,t.outSec)+'.';
  }
  function runLabel(s){return 'Перевод: '+(names[s.language]||'включён');}
  function draw() {
    panel.style.display=active && active.frameVisible?'none':'';
    if(document.body && !panel.parentNode)document.body.appendChild(panel);
    var text=label;
    if(chooser)text=chooserText();
    if(!chooser && active && active.running && !active.rotatingUntil && !active.video.paused &&
        !active.sent && Date.now()-active.started>3000){
      var b=active.video.buffered,ahead=0;
      for(var i=0;i<b.length;i++)if(b.start(i)<=active.video.currentTime && b.end(i)>=active.video.currentTime)ahead=b.end(i)-active.video.currentTime;
      text='Ждём звук ролика… '+Math.ceil(ahead)+' с';
      if(lastAudioType && !/^audio\/mp4/i.test(lastAudioType))text='Звук этого ролика в формате '+lastAudioType+', он не поддерживается.';
    }
    if(!chooser && active && active.canSwitch)text=active.switching?'Меняем язык: '+names[active.target]+'…':text+(active.usageNote||'');
    var message=text+(!chooser && !active && lastStats?' '+lastStats:'');
    var transient=!chooser && (!active || Boolean(!active.switching && active.running && active.sent && !active.video.paused && !active.rotatingUntil));
    if(message===previousPanelText && transient===previousTransient)return;
    previousTransient=transient;
    previousPanelText=message;
    clearTimeout(panelTimer);
    panel.textContent=message;
    panel.style.opacity='1';
    if(transient){
      panelTimer=setTimeout(function(){panel.style.opacity='0';},5000);
    }
  }
  draw(); document.addEventListener('DOMContentLoaded', draw);
  function post(s, kind, extra, transfer) {
    s.peer.postMessage(Object.assign({kind:kind,id:s.id},extra),pages,transfer||[]);
  }
  var frameShown='position:fixed;left:0;top:0;width:100%;height:100%;border:0;z-index:2147483646;background:#101426';
  var frameHidden='position:fixed;left:0;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none;z-index:-1';
  var playerFocus=null;
  document.addEventListener('focusin',function(e){if(e.target && e.target.tagName!=='IFRAME')playerFocus=e.target;},true);
  function focusPlayer(s){
    try{s.frame.blur();}catch(e){}
    try{window.focus();}catch(e){}
    var target=playerFocus && playerFocus.isConnected?playerFocus:s.previousFocus;
    try{if(target && target.isConnected && target.tagName!=='IFRAME')target.focus();}catch(e){}
  }
  // The settings page lives in a frame of this same window, so no TV window switch is needed.
  function hideFrame(s){
    if(!s.frame)return;
    if(s.frameVisible){
      s.frameVisible=false;s.frame.style.cssText=frameHidden;s.frame.tabIndex=-1;
      focusPlayer(s);
    }
    s.manualReturn=true;draw();
  }
  // Only needed when a key has to be typed: the one time the full settings page is shown.
  function showFrame(s){
    if(!s.frame || s.frameVisible)return;
    if(document.activeElement && document.activeElement.tagName!=='IFRAME')s.previousFocus=document.activeElement;
    s.frameVisible=true;s.frame.style.cssText=frameShown;s.frame.tabIndex=0;
    try{s.frame.focus();}catch(e){}
    draw();
  }
  // Green opens a one-line menu in the status panel: before a session it starts translation,
  // during a session it changes settings on the fly.
  var chooser=null, swallowUntil=0;
  function menuRows(){
    var rows=[
      {title:'Перевод на',value:function(){return names[languages[chooser.language]];},
        step:function(d){chooser.language=(chooser.language+d+languages.length)%languages.length;}},
      {title:'Голос',value:function(){return voiceList[chooser.voice]||'авто';},
        step:function(d){chooser.voice=(chooser.voice+d+voiceList.length)%voiceList.length;}},
      {title:'Громкость перевода',value:function(){return gainLevels[gainIndex].name;},
        step:function(d){
          gainIndex=Math.max(0,Math.min(gainLevels.length-1,gainIndex+d));remember('ytDubGain',gainIndex);
          if(voiceBus && voiceBus.gain)voiceBus.gain.value=gainLevels[gainIndex].gain;
        }},
      {title:'Оригинал',value:function(){return duckModes[duckMode].name;},
        step:function(d){setDuck(active,(duckMode+d+duckModes.length)%duckModes.length);}}
    ];
    if(!active)rows.push({title:'Ключ Gemini',key:true,value:function(){return 'сменить';},step:function(){}});
    return rows;
  }
  function openChooser(){
    var language=0,s=active;
    var current=s && s.language || null;
    try{current=current||localStorage.getItem('ytDubLanguage');}catch(e){}
    if(languages.indexOf(current)>=0)language=languages.indexOf(current);
    var voice=s?Math.max(0,voiceList.indexOf(s.voice||'')):voiceIndex;
    chooser={row:0,language:language,voice:voice,usage:''};
    if(s && s.running){noteUsage(s);chooser.usage=s.usageNote;s.usageNote='';}
    armChooser();previousPanelText='';draw();
  }
  function armChooser(){
    clearTimeout(chooser.timer);
    chooser.timer=setTimeout(function(){chooser=null;previousPanelText='';draw();},active?12000:20000);
  }
  function closeChooser(){if(chooser){clearTimeout(chooser.timer);chooser=null;previousPanelText='';draw();}}
  function chooserText(){
    var rows=menuRows(),row=rows[Math.min(chooser.row,rows.length-1)];
    return row.title+':  ‹  '+row.value()+'  ›     ↑↓ ещё · OK — '+(row.key?'открыть':active?'готово':'включить')+chooser.usage;
  }
  function requestSettings(s){
    if(!s.canSwitch || !valid(s) || (s.target===s.language && s.voiceWanted===s.voice))return;
    s.switching=true;releaseAudio(s);
    var revision=++s.revision;
    s.outstanding={target:s.target,voice:s.voiceWanted,revision:revision};
    s.switchDeadline=Date.now()+20000;
    try{post(s,'setLanguage',{language:s.target,voice:s.voiceWanted,revision:revision});}catch(e){end('Не удалось сменить настройки.');}
    draw();
  }
  function chooserKey(e){
    var code=e.keyCode,rows=menuRows(),row=rows[Math.min(chooser.row,rows.length-1)];
    if(code===37 || code===39){row.step(code===39?1:-1);armChooser();draw();}
    else if(code===38 || code===40){chooser.row=(Math.min(chooser.row,rows.length-1)+(code===40?1:rows.length-1))%rows.length;armChooser();draw();}
    else if(code===13 || code===404){
      if(!e.isTrusted)return;
      var language=languages[chooser.language],voice=chooser.voice,s=active;
      closeChooser();
      if(row.key && !s){start({auto:false});return;}
      remember('ytDubLanguage',language);remember('ytDubVoice',voice);voiceIndex=voice;
      if(!s){start({auto:true,language:language});return;}
      s.target=language;s.voiceWanted=voiceList[voice];requestSettings(s);
    }
    else if(code===403){var live=active;closeChooser();if(live)end('Остановлено с пульта.');}
    else if(code===10009 || code===461 || code===27 || code===8)closeChooser();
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
    if(chooser){clearTimeout(chooser.timer);chooser=null;}
    clearInterval(s.timer);clearTimeout(s.languageTimer);
    unlisten(s);
    releaseAudio(s);
    s.decoded=null;
    if(notify!==false && s.peer) {try{post(s,'stop',{detail:reason});}catch(e){}}
    s.pending=[]; s.decoding=false;
    dropFrame(s);
    lastStats=stats(s);label='Перевод выключен.'+(reason && reason!=='Остановлено с пульта.'?' '+reason:'');draw();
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
    if(!current || current.mediaKeys || protectedSources.get(current)===current.currentSrc || current.seeking || current.playbackRate<0.5 || current.playbackRate>2 || !Number.isFinite(current.currentTime))return null;
    var id=watchId(current);
    if(!id || s.previousSource===current.currentSrc && s.previousId!==id)return null;
    return {video:current,id:id,src:current.currentSrc,lang:selectedLanguage(current)};
  }
  function sameTrack(s,t){return t && t.video===s.video && t.id===s.watchId && t.src===s.source && t.lang===s.sourceLanguage;}
  function resetTrack(s,t){
    unlisten(s);releaseAudio(s);
    if(s.source){s.previousSource=s.source;s.previousId=s.watchId;}
    s.pending=[];s.bytes=0;s.decoding=false;s.decoded=null;s.track=null;s.waitingMedia=false;s.streamPos=null;
    s.running=false;s.trackAck=false;s.video=t?t.video:null;s.watchId=t?t.id:'';s.source=t?t.src:'';
    s.sourceLanguage=t?t.lang:'';s.epoch++;s.trackDeadline=Date.now()+20000;
    post(s,'trackChanged',{epoch:s.epoch,active:!!t,sourceLanguage:s.sourceLanguage||null});
    s.usageNote='';label=t?'Подключаем перевод…':'Перевод готов. Откройте ролик.';draw();
  }
  function valid(s) {
    if(active!==s)return false;
    var now=Date.now();
    if(s.video && !sameTrack(s,identify(s))){resetTrack(s,null);return false;}
    if(!s.peer || !s.frame || !s.frame.isConnected)end('Окно озвучки закрыто.');
    else if(!s.lastBeat && now-s.created>15000)end('Встроенное окно озвучки не ответило.');
    else if(s.trackDeadline && now>=s.trackDeadline)end('Смена ролика не подтверждена.');
    else if(now>=s.deadline)end('Время ввода ключа истекло.');
    else if(s.geminiReady && now-s.lastBeat>15000)end('Окно перевода приостановлено или потеряло связь.');
    else if(s.switchDeadline && now>=s.switchDeadline)end('Смена языка не подтверждена.');
    else if(!s.switching && s.rotatingUntil && now>=s.rotatingUntil)end('Не удалось возобновить соединение.');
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
  var lastAudioType='', records=[];
  function attachBuffer(buffer, media) {
    var record={media:media, init:null,clock:null,queue:[],acc:null,moof:null,ftyp:null,bad:0,initError:'',ring:[],ringBytes:0}; tracks.set(buffer,record);
    records.push(record);if(records.length>4)records.shift();
    function setInit(bytes){
      try{
        var clock=new FragmentClock();clock.init(bytes);
        if(active && active.running && active.track===record && record.init && (record.init.length!==bytes.length ||
          record.init.some(function(byte,i){return byte!==bytes[i];})))end('Инициализация дорожки изменилась.');
        record.init=bytes;record.clock=clock;record.initError='';record.bad=0;record.ring=[];record.ringBytes=0;
      }catch(e){
        record.init=record.clock=null;record.initError=String(e && e.message || e);
        if(active && active.running && mediaURLs.get(media)===active.source)end('Звуковая дорожка не подходит: '+record.initError+'.');
      }
    }
    function fragment(bytes,item){
      var s=active, mine=!!s && mediaURLs.get(media)===s.source;
      if(!record.clock || !record.init){
        if(s && s.running && mine && valid(s))end(record.initError?'Звуковая дорожка не подходит: '+record.initError+'.':'Пропущена инициализация AAC. Перезапустите ролик.');
        return;
      }
      var t;
      try{t=record.clock.inspect(bytes);}
      catch(e){
        // One odd fragment must not end the session; a run of them means an unsupported stream.
        if(++record.bad>=8 && s && s.running && mine && valid(s))end('Неподдерживаемый AAC-фрагмент: '+String(e && e.message || e)+'.');
        return;
      }
      record.bad=0;
      if(t.kind==='duplicate')return;
      var jumped=t.kind==='overlap';
      if(jumped){record.ring=[];record.ringBytes=0;}
      var entry={start:t.startSec,end:t.endSec,record:record,bytes:bytes,scale:item.scale};
      record.ring.push(entry);record.ringBytes+=bytes.length;
      while(record.ring.length>40 || record.ringBytes>3*1024*1024)record.ringBytes-=record.ring.shift().bytes.length;
      if(!s || !s.running || !mine || !valid(s))return;
      if(!item.scale){end('Неподдерживаемая шкала MSE.');return;}
      if(s.track && s.track!==record){end('Смена AAC-дорожки.');return;}
      s.track=record;
      if(jumped){s.pending=[];s.bytes=0;s.decoded=null;s.streamPos=null;}
      if(entry.end<=s.video.currentTime-0.75)return;
      if(s.pending.length>=48 || s.bytes+bytes.length>6*1024*1024){s.skipped++;return;}
      s.pending.push(entry);s.bytes+=bytes.length;pump(s);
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

  // Streaming mode (same as the Gemini Live Translate guide): source audio goes out as a
  // continuous 16 kHz stream slightly ahead of playback, translated audio is played as it arrives.
  var LEAD=2.5, CHUNK=0.2;
  function adopt(s){
    // Start from fragments captured before playback was confirmed, so there is no start-up wait.
    for(var i=records.length-1;i>=0;i--){
      var r=records[i];
      if(mediaURLs.get(r.media)!==s.source || !r.init)continue;
      var now=s.video.currentTime;
      s.track=r;s.pending=r.ring.filter(function(f){return f.end>now-0.75;});
      s.bytes=s.pending.reduce(function(n,f){return n+f.bytes.length;},0);
      if(s.pending.some(function(f){return !f.scale;})){end('Неподдерживаемая шкала MSE.');}
      return;
    }
  }
  function pump(s) {
    if(!valid(s) || !s.running || s.switching || s.video.paused || s.waitingMedia)return;
    var now=s.video.currentTime, target=now+LEAD, budget=1.2;
    if(s.streamPos==null || s.streamPos<now-1)s.streamPos=Math.max(now-0.2,0);   // start, or fell behind: skip ahead
    while(budget>0 && s.streamPos<target){
      var d=s.decoded;
      if(!d || s.streamPos>=d.end-1/16000){
        s.decoded=null;
        if(s.decoding)return;
        while(s.pending.length && s.pending[0].end<=s.streamPos+0.001){var old=s.pending.shift();s.bytes-=old.bytes.length;}
        if(!s.pending.length)return;
        var item=s.pending[0];
        if(item.start>s.streamPos+0.05){
          if(item.start>=target)return;              // nothing loaded for this moment yet
          s.streamPos=item.start;
        }
        s.pending.shift();s.bytes-=item.bytes.length;
        decode(s,item);return;
      }
      var from=Math.max(s.streamPos,d.start), to=Math.min(from+CHUNK,d.end,target);
      var count=Math.floor((to-from)*16000);
      if(count<=0){
        if(to>=d.end-1/16000){s.streamPos=d.end;s.decoded=null;continue;}
        return;
      }
      var audio=d.audio, rate=audio.sampleRate, step=rate/16000, width=Math.max(1,Math.round(step));
      var channels=[],pcm=new Int16Array(count);
      for(var c=0;c<audio.numberOfChannels;c++)channels.push(audio.getChannelData(c));
      for(var i=0;i<count;i++){
        var pos=Math.floor((from-d.start)*rate+i*step),val=0,used=0;
        for(var k=0;k<width;k++){
          var p=pos+k;if(p>=audio.length)break;
          for(var j=0;j<channels.length;j++)val+=channels[j][p];
          used+=channels.length;
        }
        pcm[i]=used?Math.round(Math.max(-1,Math.min(1,val/used))*32767):0;
      }
      try{post(s,'pcm',{epoch:s.epoch,pcm:pcm.buffer},[pcm.buffer]);}catch(e){end('Передача прервана.');return;}
      if(!s.sent)draw();
      s.sent++;s.sentSeconds+=count/16000;s.streamPos=from+count/16000;budget-=count/16000;
    }
  }
  function decode(s,item){
    var encoded=new Uint8Array(item.record.init.length+item.bytes.length);
    encoded.set(item.record.init);encoded.set(item.bytes,item.record.init.length);s.decoding=true;
    var epoch=s.epoch;
    function failed(){if(active===s && s.epoch===epoch){s.decoding=false;s.skipped++;s.streamPos=Math.max(s.streamPos||0,item.end);}}
    try{
      audioContext.decodeAudioData(encoded.buffer,function(ab){
        if(active!==s || s.epoch!==epoch || !valid(s))return;
        s.decoding=false;
        if(ab.length*ab.numberOfChannels*4>48*1024*1024){failed();return;}
        s.decoded={audio:ab,start:item.start,end:Math.min(item.end,item.start+ab.duration)};
        pump(s);
      },failed);
    }catch(e){failed();}
  }
  // How loud the original stays while the translation speaks. Some TVs ignore a volume
  // level on the player, so one mode switches the original off completely.
  var duckModes=[{name:'10%',level:0.1},{name:'выключен',mute:true},{name:'30%',level:0.3}], duckMode=0;
  try{var savedDuck=parseInt(localStorage.getItem('ytDubOriginal'),10);if(savedDuck>=0 && savedDuck<duckModes.length)duckMode=savedDuck;}catch(e){}
  function restoreVolume(s){
    clearTimeout(s.duckTimer);s.duckTimer=0;
    if(!s.duck)return;
    var snapshot=s.duck;s.duck=null;
    if(!s.video)return;
    // Preserve manual changes made while translated speech was playing.
    try{
      if(snapshot.muted){if(s.video.muted)s.video.muted=false;}
      else if(Math.abs(s.video.volume-snapshot.applied)<0.0001)s.video.volume=snapshot.original;
    }catch(e){}
  }
  function duck(s){
    if(active!==s || s.duck || !s.video || s.video.paused || s.video.muted)return;
    var mode=duckModes[duckMode];
    try{
      if(mode.mute){s.video.muted=true;s.duck={muted:true};}
      else{var original=s.video.volume,applied=original*mode.level;s.video.volume=applied;s.duck={original:original,applied:applied};}
    }catch(e){}
  }
  function remember(key,value){try{localStorage.setItem(key,String(value));}catch(e){}}
  function stored(key,count,fallback){try{var v=parseInt(localStorage.getItem(key),10);if(v>=0 && v<count)return v;}catch(e){}return fallback;}
  function setDuck(s,index){
    duckMode=index;remember('ytDubOriginal',index);
    if(s && s.duck){var timer=s.duckTimer;s.duckTimer=0;restoreVolume(s);duck(s);s.duckTimer=timer;}
  }
  function cycleDuck(s){
    setDuck(s,(duckMode+1)%duckModes.length);
    s.usageNote=' · оригинал: '+duckModes[duckMode].name;
    previousPanelText='';draw();
  }
  // Loudness of the translated voice and an optional prebuilt voice.
  var gainLevels=[{name:'50%',gain:1},{name:'100%',gain:2},{name:'150%',gain:3},{name:'200%',gain:4}], gainIndex=stored('ytDubGain',4,1);
  var voiceList=['','Puck','Charon','Kore','Fenrir','Aoede','Leda','Orus','Zephyr'], voiceIndex=stored('ytDubVoice',9,0);
  // Translated speech goes through a gain stage with a limiter so it stays above the original.
  var voiceBus=null;
  function voiceOutput(){
    if(voiceBus)return voiceBus;
    try{
      var gain=audioContext.createGain(),limiter=audioContext.createDynamicsCompressor();
      gain.gain.value=gainLevels[gainIndex].gain;
      limiter.threshold.value=-6;limiter.knee.value=6;limiter.ratio.value=12;limiter.attack.value=0.003;limiter.release.value=0.15;
      gain.connect(limiter);limiter.connect(audioContext.destination);voiceBus=gain;
    }catch(e){voiceBus=audioContext.destination;}
    return voiceBus;
  }
  function releaseAudio(s){
    (s.voices||[]).forEach(function(node){node.onended=null;try{node.stop();}catch(e){}try{node.disconnect();}catch(e){}});
    s.voices=[];s.voiceEnd=0;restoreVolume(s);
  }
  // Translated speech arrives as a stream of small 24 kHz chunks: play them back to back.
  function voiceIn(s,buffer){
    if(!s.running || s.switching || s.video.paused || s.waitingMedia || audioContext.state!=='running')return;
    var pcm=new Int16Array(buffer);if(!pcm.length)return;
    var nowAudio=audioContext.currentTime;
    var backlog=s.voiceEnd-nowAudio;
    if(backlog>15){releaseAudio(s);backlog=0;}                    // far behind: resync
    var speed=backlog>6?1.2:backlog>3?1.1:1;
    try{
      var ab=audioContext.createBuffer(1,pcm.length,24000),out=ab.getChannelData(0);
      for(var i=0;i<pcm.length;i++)out[i]=pcm[i]/32768;
      var node=audioContext.createBufferSource();node.buffer=ab;node.connect(voiceOutput());
      var at=Math.max(nowAudio+0.08,s.voiceEnd||0);
      node.playbackRate.value=speed;
      node.start(at);s.voiceEnd=at+ab.duration/speed;s.voiceSeconds+=ab.duration;
      s.voices.push(node);
      node.onended=function(){var k=s.voices.indexOf(node);if(k>=0)s.voices.splice(k,1);try{node.disconnect();}catch(e){}};
      duck(s);
      clearTimeout(s.duckTimer);
      s.duckTimer=setTimeout(function(){if(active===s)restoreVolume(s);},(s.voiceEnd-nowAudio)*1000+6000);
      if(!s.played){s.played=1;draw();}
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
    if(!s.frameVisible && s.frame && document.activeElement===s.frame)focusPlayer(s);   // the hidden frame must not hold the remote
    s.lastTick=Date.now();
    if(Date.now()-s.beatAt>=950){
      try{post(s,'beat',{yellow:true,multiVideo:true,auto:s.auto,language:s.wanted,voice:s.voiceWanted});}catch(e){end('Окно недоступно.');return;}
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
      if(!candidate){label='Перевод готов. Откройте ролик.';draw();return;}
      if(!sameTrack(s,candidate)){resetTrack(s,candidate);return;}
      if(!s.trackAck)return;
      if(s.sourceLanguage && s.sourceLanguage===s.language){label='Ролик уже на этом языке.';draw();return;}
      var video=s.video;
      if(video.paused)return;
      ['seeking','emptied','encrypted','ended'].forEach(function(ev){video.addEventListener(ev,s.interrupt);});
      video.addEventListener('pause',s.onPause);video.addEventListener('waiting',s.onPause);video.addEventListener('playing',s.onPlay);
      s.deadline=Infinity;s.running=true;s.started=s.lastTick=Date.now();s.mediaStart=s.video.currentTime;s.streamPos=null;adopt(s);if(active!==s)return;
      label=runLabel(s);post(s,'playbackStarted');draw();
    }
    if(s.running){
      pump(s);
      if(active===s && Date.now()-s.usageSavedAt>30000){s.usageSavedAt=Date.now();saveUsage(s);}
    }
  }
  function start(options){
    var auto=!!(options && options.auto), startVoice=voiceList[voiceIndex];
    var id=Array.from(crypto.getRandomValues(new Uint8Array(16)),function(x){return ('0'+x.toString(16)).slice(-2);}).join('');
    var peer;
    try{
      var AC=window.AudioContext||window.webkitAudioContext;
      audioContext=audioContext||new AC();audioContext.resume().catch(function(){});
      var previousFocus=document.activeElement;
      var frame=document.createElement('iframe');
      frame.setAttribute('allow','autoplay');
      frame.style.cssText=auto?frameHidden:frameShown;
      if(auto)frame.tabIndex=-1;
      frame.src=channel+'#'+id;
      (document.body||document.documentElement).appendChild(frame);
      peer=frame.contentWindow;
    }catch(e){}
    if(!peer || !frame){label='Встроенное окно озвучки недоступно.';draw();return;}
    var s={id:id,peer:peer,frame:frame,frameVisible:!auto,auto:auto,wanted:auto?options.language:null,previousFocus:previousFocus,created:Date.now(),epoch:0,watchId:'',source:'',video:null,running:false,deadline:Date.now()+600000,
      lastBeat:0,beatAt:0,pending:[],bytes:0,sent:0,sentSeconds:0,played:0,skipped:0,decoding:false,track:null,mediaStart:0,decoded:null,
      duck:null,duckTimer:0,voices:[],voiceEnd:0,voiceSeconds:0,streamPos:null,savedIn:0,savedOut:0,usageNote:'',usageSavedAt:0,
      rotatingUntil:0,waitingMedia:false,voice:startVoice,voiceWanted:startVoice};
    active=s;
    s.interrupt=function(){if(active===s && s.video)resetTrack(s,null);};
    s.onPause=function(){
      if(active!==s || !s.running)return;
      s.waitingMedia=true;releaseAudio(s);
      label='Перевод на паузе.';draw();
    };
    s.onPlay=function(){
      if(active!==s)return;
      s.waitingMedia=false;
      if(s.running){label=runLabel(s);pump(s);draw();}
    };
    frame.onload=function(){if(active===s && s.frameVisible){try{frame.focus();}catch(e){}}};
    if(!auto){try{frame.focus();}catch(e){}}
    label=auto?'Включаем перевод: '+names[options.language]+'…':'Gemini: подключение…';draw();
    s.timer=setInterval(function(){tick(s);},200);
  }
  window.addEventListener('message',function(e){
    var s=active,m=e.data;
    if(!s || !m || e.source!==s.peer || e.origin!==pages || m.id!==s.id)return;
    if(m.kind==='stop'){
      var reasons={quota:'Google ограничил квоту или частоту запросов.',rate_limit:'Google временно ограничил частоту запросов.',expired:'Google сообщил, что срок действия ключа истёк.',access:'Google не разрешил доступ к Gemini.',return_failed:'Телевизор не подтвердил возврат к ролику. Озвучка остановлена.',manual:'Остановлено пользователем.',network:'Связь с Gemini прервана.',timeout:'Истекло время ожидания.',background:'Окно перевода приостановлено или потеряло связь.',auth:'Google отклонил подключение.'};
      var said=typeof m.text==='string' && (m.reason==='network' || !reasons[m.reason]) ? m.text.slice(0,220) : '';
      end(said || reasons[m.reason] || 'Сеанс завершён в окне перевода.',false);return;
    }
    if(!valid(s))return;
    if(m.kind==='beat'){s.lastBeat=Date.now();return;}
    if(m.kind==='needKey'){showFrame(s);return;}
    if(m.kind==='voiceRejected'){s.voice=s.voiceWanted='';voiceIndex=0;remember('ytDubVoice',0);s.usageNote=' · этот голос недоступен';previousPanelText='';draw();return;}
    if(m.kind==='returnRequested'){s.returnRequested=true;s.returnAck=false;hideFrame(s);return;}
    if(m.kind==='ready' && !s.geminiReady){
      if(m.multiVideo!==true){end('Обновите страницу озвучки для режима просмотра.');return;}
      s.canSwitch=m.canSwitch===true && languages.indexOf(m.language)>=0;
      s.language=s.target=s.canSwitch?m.language:null;s.revision=0;
      s.lastBeat=Date.now();s.geminiReady=true;s.deadline=Date.now()+60000;
      label='Перевод готов.';draw();return;
    }
    if(m.kind==='trackReady' && s.trackDeadline && m.epoch===s.epoch){s.trackAck=true;s.trackDeadline=0;s.rotatingUntil=0;return;}
    if(m.kind==='languageReady'){
      var change=s.outstanding;
      if(!change || m.language!==change.target || m.revision!==change.revision)return;
      s.outstanding=null;s.switchDeadline=0;s.rotatingUntil=0;s.language=m.language;
      if(change.voice!==undefined)s.voice=change.voice;
      if(s.running && s.sourceLanguage===s.language)resetTrack(s,null);
      if(s.running)label=runLabel(s);
      s.switching=s.target!==s.language;draw();pump(s);return;
    }
    if(m.kind==='rotating' && s.geminiReady){
      if(!s.rotatingUntil)s.rotatingUntil=Date.now()+25000;
      return;   // a session renewal takes about a second: no message needed
    }
    if(m.kind==='rotated' && s.rotatingUntil){
      s.rotatingUntil=0;
      label=runLabel(s);draw();return;
    }
    if(m.kind==='voice' && m.epoch===s.epoch && m.pcm instanceof ArrayBuffer && m.pcm.byteLength%2===0 && m.pcm.byteLength<=960000){voiceIn(s,m.pcm);draw();}
  });
  window.addEventListener('keyup',function(e){
    if(Date.now()<swallowUntil){e.preventDefault();e.stopImmediatePropagation();}
  },true);
  window.addEventListener('keydown',function(e){
    if(chooser){
      e.preventDefault();e.stopImmediatePropagation();swallowUntil=Date.now()+500;
      if(!e.repeat)chooserKey(e);
      return;
    }
    if(active && active.frameVisible){
      e.preventDefault();e.stopImmediatePropagation();
      if(e.keyCode===403 && !e.repeat)end('Остановлено с пульта.');
      else{try{active.frame.focus();}catch(err){}}
      return;
    }
    if(e.repeat || (e.keyCode!==403 && e.keyCode!==404 && e.keyCode!==405 && e.keyCode!==406))return;
    if(e.keyCode===406 && (!e.isTrusted || !active))return;
    if(e.keyCode===405 && (!e.isTrusted || !active || !active.canSwitch))return;
    e.preventDefault();e.stopImmediatePropagation();
    if(active){
      if(e.keyCode===406)cycleDuck(active);
      else if(e.keyCode===405)cycleLanguage(active);
      else if(e.keyCode===403)end('Остановлено с пульта.');
      else if(e.keyCode===404 && e.isTrusted && active.geminiReady){swallowUntil=Date.now()+500;openChooser();}
    }
    else if(e.keyCode===404 && e.isTrusted){swallowUntil=Date.now()+500;openChooser();}
  },true);
  window.addEventListener('pagehide',function(){end('Выход из YouTube.');});
})();

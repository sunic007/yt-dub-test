(function () {
  'use strict';
  if (top !== self || location.origin !== 'https://www.youtube.com' || window.__pcmProbe) return;
  window.__pcmProbe = true;
  var peerOrigin = 'https://sunic007.github.io', urls = new WeakMap(), buffers = new WeakMap();
  var ctx, peer, id, expires, state = 'idle', sample, reply, chosen, timer;
  var notice = 'Включите свой ролик с речью. Зелёная: взять до 2 с для проверки двух окон.';
  var panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;top:1em;left:1em;max-width:75%;background:#172923;color:white;padding:.7em;font:30px sans-serif;z-index:2147483647;pointer-events:none';
  function show(s) { panel.textContent = 'Gemini 0.2.0 · ' + s; if(document.body && !panel.parentNode) document.body.appendChild(panel); }
  show(notice); document.addEventListener('DOMContentLoaded',function(){if(!panel.parentNode)show(notice);});
  function reset(s) {
    clearTimeout(timer); state='idle'; sample=reply=chosen=peer=id=null; show(s);
  }
  function videoOK() { return chosen && chosen.isConnected && !chosen.mediaKeys && chosen.currentSrc === sourceURL; }
  var sourceURL;
  function fresh() { return Date.now()<expires && videoOK(); }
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
        if(state==='armed' && fresh() && urls.get(rec.ms)===sourceURL && type==='moof' && rec.init && bytes.length<=2097152){
          var joined=new Uint8Array(rec.init.length+bytes.length);joined.set(rec.init);joined.set(bytes,rec.init.length);
          state='decoding';var session=id;
          ctx.decodeAudioData(joined.buffer,function(ab){
            if(id!==session||state!=='decoding')return;
            if(!fresh()){reset('Источник изменился. Начните заново.');return;}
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
    if(!fresh()){reset('Источник изменился или время истекло.');return;}
    if(m.kind==='failed'){reset('Перевод не получен. Зелёная: новый фрагмент.');return;}
    if(state==='waiting' && m.kind==='accept'){
      state='sent';var bytes=sample;sample=null;
      peer.postMessage({id:id,kind:'pcm',bytes:bytes},peerOrigin,[bytes]);
    }else if(state==='sent' && m.kind==='translation' && m.bytes instanceof ArrayBuffer && m.bytes.byteLength>0 && m.bytes.byteLength<=960000 && !(m.bytes.byteLength%2)){
      reply=m.bytes;state='returned';show('Русская озвучка получена. Зелёная: прослушать его в YouTube.');
      peer.postMessage({id:id,kind:'ack'},peerOrigin);
    }
  });
  document.addEventListener('keydown',function(e){
    if(e.keyCode!==404||e.repeat)return;
    e.preventDefault();e.stopImmediatePropagation();
    if(state!=='idle' && !fresh()){reset('Время истекло или ролик изменился. Зелёная: начать снова.');return;}
    if(state==='idle'){
      chosen=document.querySelector('video');
      if(!chosen||chosen.paused||chosen.mediaKeys||!chosen.currentSrc){reset('Сначала включите свой открытый ролик с речью.');return;}
      sourceURL=chosen.currentSrc;ctx=ctx||new (window.AudioContext||window.webkitAudioContext)();ctx.resume();
      id=Array.from(crypto.getRandomValues(new Uint8Array(16)),function(x){return ('0'+x.toString(16)).slice(-2);}).join('');
      expires=Date.now()+240000;timer=setTimeout(function(){reset('Время истекло. Зелёная: начать заново.');},240000);
      state='armed';show('Жду следующий AAC-фрагмент текущего ролика…');
    }else if(state==='ready'){
      state='waiting';peer=window.open(peerOrigin+'/yt-dub-test/translated-clip-v020.html#'+id,'_blank');
      if(!peer||peer.closed){reset('Второе окно недоступно или связь с ним разорвана.');return;}
      show('Окно запрошено. Подтвердите передачу в окне проверки.');
    }else if(state==='returned'){
      var pcm=new Int16Array(reply),ab=ctx.createBuffer(1,pcm.length,24000),out=ab.getChannelData(0);
      for(var j=0;j<pcm.length;j++)out[j]=pcm[j]/32768;
      ctx.resume();var node=ctx.createBufferSource();node.buffer=ab;node.connect(ctx.destination);node.start();
      reset('Русская озвучка запущена. Проверка завершена.');
    }
  },true);
  window.addEventListener('pagehide',function(){reset('Проверка остановлена.');});
})();

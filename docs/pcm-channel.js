(function(){
  'use strict';
  var source=window.opener,origin='https://www.youtube.com',id=location.hash.slice(1);
  if(top!==self||!source||!(/^[a-f0-9]{32}$/).test(id))return;
  history.replaceState(null,'',location.pathname);
  var status=document.getElementById('status'),b=document.getElementById('act'),stage='ask',until=Date.now()+90000;
  status.textContent='Разрешить один фрагмент до 2 секунд из своего ролика и вернуть его в YouTube? Обработка на ТВ, без Google.';
  b.hidden=false;b.textContent='OK — разрешить';b.focus();
  function closeButton(text){stage='end';status.textContent=text;b.hidden=false;b.textContent='Вернуться к ролику';b.focus();}
  var timer=setTimeout(function(){closeButton('Нет подтверждения от YouTube.');},90000);
  b.onclick=function(){
    if(stage==='end'){window.close();return;}
    if(stage!=='ask'||Date.now()>=until)return;
    stage='waiting';b.hidden=true;status.textContent='Ожидаем звук от окна YouTube…';source.postMessage({kind:'accept',id:id},origin);
  };
  window.addEventListener('message',function(e){
    if(e.origin!==origin||e.source!==source||!e.data||e.data.id!==id||Date.now()>=until)return;
    var m=e.data;
    if(stage==='waiting' && m.kind==='pcm' && m.bytes instanceof ArrayBuffer && m.bytes.byteLength>0 && m.bytes.byteLength<=64000 && m.bytes.byteLength%2===0){
      stage='sent';source.postMessage({kind:'echo',id:id,bytes:m.bytes},origin,[m.bytes]);
    }else if(stage==='sent' && m.kind==='ack'){
      clearTimeout(timer);closeButton('YouTube подтвердил получение. Вернитесь и нажмите зелёную для прослушивания.');
    }
  });
})();

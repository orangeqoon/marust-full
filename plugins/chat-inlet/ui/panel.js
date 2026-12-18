'use strict';
(function(){
  var waiting={},seq=0,write=false,isWindow=false,busy=false,active=true,statusPending=false,autoTried=false;
  var button=document.getElementById('connect'),label=document.getElementById('status');
  if(document.body.classList.contains('auto')) parent.postMessage({type:'marust:ui',id:'onecomme-size',action:'size',height:40},'*');
  function request(type,method,params){
    var id='one'+(++seq);
    return new Promise(function(resolve){
      var timer=setTimeout(function(){delete waiting[id];resolve({ok:false,error:'timeout'});},10000);
      waiting[id]=function(result){clearTimeout(timer);resolve(result);};
      parent.postMessage({type:type,id:id,method:method,params:params||{}},'*');
    });
  }
  function paint(){button.disabled=busy || !write || !isWindow;}
  window.addEventListener('message',function(event){
    if(event.source!==parent || !event.data) return;
    var msg=event.data;
    if(msg.type==='marust:result' && waiting[msg.id]){var done=waiting[msg.id];delete waiting[msg.id];done(msg.result);}
    if(msg.type==='marust:event' && msg.name==='perm'){write=!!(msg.payload && msg.payload.write);paint();refresh();}
    if(msg.type==='marust:panel-activity'){active=msg.active!==false;if(active) refresh();}
  });
  async function refresh(){
    if(document.hidden || !active || busy || statusPending) return;
    statusPending=true;
    var result=await request('marust:call','plugin.chat-inlet.getStatus');statusPending=false;
    var labels={connected:'接続済み',connecting:'接続中',reconnecting:'再接続待ち',unpaired:'未接続',idle:'橋が停止中'};
    label.textContent=labels[result && result.state] || 'わんコメの起動を待っています';
    if(!result || !result.ok){autoTried=false;return;}
    if(result.paired===false && result.state==='unpaired' && !autoTried && write && isWindow) connect(true);
  }
  async function connect(automatic){
    if(busy || !write || !isWindow || document.hidden || !active) return;
    busy=true;paint();label.textContent='接続しています…';
    try {
      var claim=await request('marust:relay','onecomme.claim');
      if(!claim || !claim.ok){if(claim && claim.error==='busy'){label.textContent='接続中…';return;}throw Error('bridge');}
      if(claim.skip){label.textContent=claim.state==='connected'?'接続済み':'再接続待ち';return;}
      autoTried=true;
      var pair=await request('marust:relay','clients.beginPairing',{name:'わんコメ',kind:'native',permissions:['read','chat-write'],requiresApproval:false});
      if(!pair || !pair.ok || !pair.code) throw Error('pair');
      var code=pair.code;pair=null;
      var result=await request('marust:relay','onecomme.complete',{code:code,attempt:claim.attempt});code=null;
      if(!result || !result.ok) throw Error('complete');
      label.textContent='接続設定を渡しました。接続中…';
      setTimeout(refresh,500);
    } catch(_){label.textContent=automatic?'自動接続できませんでした。再接続を押してください。':'接続できませんでした。わんコメの橋を有効にしてください。';}
    finally {busy=false;paint();}
  }
  button.addEventListener('click',function(){connect(false);});
  request('marust:call','hub.getState').then(function(state){isWindow=!!(state && state.clientId==='local-window');paint();refresh();});
  setInterval(refresh,15000);
  document.addEventListener('visibilitychange',function(){if(!document.hidden) refresh();});
}());

'use strict';
// OneComme connection belongs to this plugin, never to the kernel.
const http = require('node:http');
function request(method, body) {
  return new Promise((resolve, reject) => {
    const text = body ? JSON.stringify(body) : '';
    const req = http.request({host:'127.0.0.1',port:11180,path:'/api/plugins/dev.orangeqoon.marust',method,
      headers: text ? {'Content-Type':'application/json','Content-Length':Buffer.byteLength(text)} : {}}, res => {
      const chunks=[];let bytes=0;
      res.on('data',chunk=>{bytes+=chunk.length;if(bytes>32768){req.destroy(new Error('limit'));return;}chunks.push(chunk);});
      res.on('error',reject);
      res.on('end',()=>{
        try {
          if(res.statusCode!==200) throw Error('unavailable');
          const raw=JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(raw.body || raw.response || raw);
        } catch (_) {reject(new Error('unavailable'));}
      });
    });
    const deadline=setTimeout(()=>req.destroy(new Error('timeout')),2500);
    req.on('close',()=>clearTimeout(deadline));req.on('error',reject);req.end(text);
  });
}
function publicStatus(body) {
  const c=body && body.connection;
  if(!c || typeof c.paired!=='boolean') return {ok:false,state:'unavailable'};
  const state=['unpaired','connecting','reconnecting','connected','idle'].includes(c.state)?c.state:'unavailable';
  return {ok:true,state,paired:c.paired,receivedCount:Number.isSafeInteger(c.receivedCount)&&c.receivedCount>=0?c.receivedCount:null};
}
module.exports={request,publicStatus};

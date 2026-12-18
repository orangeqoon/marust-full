'use strict';
// Dockview 8.4 browser bundles leave a resize debounce alive after a popout closes.
const fs=require('fs'),path=require('path');
function patch(file){let text=fs.readFileSync(file,'utf8');const start=text.indexOf('function onDidWindowResizeEnd(element, cb) {');if(start<0)throw Error('Dockview resize function changed; review patch');const end=text.indexOf('\n\tfunction ',start+10);const body=text.slice(start,end);if(body.includes('marust-popout-resize-cleanup'))return false;
if(!body.includes('let resizeTimeout;')||!body.includes('cb();')||!body.includes('}));'))throw Error('Dockview resize signature changed; review patch');
const patched=body.replace('let resizeTimeout;','let resizeTimeout;\n\t\tlet disposed = false; // marust-popout-resize-cleanup').replace('cb();','if (!disposed) cb();').replace('}));','}), Disposable.from(() => { disposed = true; clearTimeout(resizeTimeout); }));');
text=text.slice(0,start)+patched+text.slice(end);fs.writeFileSync(file,text);return true;}
if(require.main===module){for(const name of ['dockview','dockview-core']){const file=path.join(__dirname,'..','node_modules',name,'dist',name+'.js');if(!fs.existsSync(file))throw Error('Missing Dockview browser bundle: '+name);console.log(name+': '+(patch(file)?'resize cleanup patched':'already patched'));}}
module.exports={patch};

'use strict';
const fs=require('fs'),path=require('path');
function inventory(root){
 const rows=[];
 const bases=['plugins','plugins/sites','plugins-author','../marust-plugins/plugins'];
 for(const base of bases){const directory=path.resolve(root,base);if(!fs.existsSync(directory))continue;
 for(const item of fs.readdirSync(directory,{withFileTypes:true})){if(!item.isDirectory())continue;const dir=path.join(directory,item.name),file=path.join(dir,'manifest.json');if(!fs.existsSync(file))continue;
 const manifest=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
 function add(owner,spec,kind){if(!spec||typeof spec.file!=='string'||!spec.file.endsWith('.html'))return;const html=path.resolve(dir,spec.file);if(!html.startsWith(dir+path.sep))throw Error('bad panel file');if(rows.some(r=>r.html===html))return;rows.push({plugin:owner,kind,name:spec.name||spec.slot||kind,file:spec.file,html,dir,manifest:file,tier:manifest.tier||'standard',source:base});}
 function surface(id,spec){if(!spec||typeof spec!=='object')return;(Array.isArray(spec.panels)?spec.panels:[]).forEach(p=>add(id,p,'panel'));const ui=spec.ui||{};(ui.panels||[]).forEach(p=>add(id,p,'panel'));for(const name of ['popup','slots','menu']){(Array.isArray(ui[name])?ui[name]:[]).forEach(p=>add(id,p,name));}if(ui.settings)add(id,ui.settings,'settings');}
 surface(manifest.id,manifest);
 for(const [role,spec]of Object.entries(manifest.roles||{}))surface(spec.id||role+'-'+manifest.id,spec);
 }}return rows.sort((a,b)=>a.html.localeCompare(b.html));
}
module.exports={inventory};
if(require.main===module)console.log(JSON.stringify(inventory(path.resolve(__dirname,'..')).map(({plugin,kind,file,tier,source})=>({plugin,kind,file,tier,source})),null,2));

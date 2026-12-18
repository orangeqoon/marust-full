'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.resolve(__dirname,'..');
const manifest=JSON.parse(fs.readFileSync(path.join(root,'plugins-author/chat-kick-translator/manifest.json'),'utf8'));
const id='plugin:'+manifest.id+':status';
const row={id,pluginId:manifest.id,name:'status',...manifest.panels[0]};
const levels=['basic','standard','advanced'];
const context={STR:new Proxy({},{get:(_target,key)=>String(key)}),uiLevel:'standard',devMode:true,
 pluginPanelRows:()=>[row],knownPanel:panel=>[id,'home','destinations'].includes(panel),
 levelAtLeast:level=>levels.indexOf(context.uiLevel)>=levels.indexOf(level)};
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(root,'plugins/ui-standard/shell/menubar.js'),'utf8'),context);
for(const level of ['standard','advanced']){
 context.uiLevel=level;
  const categories=context.categoryRows('tools');
 const found=categories.filter(category=>category.ids.includes(id));
  assert.equal(found.length,1,'real shell tools category contains translator at '+level);
 assert.equal(found[0].title,'チャット翻訳');
  assert.equal(context.categoryRows('view').some(category=>category.ids.includes(id)),false,'translator is not in View at '+level);
}
context.uiLevel='basic';
assert.equal(context.categoryRows('tools').some(category=>category.ids.includes(id)),false);
context.uiLevel='standard';
const saved=row.menu;delete row.menu;
assert.equal(context.categoryRows('tools').some(category=>category.ids.includes(id)),false,'missing menu entry stays hidden');
row.menu=saved;
assert.equal(manifest.tier,'standard');
assert.equal(manifest.panels[0].menu.in,'tools');
assert.equal(manifest.feature.openPanel,id);
console.log('translation menu passed: real shell Tools categories, View exclusion, basic gate and missing-menu regression');

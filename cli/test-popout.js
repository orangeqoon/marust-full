'use strict';
const {spawnSync}=require('child_process');
const fs=require('fs'),path=require('path');
const root=path.resolve(__dirname,'..');
const electron=require('electron');
const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
for(const [script,reportName]of [['popout-behavior-smoke.cjs','popout-behavior-smoke.json'],['native-popout-controls-smoke.cjs','popout-native-controls.json']]){
const started=Date.now();
const result=spawnSync(electron,[path.join(root,'plugins/ui-standard/test',script)],{cwd:root,env,encoding:'utf8',timeout:100000,windowsHide:true});
if(result.error)console.error(result.error.message);
const report=path.join(root,'work',reportName);
if(result.status!==0){console.error(result.stderr);if(fs.existsSync(report))console.error(fs.readFileSync(report,'utf8'));process.exit(1)}
if(!fs.existsSync(report)||fs.statSync(report).mtimeMs<started-1000)throw Error('Missing fresh report: '+reportName);
const value=JSON.parse(fs.readFileSync(report,'utf8'));if(!value.ok)throw Error(JSON.stringify(value));
console.log(script+': PASS'+(value.panels?' ('+value.panels.length+' real plugin panels)':''));
}

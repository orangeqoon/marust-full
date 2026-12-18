#!/usr/bin/env node
'use strict';
// Runs isolated tests only. Does not connect to the user's Marust or focus a window.
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const root = path.resolve(__dirname, '..');
const suites = [
  ['diagnostics', 'test/translation-doctor.test.js'],
  ['translator', 'plugins-author/chat-kick-translator/test/chat-kick-translator.test.js'],
  ['reliability', 'plugins-author/chat-kick-translator/test/reliability.test.js'],
  ['menu', 'test/translation-menu.test.js'],
  ['bridge-status', 'plugins-author/chat-kick-translator/test/bridge-status.test.js'],
  ['panel-model', 'plugins-author/chat-kick-translator/ui/panel.test.js'],
  ['bridge', '../../onecomme_plugins/onecomme-plugin-marust/test/bridge.test.js'],
  ['bridge-deploy', 'test/translation-bridge-deploy.test.js'],
  ['bridge-flow', 'test/translation-bridge-flow.test.js'],
  ['panel-runtime', 'test/translation-panel-smoke.cjs', true]
];
function run(name, file, electron) {
  return new Promise(resolve => {
    let binary = process.execPath;
    const env = {...process.env};
    if (electron) {
      try { binary = require('electron'); } catch (_) {
        resolve({name, file, ok: false, error: 'electron-unavailable'}); return;
      }
      delete env.ELECTRON_RUN_AS_NODE;
    }
    execFile(binary, [path.resolve(root, file)], {
      cwd: root, env, windowsHide: true, timeout: electron ? 90000 : 45000,
      maxBuffer: 1024 * 1024, encoding: 'utf8'
    }, (error, stdout, stderr) => {
      let log;
      if (error) {
        const dir = path.join(root, 'work', 'translation-check');
        try { fs.mkdirSync(dir, {recursive:true}); log = 'work/translation-check/' + name + '.log'; fs.writeFileSync(path.join(root,log),String(stdout || '') + String(stderr || '')); } catch (_) {}
      }
      resolve({name, file, ok: !error, ...(log ? {log} : {}),
      ...(error ? {error: error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output-limit' : error.killed ? 'timeout' : 'check-failed', exitCode: typeof error.code === 'number' ? error.code : null} : {})
    });
    });
  });
}
async function main(args) {
  if (args.some(arg => !['--json', '--no-ui'].includes(arg))) {
    console.error('usage: node cli/translation-check.js [--json] [--no-ui]'); return 2;
  }
  const checks = [];
  for (const [name, file, ui] of suites) {
    if (ui && args.includes('--no-ui')) { checks.push({name, skipped: true, reason: 'explicit-no-ui'}); continue; }
    if (!args.includes('--json')) process.stdout.write(name + ': checking\n');
    checks.push(await run(name, file, ui));
  }
  const report = {ok: checks.every(check => check.ok || check.skipped), complete: !checks.some(check => check.skipped), isolated: true, checks};
  if (args.includes('--json')) console.log(JSON.stringify(report));
  else {
    checks.forEach(check => console.log(check.name + ': ' + (check.skipped ? 'SKIP' : check.ok ? 'PASS' : 'FAIL (' + check.error + ')')));
    console.log(report.complete ? '隔離試験の全項目を実行しました。' : 'UI試験は省略されています。');
  }
  return report.ok ? 0 : 1;
}
if (require.main === module) main(process.argv.slice(2)).then(code => {process.exitCode = code;}).catch(() => {console.error('check-runner-failed'); process.exitCode = 1;});
module.exports = {main, suites};

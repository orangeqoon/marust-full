'use strict';

// Windows Explorer の明示的な右クリック操作からだけ呼ばれる入口。
// 常駐監視・クリック監視・画像一覧の収集は行わない。
const path = require('path');
const cp = require('child_process');

const SUPPORTED = /\.(?:png|jpe?g)$/i;
const CLI_TIMEOUT_MS = 65000;

function isSupportedImage(file) {
  return typeof file === 'string' && SUPPORTED.test(file);
}

function resolveFile(file) {
  return typeof file === 'string' && file ? path.resolve(file) : '';
}

function buildCliArgs(cli, file) {
  return [cli, 'thumbnail', 'file', file, '--yes', '--json'];
}

function parseReply(output) {
  const lines = String(output || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const value = JSON.parse(lines[i]);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch (_) {
      // The CLI may have a diagnostic line before its JSON response.
    }
  }
  return null;
}

function safeCode(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(value) ? value : '';
}

function runCli(file, options) {
  const opts = options || {};
  const cli = opts.cliPath || path.join(__dirname, 'marust.js');
  const node = opts.nodePath || process.execPath;
  const spawnSync = opts.spawnSync || cp.spawnSync;
  let result;
  try {
    result = spawnSync(node, buildCliArgs(cli, file), {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : CLI_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      windowsHide: true
    });
  } catch (error) {
    return { ok: false, status: null, stdout: '', stderr: '', errorCode: safeCode(error && error.code) || 'cli-start-failed' };
  }
  const stdout = result && typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = result && typeof result.stderr === 'string' ? result.stderr : '';
  const reply = parseReply(stdout);
  const status = result && typeof result.status === 'number' ? result.status : null;
  const errorCode = safeCode(result && result.error && result.error.code);
  const accepted = reply && reply.ok === true && typeof reply.jobId === 'string' && reply.jobId.length > 0;
  return {
    ok: status === 0 && !!accepted,
    status: status,
    stdout: stdout,
    stderr: stderr,
    reply: reply,
    errorCode: errorCode
  };
}

function isAgentDown(run) {
  const text = (String(run && run.stderr || '') + '\n' + String(run && run.stdout || '')).slice(0, 8192);
  return run && (run.errorCode === 'ECONNREFUSED' || /Agent が動いていません|ECONNREFUSED|connection refused/i.test(text));
}

function failureDetails(run) {
  const reply = run && run.reply;
  const code = safeCode(reply && (reply.error || reply.reason)) || safeCode(run && run.errorCode);
  const output = String(run && run.stderr || '') + '\n' + String(run && run.stdout || '');
  if (isAgentDown(run)) {
    return {
      code: 'agent-down',
      exitCode: 3,
      message: 'Marustが起動していないため、画像を受け付けられませんでした。\nMarustを起動してから、この画像をもう一度右クリックしてください。\n元画像は変更・削除していません。'
    };
  }
  if (code === 'unpaired' || /ペアリングされていません/.test(output)) {
    return {
      code: code,
      exitCode: 3,
      message: 'MarustのCLIがまだ接続されていません。Marustを起動して「AIをつなぐ」を完了してから、画像をもう一度右クリックしてください。\n元画像は変更・削除していません。'
    };
  }
  if (code === 'file-not-found') {
    return { code: code, exitCode: 2, message: '右クリックした画像が見つかりません。元画像は変更・削除していません。' };
  }
  if (code === 'unsupported-image' || code === 'invalid-image' || code === 'file-too-large' || code === 'image-too-large') {
    return { code: code, exitCode: 2, message: 'PNG／JPG／JPEG画像を受け付けられませんでした。画像の形式・大きさを確認してください。元画像は変更・削除していません。' };
  }
  if (code === 'timeout' || (run && run.errorCode === 'ETIMEDOUT') || /時間切れです|タイムアウト|応答がありません/.test(output)) {
    return { code: 'timeout', exitCode: 1, message: 'Marustから時間内に応答がありませんでした。Marustの状態を確認して、画像をもう一度右クリックしてください。元画像は変更・削除していません。' };
  }
  return {
    code: code || 'cli-failed',
    exitCode: 1,
    message: 'Marustでサムネイルを受け付けられませんでした。Marustを起動した状態で画像をもう一度右クリックしてください。元画像は変更・削除していません。'
  };
}

function quotePowerShell(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function showMessage(message, title) {
  if (process.platform !== 'win32') {
    process.stderr.write(String(message) + '\n');
    return;
  }
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$message = ' + quotePowerShell(message),
    '$title = ' + quotePowerShell(title || 'Marust'),
    "[System.Windows.Forms.MessageBox]::Show($message, $title, 'OK', 'Error') | Out-Null"
  ].join(';');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const result = cp.spawnSync('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', encoded], {
    stdio: 'ignore',
    windowsHide: false
  });
  if (result && result.error) process.stderr.write(String(message) + '\n');
}

function main(argv, dependencies) {
  const args = Array.isArray(argv) ? argv : [];
  const deps = dependencies || {};
  const show = deps.showMessage || showMessage;
  const rawFile = args[0] || '';
  if (!isSupportedImage(rawFile)) {
    show('画像ファイル（PNG/JPG/JPEG）を指定してください。', 'Marust');
    return 2;
  }
  const file = resolveFile(rawFile);
  const run = runCli(file, {
    cliPath: deps.cliPath,
    nodePath: deps.nodePath,
    spawnSync: deps.spawnSync,
    timeoutMs: deps.timeoutMs
  });
  if (run.ok) return 0;
  const failure = failureDetails(run);
  show(failure.message, 'Marust');
  return failure.exitCode;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  CLI_TIMEOUT_MS,
  buildCliArgs,
  failureDetails,
  isAgentDown,
  isSupportedImage,
  main,
  parseReply,
  resolveFile,
  runCli,
  safeCode
};

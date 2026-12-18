# 音声アプリ操作 (`voice-app-control`)

ゆかコネ（YNC NEO）等の音声認識から、`voice-inlet` プラグイン経由で受け取った発話テキストを合言葉と照合し、Windows アプリの起動・終了や対応メディアプレイヤーの再生操作を行う Marust v2 プラグインです（`tier: advanced` / `audience: public` / `stability: beta`）。

## 主な特徴

- **誤爆を防ぐ 3 段階モード**: 既定モードは `legacy`（発話イベントを無視）です。`shadow`（照合・重複ガード・dry-run ログ記録のみ）で十分に確認してから `live`（実実行）へ切り替えられます。
- **表記ゆらぎに強い合言葉照合**: 空白除去の直接一致を優先し、一致しない場合は NFKC 正規化・小文字化・句読点/空白除去・ひらがな/漢字ゆらぎ正規化・助詞「を」除去を行って照合します。複数一致時は Unicode 文字数の最長一致を優先します。
- **重複・期限切れガード**: 発話有効期限（`maxUtteranceAgeSec`、既定 30 秒）、`utteranceId` 重複抑止（直近 500 件）、同一コマンドのクールダウン（`dedupeSec`、既定 3.0 秒）、および非同期直列キューにより二重実行やイベントバスの詰まりを防ぎます。
- **安全な実行経路**: 任意のシェル文字列評価は行わず、検証済みのホワイトリストコマンドのみを `shell: false` の直接 `spawn` および `scripts/win-helper.ps1` で実行します。

## `voice-inlet` 連携とモード仕様

本プラグインは `voice-inlet` プラグインを直接 `require` せず、Marust のイベントバス上の `plugin.dataChanged`（`meta.source === 'voice-inlet'` かつ `payload.topic === 'voice.utterance'`）を購読して動作します。

| モード | 発話受信時の動作 | 実アプリ / SMTC 実行 | 主な用途 |
| :--- | :--- | :--- | :--- |
| `legacy`（既定） | `voice.utterance` を無視（照合・発話ログ記録なし） | しない | 初期状態・一時停止中（パネル上の手動テスト・照合試用は可能） |
| `shadow` | 合言葉照合・期限/重複/クールダウン判定・ログ記録（`dry-run`） | しない | 本番前の認識精度チェック・誤爆確認 |
| `live` | 照合一致かつ「全体: ON」かつ「コマンド有効」のとき実行（無効時は `disabled` でスキップ） | する | 通常運用 |

状態・コマンド・ログ更新時には `plugin.dataChanged`（`topic: 'voiceAppControl.updated'`）を発行して管理パネルを同期します。

## 有効化手順

事前に連携元の `voice-inlet` プラグインを有効化（`live`）し、Marust 本体の表示レベルを「上級（`advanced`）」に設定してください。

### 方法 1: 「機能」画面から有効化する

1. Marust の「機能」画面を開き、「音声（`voice`）」グループの **「音声アプリ操作」** にチェックを入れます（`feature.activation: "live"` により `live` モードで有効化されます）。
2. 「ツール」→「音声アプリ操作…」（パネル ID: `plugin:voice-app-control:main`）を開きます。
3. パネル右上の **「全体: ON」** トグルと、使いたい各コマンドの「有効」チェックボックスが ON であることを確認します。

### 方法 2: 「プラグイン管理」から段階的に切り替える

1. Marust の「プラグイン管理」で `voice-app-control` を読み込みます（初期モードは `legacy`）。
2. 「ツール」→「音声アプリ操作…」を開き、上部ツールバーの「照合を試す」や各コマンドの「テスト」ボタンで対象設定を確認します。
3. モードを **`shadow`** に切り替え、実際に話しかけて直近ログに `dry-run` が期待どおり記録されるか確認します。
4. 問題なければモードを **`live`** に切り替え、パネル右上の「全体: ON」を有効にします。

## 対応アクションと対象種別

Windows 環境（`win32`）専用です。管理パネルの「＋コマンドを追加」からは、8 種のプリセット雛形（`iVCam 起動` / `iVCam 終了` / `MediaMonkey 再生` / `MediaMonkey 一時停止` / `MusicBee 再生` / `MusicBee 一時停止` / `URL を開く` / `.bat 実行`）も選べます。

| 操作種別 (`actionType`) | 許可される対象種別 (`target.kind`) | 挙動・必須項目 |
| :--- | :--- | :--- |
| `app_start`（アプリ起動） | `exe` | `.exe` パス必須。既定で二重起動をスキップ（`skipIfRunning: true`、同一セッション内の実行パスまたはプロセス名で確認）。引数・作業フォルダ指定可。 |
| `app_start`（アプリ起動） | `bat` | `.bat` / `.cmd` パス必須。`cmd.exe /d /c` 経由で実行。`processName` 指定時は起動中スキップ可。 |
| `app_start`（アプリ起動） | `shortcut` | `.lnk` パス必須。`win-helper.ps1 -Action start-lnk`（`Start-Process`）経由で起動。`processName` 指定時は起動中スキップ可。 |
| `app_start`（アプリ起動） | `url` | `http://` または `https://` の URL のみ許可。`explorer.exe` で既定ブラウザに開く。 |
| `app_start`（アプリ起動） | `store_app` | Microsoft Store アプリの AUMID（`PackageFamilyName!AppId` 形式）必須。`explorer.exe shell:AppsFolder\<appId>` で起動（通常引数は渡されません）。 |
| `app_stop`（アプリ終了） | `exe` / `process` | 同一セッション内の対象プロセスへまず穏やかな終了（`CloseMainWindow()`、不可時は可視ウィンドウへ `WM_CLOSE`）を送り、`stopWaitMs`（500〜15000ms、既定 3000ms）待機後に未終了プロセスのみ強制終了（`Kill()`）。未起動時は `not-running` を返す。 |
| `media_play` / `media_pause` / `media_next` / `media_prev` | `media_app` | Windows SMTC セッションを対象操作。`target.appId` または `target.processName` のいずれか必須。 |

## MediaMonkey / MusicBee の SMTC 設定

本プラグインのメディア操作（`media_app`）は **Windows 標準の SMTC（GlobalSystemMediaTransportControls）単一パスのみ** を使用します。

- **CLI `/PlayPause` やグローバルメディアキーは使用しません**: `/PlayPause` のようなトグル実行は「再生のつもりが停止する」誤反転を起こすため採用していません。実行前に `PlaybackStatus` を確認し、`media_play` 時にすでに `Playing` なら `already-playing`、`media_pause` 時に `Playing` 以外なら `already-paused` として安全に完了します。
- **他プレイヤー非干渉**: SMTC セッション一覧から `SourceAppUserModelId` を対象 `appId` / `processName` と照合して該当セッションだけを操作するため、Chrome・YouTube・他のメディアプレイヤーの再生状態には干渉しません。
- **プレイヤー側の前提設定**:
  - **MusicBee**: 標準状態では Windows SMTC にセッションを公開しません。**`mb_MediaControl` 等の SMTC 対応プラグインの導入・有効化が必須**です。
  - **MediaMonkey**: Windows SMTC 連携が有効で、`MediaMonkey.exe` の SMTC セッションが認識される状態にしてください。
- プレイヤーのプロセスは起動しているのに SMTC セッションが見つからない場合、実行結果は `smtc-session-not-found`（`hintCode: SMTC_PLUGIN_REQUIRED`）となり、管理パネル上部に案内バナーが表示されます。パネルの「稼働状態を再確認」で起動状態と SMTC セッション有無を確認できます。

## `state/data/app_voice_commands.csv` 初回自動取込とデータ破損退避

### 初回自動取込と CSV 互換取込

- プラグインデータフォルダ内の `commands.json` がまだ存在しない初回ロード時に限り、`SCRIPTS_ROOT` 環境変数またはプラグイン配置位置から最大 6 階層上まで遡って `state/data/app_voice_commands.csv` を自動探索し、取り込みます（既に `commands.json` がある場合は自動取込を行いません）。
- CSV 形式は旧 AppVoice 互換の 3 列（`言う言葉,start|stop,対象`）で、UTF-8 BOM・CRLF・`#` コメント行・RFC 4180 クォートに対応します。同一対象（`actionType` と `target` の組み合わせ）の複数行は 1 つのコマンドの `phrases` へ自動統合されます。
- パネル下部の「CSV 取込」欄から、別 CSV ファイルのパス指定または CSV テキスト直接貼り付けによる追加取込も行えます。

### データ破損時の安全退避

- `commands.json` の読み込み時に JSON 構文エラーまたはスキーマ検証エラーを検出した場合、破損したファイルを **`commands.json.corrupt-<timestamp>`** へ自動退避したうえで空の初期状態へフォールバックし、パネル上部に警告バナーを表示します（設定ファイルを無言で上書き・消去しません）。

## 安全規則と OBS 音声切替 (`ync_obs_voice`) との並存仕様

### 安全規則

- **権限分離**: `manifest.json` の `actions` は読み取り系（`getState`, `listCommands`, `matchPreview`, `getLogs`, `detectRunning` = `read`）と書き込み・実行系（`saveCommands`, `upsertCommand`, `deleteCommand`, `toggleEnabled`, `testCommand`, `importCsv` = `write`）に分かれています。書き込み権限のない環境では UI が読み取り専用になります。
- **入力検証**: URL は `http:` / `https:` のみ、Store アプリは AUMID 正規表現一致のみ、各文字列フィールドの制御文字（`\x00`〜`\x1f`）は拒否します。
- **秘密情報保護**: 発話ログやホストログへ記録する文字列は `ctx.redact`（未提供時は 300 文字上限）を通します。直近ログはメモリ上に最大 50 件（パネル表示は最新 20 件）のみ保持します。

### OBS 音声切替 (`ync_obs_voice`) との並存仕様

- YNC NEO 側の OBS 連携プラグイン（`streaming/ync_obs_voice/` の `Plugin_OrangeQoon_OBSVoice`）は OBS のシーン・ソース・ミュート・録画操作を担当しつつ、確定した本人の発話をローカル受信口（`127.0.0.1:18775/voice`）へ非同期（Fire-and-Forget）転送します。
- 転送された発話は Marust の `voice-inlet` が `voice.utterance` としてイベントバスに配信し、`voice-app-control` はそのうち **PC アプリの起動・終了と SMTC メディア操作のみ** を担当します。
- これにより、たとえば「キッチンカメラ付けて」という 1 回の発話に対して `voice-app-control` が `iVCam.exe` を起動し、同時に `ync_obs_voice` 側で OBS のソース表示を切り替えるような連動を、機能を混ぜずに並存させられます。
- **旧 C# 版プラグインとの二重実行防止**: YNC NEO 側に旧 C# 版のアプリ音声操作プラグイン（例: `<YNC_Neo>\Plugin\Plugin_OrangeQoon_AppVoice\`）が入ったまま `voice-app-control` を `live` にすると、同じ合言葉で 2 重に起動・終了が走ります。移行確認中は `voice-app-control` を `shadow` にするか旧プラグインを一時無効化し、実機動作確認後に旧 C# 側を外して運用してください。

## 開発・テスト

リポジトリルートから以下を実行できます。

```text
node streaming/marust-plugins/plugins/voice-app-control/test/normalizer.test.js
node streaming/marust-plugins/plugins/voice-app-control/test/store-import.test.js
node streaming/marust-plugins/plugins/voice-app-control/test/executor.test.js
node streaming/marust-plugins/plugins/voice-app-control/test/plugin.test.js
node streaming/marust-plugins/plugins/voice-app-control/test/ui.test.js
node --test streaming/marust-plugins/plugins/voice-app-control/test/*.test.js
```

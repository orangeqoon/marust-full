# Full 0.3.2（試験公開）

- コアと公開プラグイン（計 **52 プラグイン**）を同梱したフルパッケージ版です。作者用プラグイン・`notify-discord`（dev 用）・認証情報・利用履歴・`state/` は含みません。
- **新規サイトプラグイン**: **ふわっち (`whowatch`)** を追加し、対応配信サイトを **12 サイト** へ拡大しました（`plugin-layers.json`・`bulk-title`・`site-add` 対応済み）。
- **音声認識・操作の改善 (`voice-inlet`, `voice-chrome-stt`, `voice-obs-control`)**:
  - `isInterim=true` の認識途中発話がタイトル変更や Groq を誤爆しないよう修正し、`getModel` 呼び出しに安全ガードを追加。
  - タイトル変更の区切りなし発話（「タイトル変更絵の練習」等）、前置ノイズ許容、フィラー維持、Groq 拒否時の入力待ち 1 回延長、誤変換補正プロンプトを改善。
  - `voice-chrome-stt` の認識器安定化・`voice-obs-control` の動作改善。
- **プラグイン更新・安定化**:
  - `gcal` v1.2.9: 題名変更時に旧予定を上書きせず分割登録する方式へ変更。
  - `timer`: アプリ再起動を跨いだタイマー実行状態の永続化。
  - `ui-standard`: ポップアウト窓のピン留め・ゴースト状態の永続化。
  - `fc2`: 認証更新（`auth.updated`）後の自動リトライ対応。
  - `youtube`: 枠切替のギャップ調整・403 理由保持・リセットループ防止。
  - `host/core`・`host/layer1`: 配信操作調停（停止優先・`generation` 管理・開始中 `stopAll` 競合補償）・`fanout-gate` 整理、および OBS 単発停止（`reason: "obs"`）で `stoppingActive` が固着しないよう修正（`obs-start-sync` の再接続失敗時 `error` 記録も追加）。

## 利用上の注意

- 新規環境の自動送信や live 設定を勝手に有効にしません。利用者自身のログインと対象 OBS 出力の選択が必要です。
- 未署名の試験公開版として配布します。初回起動時に SmartScreen 警告が出る場合があります（「詳細情報」→「実行」）。
- OBS プラグイン（改造版 `obs-multi-rtmp`）は GPL-2.0 のため別配布です。
- 別 PC での実機確認・ZIP 単体起動での全機能通し確認は未実施です。

## 検証範囲

- 構文検査（`test/check-syntax.js`）: 798 files, 0 failed
- 秘密情報・作者パス検査（`export-public.js --scan`）: 既知の誤検知 1 件（`plugins/voice-app-control/test/ui.test.js` の禁止パス検証正規表現）を除き 0 件
- `voice-inlet` 単体テスト: 17/17 pass

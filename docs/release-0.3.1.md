# Full 0.3.1（試験公開）

- コアと公開プラグイン（計 **51 プラグイン**）を同梱したフルパッケージ版です。作者用プラグイン・`notify-discord`（dev 用）・認証情報・利用履歴・`state/` は含みません。
- 対応配信サイトを 11 サイト（既存の 10 サイトに加え **VK Live (`vk`)**）へ拡大しました。
- **Marust 単体完結の音声認識・操作パイプライン**: `voice-chrome-stt`（専用プロファイルの Chrome / Web Speech API）→ `voice-inlet`（`voice.utterance` 配信）→ `voice-obs-control` / `voice-app-control` / `voice-display-brightness`。ゆかコネ等の外部アプリを介さずに音声で OBS・アプリ操作が可能です（ゆかコネ WS ブリッジはオプション）。
- **OBS 配信開始連動・Twitch 48時間切断対策**: `obs-start-sync` v0.4.1（Twitch メイン出力 47h50m 予防再接続・Helix フォールバック）、`raid-twitch` v0.1.6（`suppressNext`）、`raid-auto-comment` v0.1.2（EventSub `stream.offline` 連携）。
- **その他追加プラグイン**: `scene-stream-gate`, `scene-title-sync`, `scene-title-editor`, `kick-raid-auto-comment`, `music-link-reply`, `thumbnail`（エクスプローラー右クリック連携）。
- `orangeqoon/marust-minimum` と同様に、Windows ポータブル版ビルド用ワークフロー（`.github/workflows/release.yml`・SignPath 署名準備コメント付き）と `cli/build-edition.js`（`win32metadata` 整備）を揃えています。

## 利用上の注意

- 新規環境の自動送信や live 設定を勝手に有効にしません。利用者自身のログインと対象 OBS 出力の選択が必要です。
- 未署名の試験公開版として配布します。初回起動時に SmartScreen 警告が出る場合があります（「詳細情報」→「実行」）。
- OBS プラグイン（改造版 `obs-multi-rtmp`）は GPL-2.0 のため別配布です。
- 別 PC での実機確認・ZIP 単体起動での全機能通し確認は未実施です。

## 検証範囲

- 構文検査: 789 files, 0 failed
- 秘密情報・作者パス検査（`export-public.js`）: ビルド済み ZIP 内（`resources/app`, `plugins/`）0 findings
- セキュリティテスト: 4/7 pass（`logs`, `gateway`, `paths`, `xss` 合格）。未通過の 3 件は、新規追加プラグインの `defaultMode: "live"`（`plugins.test.js`）、`raid-auto-comment` の `fetch` リダイレクト指定（`transport.test.js`）、権限スナップショット差分（`api-permissions.test.js`）。
- 主要プラグイン単体試験（`obs-start-sync`, `raid-auto-comment`, `voice-inlet`）: 30/32 pass

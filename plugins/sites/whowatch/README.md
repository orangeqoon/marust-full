# ふわっち（Whowatch）プラグイン

丸スト（Marust）用のふわっち対応 Layer 1 プラグイン（`site-whowatch` / `slot-whowatch`）。
詳細な調査ログ・検証経緯・サイト固有の仕様は [docs/sites/whowatch.md](../../../docs/sites/whowatch.md) を正本とする。

> 秘密値（Cookie / `X-WHOWATCH-DEVICE-ID` / ストリームキー）はこのディレクトリに保存しない（`ctx.secrets` 金庫のみ使用）。

## ファイル構成

| ファイル | 役割 |
|---|---|
| `manifest.json` | 権限・アクション・`peers`・`external.hosts` 宣言 |
| `site.js` | エンコーダ規定値管理、タイトル/テロップ/ゲーム変更、サムネ送信、コメント送信、`lastTitle` 保存 |
| `slot.js` | 枠開始・終了、`autoRestart`（自動枠再開）、`lastLiveTitle` 保存、`autoSwitchGameMode`（枠作り直し）、わんコメ自動再接続 |
| `lib/whowatch-api.js` | 内部 API クライアント（`api.whowatch.tv` 固定）、30 文字制限整形、カテゴリ判定 |
| `lib/encoder-policy.js` | 既定値兼上限プロファイル（`1280x720 / 20fps / CBR 1800kbps / keyint 2s / bf 0 / AAC 192kbps`） |
| `ui/panel.html` / `ui/panel.js` | 設定・枠開始・ゲーム検索・ライブ ID 同期・自動再開/自動切替トグル UI |

## 主な仕様と運用ルール

- **タイトル上限**: 30 Unicode コードポイント（全角・半角ともに 1 文字）。超過時は `fitWhowatchTitle()` で `日本語 : English` の日本語先頭を維持しつつ英語末尾を削る。
- **新枠作成時のタイトル引き継ぎ**（`resolveCurrentTitle()`）:
  1. 明示指定の `params.title`
  2. `site-whowatch.getStatus` の `lastTitle`（`peers` 経由）
  3. `slot-whowatch` が実枠（`GET /users/{userPath}/profile`）から記憶した `lastLiveTitle`
  4. `config.title`（既定値）
- **自動枠再開（`autoRestart`、既定 `false`）**:
  - 30 秒間隔で監視し、`mode === 'live'`・`autoRestart: true`・手動終了でない・OBS 配信中（`ctx.obs.getStreamStatus()` / `needs: "obs.read"`）・プロフィール API が明確に `not-live`・クールダウン 60 秒・連続失敗 5 回未満のときのみ新枠を作成する。
  - `endNow()` 成功時は `manualStopped` を立てて自動再開を抑止（OFF→ON 保存または `resumeAutoRestart: true` で解除）。
  - `syncLiveId()` / `saveSlotConfig()` で枠が無くても `userPath` を先に保存する。
- **ゲーム系カテゴリ自動切替（`autoSwitchGameMode`、既定 `true`）**:
  - `GET https://api.whowatch.tv/game_titles` は **認証必須**（未認証だと `A-001`）。Cookie と `X-WHOWATCH-DEVICE-ID` を付与して取得する。
  - 非ゲーム一覧（`Just Chatting` / `Art` / `Co-working & Study` / `I'm Only Sleeping` / `Software and Game Development` / 雑談・作業等）→ `MOVIE`
  - `/game_titles` 一致（`title` / `kana`）→ `GAME`（該当 `id`）
  - 上記以外の未知カテゴリ → `is_miscellaneous === true`（その他・自由入力 `game_title_name`）で `GAME`
  - `MOVIE` ⇄ `GAME` の切替が必要な場合は、確認なしで現枠終了（`mark: mode-switch`、`manualStopped` は立てない）→ タイトル引き継ぎで新枠作成 → `activeLiveId` 同期 → わんコメ自動再接続を実行する。
- **わんコメ自動再接続（`reconnectOneCommeWhowatch()`）**:
  - わんコメ `#ふわっち` はプロフィール URL（`https://whowatch.tv/profile/w:<handle>`）でも枠切替後に `meta.url` が旧枠のまま残る場合がある。
  - 自動再開成功時および `already-live` 時に `meta.url` が最新枠 ID と不一致なら（クールダウン 120 秒）、`http://127.0.0.1:11180/api/services/<id>` で `enabled: false → true` に再接続する。

## 権限と `peers` 連携

- `roles.site`: `peers.methods: ["switchModeAndRestart"]`, `needs: ["peers", "secrets", "storage", "external.open"]`
- `roles.slot`: `peers.methods: ["getStatus", "setActiveLiveId"]`, `needs: ["obs.events", "obs.read", "peers", "secrets", "storage"]`, `external.hosts: ["api.whowatch.tv", "127.0.0.1"]`
- ※ `site` と `slot` は `storage` が分離されているため、状態連携は `peers` 経由で行う。

## OBS 開始・停止連動

- `slot-whowatch` は `StreamStateChanged`（`obs.events`）を購読する。
  - 開始（`outputActive === true` / `OBS_WEBSOCKET_OUTPUT_STARTED`）時: `autoStartOnObs`（既定 `true`）が有効なら `manualStopped` と `consecutiveFails` を解除し、`userPath` で既存枠が無いことを確認したうえで、直近タイトルを引き継いで `publishNow()` → `site-whowatch` 同期 → わんコメ再接続を実行する。
  - 停止（`outputActive === false` / `OBS_WEBSOCKET_OUTPUT_STOPPED`）時: `lastLiveId`（空なら `userPath` 経由で現行枠取得）に対し `endNow({ mark: 'obs-stop' })` を実行し、`manualStopped = true` を立てて `site-whowatch` の `activeLiveId` をクリアする（`legacy` / `shadow` では何もしない）。
- OBS 側の送信は `obs-multi-rtmp` のふわっちターゲットで `sync-start: true` / `sync-stop: true` を有効にしておく。

## 既知の制約・未解決事項

- **次枠 URL の事前発行・自動転送は不可**: 枠 URL（`/viewer/{liveId}`）は開始時に初めて発行される。終了前の動線案内は固定プロフィール URL（`https://whowatch.tv/profile/w:<handle>`）を使う。
- **コメント送信 `C-103`**: `POST /lives/{liveId}/comments` で `HTTP 200` / `{"error":"C-103"}` が返る現象を確認済み（2026-12-23）。配信画面側の実際の送信ペイロード確認または `telop` 更新代替が未検証。
- **配信中のカテゴリ変更不可**: `category_id` および `MOVIE` ⇄ `GAME` は `POST /lives` 開始時のみ指定可能（`GAME` 同士の同一 `enabled_monetization` 変更のみ配信中に可能）。
- **長時間枠**: `IVS_THIRD_PARTY_APPLICATION` モードでは `time_limit: 21600`（6 時間）が付与される（実測）。
- **サムネイル**: `plugins/thumbnail/` からの実画像アップロード（`/snapshot`）が IVS の映像フレーム（`latest_thumbnail_url`）に上書きされないかは要実機確認。
- **ローカル配信の制限**: `manualStopped` はメモリ保持のみ。再起動を跨ぐ永続化や `check-error` 時のバックオフは必要に応じ追加検討。

## 検証コマンド

リポジトリルートから実行:

```powershell
node -c streaming/marust/plugins/sites/whowatch/lib/whowatch-api.js
node -c streaming/marust/plugins/sites/whowatch/site.js
node -c streaming/marust/plugins/sites/whowatch/slot.js
node -c streaming/marust/plugins/sites/whowatch/ui/panel.js
node --test streaming/marust/test/whowatch.test.js streaming/marust/test/whowatch-slot.test.js
npm --prefix streaming/marust run doctor
```

変更後は `streaming/marust/dist/editions/full/plugins/sites/whowatch/` へ同期すること。`manifest.json` 変更の反映には丸スト再起動が必要。

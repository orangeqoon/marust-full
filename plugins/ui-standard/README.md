# 丸スト標準画面（ui-standard）

丸スト（marust）の既定 Web UI シェルプラグインです。Dockview によるドッキングウィンドウ、初級（basic）・中級（standard）・上級（advanced）の 3 段階表示、配信操作、タイトル・カテゴリの一括同期、サイト別設定、プラグイン管理を提供します。

- プラグインID: `ui-standard`
- 版: `1.2.0`
- 種別: `kind: "shell"`, `tier: "basic"`, `audience: "public"`, `isDefault: true`

---

## 1. 概要と特徴

本プラグインは保護対象カーネル（`host/`, `ui/`, `main.js`, `electron-main.js`）を変更せず、公開 API（`hub.*`, `engine.*`, `destination.*`, `sites.*`, `modes.*` 等）を通じて丸ストの全機能をブラウザおよび Electron ウィンドウへ提供します。

- **3 段階表示（UI レベル）**:
  - `basic`（初級）: 配信開始・停止とサイト別ボタンのみの極小レイアウト。
  - `standard`（中級）: タイトル設定と配信ボタンを主軸にした標準レイアウト。
  - `advanced`（上級）: 案A 2 カラムマスター／ディテール配信操作、Dockview による自由なパネル配置、全機能へのアクセス。
- **案A 2 カラム・マスター／ディテール配信操作（1.2.0）**:
  - 左カラム（`.home-master`）に操作ツールバーと配信ボタン一覧、右カラム（`.home-inspector`）に選択中サイトの URL・ストリームキー・削除・重複整理インスペクタを常時並べて表示。
  - 各ボタン右上に配置された **`⋯`**（`.site-btn-corner`）により、配信操作モードを切り替えることなく 1 クリックで任意の配信先を右パネルへ展開。
  - 画面幅 820px 以下または初級・中級モードでは自動的に 1 カラムへフォールバック。

---

## 2. ファイル構成

```text
plugins/ui-standard/
├── manifest.json                  # プラグイン定義（版 1.2.0）
├── README.md                      # 本文書（仕様・アーキテクチャ・使い方）
├── WORKLOG.md                     # 改定履歴・作業記録
├── shell/
│   ├── template.html              # シェル HTML テンプレート
│   ├── hub.js                     # シェル起動・Dockview ドック管理・API 通信
│   ├── hub.css                    # スタイル定義（2 カラム、テーマ、アクセシビリティ）
│   ├── strings.js                 # 日本語 UI 文字列辞書
│   ├── menubar.js                 # メニューバー・レイアウト切替
│   ├── shell-settings.js          # UI 設定・表示レベル管理
│   ├── core/                      # パネル基盤・ウィンドウ連携ユーティリティ
│   │   ├── util.js                # marustRemoveTargetFlow 共通削除フロー
│   │   └── ...
│   └── panels/                    # 個別パネル実装
│       ├── home.js                # ホーム（配信開始・停止、案A 2 カラム、タイトル送信）
│       ├── destinations.js        # 配信ボタンパネル（ボタン群、右インスペクタ連携）
│       ├── site-add.js            # サイトを足す（URL/キー入力、やり直し削除、自動有効化）
│       ├── obs-connect.js         # OBS 接続パネル
│       ├── sites.js               # サイト連携一覧
│       ├── features.js            # 機能を足す（プラグイン一覧）
│       └── ...
└── test/                          # プラグイン単体・画面描画テスト
    ├── easy-add-delete.test.js    # 追加・削除・重複整理・案A ユニットテスト
    ├── easy-add-delete-render-smoke.cjs # Electron 実 DOM レンダリングスモークテスト
    └── ...
```

---

## 3. 配信操作 UI 仕様（案A）

### 3.1 左カラム: 配信ボタン群（`.home-master`）
- **ツールバー（`.stream-btn-toolbar`）**:
  - 左: `[通常操作中（クリックで配信／停止）]` / `[編集中（クリックで選択 → 右で編集）]` トグルボタン。
  - 右: プライマリ色の **`[＋ サイトを足す]`** ボタン。
  - 下部: 操作ガイドヒント（`各ボタンの右上「⋯」でも右パネルに開けます`）。
- **サイトボタン（`.site-btn-card`）**:
  - 各ボタンを `.site-btn-card` で包み、タイル本体（`.site-btn`）と右上の小さな `⋯` ボタン（`.site-btn-corner`、フォントサイズ 13px、アクセシブル名称付き、ボタン非ネスト）を配置。
  - 通常モードでのタイルクリック: 配信開始／停止（停止中で未設定・無効のタイルは直接右インスペクタを選択）。
  - 右上 `⋯` クリック: 配信を開始・停止させず、即座に対象サイトを右インスペクタに選択表示。
  - 選択中のタイルには `.is-selected` 青枠リングが点灯。
  - 重複する同一サイト名のボタンがある場合、サブ表示に `••••末尾4桁` または `未設定 · 右編集` を明示して判別可能。

### 3.2 右カラム: 常時インスペクタ（`.home-inline-editor.home-inspector`）
- 上級モードでは常時表示（初期ロード時に未設定の非メイン出力または先頭サイトを自動選択）。
- **操作項目**:
  - 配信開始／停止ボタン（現在の状態表示）
  - `[一括配信に含める（配信先を使う）]` チェックボックス
  - `[自動枠取り]` チェックボックス（YouTube / ニコ生のみ）
  - `[追加／やり直し]` ボタン（該当サイトを選択して「サイトを足す」へ遷移）
  - `[キー未設定の重複（N 件）を消す]` ボタン（同一サイトの停止中かつキー未設定な重複出力を 1 クリックで一括削除）
  - ターゲット別バッジ（`OBSのみ・未連携` / `キー: ••••末尾` / `キー: 未設定`）
  - サーバー URL・ストリームキー入力欄（最初から開いた状態で即編集可能、パスワードマスク、フォーカス保護）
  - 右下に分離された安全な赤色削除ボタン（`[この 1 件を削除]` / `[全 N 件を OBS から削除]`）
- **`[＋ サイトを足す]` 連携**:
  - ツールバーの `[＋ サイトを足す]` を押すと、右インスペクタが「追加するサイトを選ぶ」カードグリッド（各サイト＋カスタム RTMP ＋ `[戻る]`）へ切り替わり、選択したサイトの追加画面へスムーズに誘導。

---

## 4. ターゲット整理と安全な削除フロー（`marustRemoveTargetFlow`）

配信中・接続中・再接続中の OBS 出力を削除しようとした際の事故を防ぐため、`shell/core/util.js` の `marustRemoveTargetFlow` により安全なシーケンスを徹底しています。

1. 配信中/接続中の場合、ボタン表記を **`止めてから削除`** に変更。
2. 確認ダイアログ後、まず `engine.stop({ id })` を発行。
3. 停止完了（`stopped` または消滅）を最大約 1.8 秒間待機。
4. 停止確認後に `engine.remove({ id })` を呼び出し。
5. 成功後、残存リンクによる不整合を防ぐため `engine.unlink({ destinationId })` を実行。
6. いずれかの段階でエラーが発生した場合は処理を中断し、ステータス欄へ明確に理由を表示。

---

## 5. 本番稼働環境（`dist/`）への安全な反映手順

稼働中の丸スト（`dist/editions/full/marust.exe`）は、ビルド先フォルダ `dist/editions/full/plugins/ui-standard/` を参照します。OBS 出力や丸スト本体を停止させずに UI を最新化する手順は以下の通りです。

```powershell
# 1. ワークスペース側 ui-standard を dist 側へ同期（test / node_modules / 隠しファイル除外）
node -e "const fs=require('fs'),path=require('path');const src='streaming/marust/plugins/ui-standard',dst='streaming/marust/dist/editions/full/plugins/ui-standard';fs.rmSync(dst,{recursive:true,force:true});fs.cpSync(src,dst,{recursive:true,filter:(f)=>{const n=path.basename(f);return n!=='test'&&n!=='node_modules'&&!n.startsWith('.');}});"

# 2. 稼働中の丸ストに UI ホットリロードを指示（配信・OBS 出力は継続）
node streaming/marust/cli/marust.js ui reload all

# 3. 稼働状態の確認
node streaming/marust/cli/marust.js status
```

---

## 6. テストと検証

丸ストのリポジトリルート（`streaming/marust/`）から以下のコマンドを実行します。

```powershell
# 構文・カーネル不変検査・型検査
npm run check

# ui-standard 関連の主要単体テスト
node --test plugins/ui-standard/test/easy-add-delete.test.js plugins/ui-standard/test/stream-server-editor.test.js plugins/ui-standard/test/disabled-output-recovery.test.js test/w67-ui-simplify.test.js test/r8-home.test.js

# Electron 実 DOM レンダリングスモークテスト（スクリーンショット自動生成）
.\node_modules\.bin\electron.cmd plugins/ui-standard/test/easy-add-delete-render-smoke.cjs
```

---

## 7. 関連ドキュメント

- 作業記録・改定履歴: [WORKLOG.md](WORKLOG.md)
- 配信先追加・削除 UI 設計書: [../../docs/EASY-ADD-DELETE-UI.md](../../docs/EASY-ADD-DELETE-UI.md)
- ツイキャス対応記録: [../../docs/sites/twitcasting.md](../../docs/sites/twitcasting.md)

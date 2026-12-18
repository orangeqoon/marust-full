# シーン対応表エディタ（scene-title-editor）

OBS の番組シーン名 ↔ 題名・カテゴリ対応表（`scene-titles.json`）を、表形式で編集する marust プラグインです。

**scene-title-sync v1.2.0 本体は変更しません。** 同期（シーン監視・予約送信）は従来どおり scene-title-sync が担当し、このプラグインは編集 UI だけを提供します。

## 開き方

1. marust を起動（または既に起動中なら、このプラグインを読み込んだあと）
2. メニュー **ツール** → **シーン対応表エディタ…**
3. または機能一覧から「シーン対応表エディタ」

初回だけ、外から入れたプラグインとして **legacy** のときは、画面のプラグイン管理で **live（または shadow）に入れて**ください。開発者モードなら `marust plugin reload scene-title-editor` で取り込みできます。

## できること

- 対応表の一覧・編集（シーン名／題名／カテゴリ）
- 行の追加・削除
- お気に入りからの候補（datalist）＋自由入力
- 題名だけ／カテゴリだけの行
- 保存時に `.bak-yyyyMMdd-HHmmss` バックアップ
- ライブ保存時は次の両方へ同期:
  - `%APPDATA%\marust\data\marust\scene-titles.json`

## 置き場

- ソース: `streaming/marust-plugins/plugins/scene-title-editor/`
- 配布ミラー: `streaming/marust/dist/editions/full/plugins/scene-title-editor/`

## 試験

```
node test/scene-title-editor.test.js
```

# 配信サムネイル（thumbnail）

丸ストの画面へ JPG／PNG をドラッグ＆ドロップし、選択したサイトの固定サイズへ拡大して画面全体を埋めるように中央基準で切り抜き、YouTube またはニコ生のサムネイルへ設定します。余白や引き伸ばしは使いません。

## 使い方

1. 丸ストの上級画面で「ツール」→「サムネイル」を開く。
2. 画像をドロップするかファイルを選ぶ。
3. YouTube、ニコ生の反映先を複数選ぶ。
4. 「現在の配信枠」または動画IDを指定する。
5. liveモードで「選択サイトへ反映」を押す。プレビュー画像をクリックしても反映できる。
6. 「確認なしで即時反映」を有効にすると、画像選択後に自動で全選択サイトへ反映する。
7. 「スクリーンショットを撮って取り込む」から撮影した画像も同じ経路で反映できる。

## Windowsのスクショ連携

`windows/install-share.ps1` は、Snipping Toolの共有先として画像受信ヘルパーを登録します。受信後の保留・即時反映はバックエンドで管理し、即時反映ONではタブを開く必要はありません。クリップボード監視は専用設定でONにしたときだけ動作します。共有の受付完了と、サイトへの反映完了は区別して表示します。

Sparse Packageの登録にはWindows SDK、署名証明書、Windows 10 2004以降が必要です。登録を外すときは `windows/uninstall-share.ps1` を使います。これは丸ストCoreの変更ではなく、thumbnailプラグインのWindows連携部品です。

legacyでは停止中、shadowでは画像検証とプレビューだけを行い、liveのときだけ外部サイトへ送信します。

入力は JPG／JPEG／PNG、32 MiB・40,000,000画素以下です。入力画像の縦横は任意で、元画像を変更せずに回転情報を反映し、サイト別の固定サイズへ拡大して中央から切り抜きます。出力は2 MiB以下のJPEGです。

## 認証とモード

YouTube は `youtube.oauth`、ニコ生は `cookies.niconico-main` を丸ストの秘密保管から読みます。秘密値を画面・ログ・CLI引数へ貼り付けないでください。

- `legacy`: 送信しません。
- `shadow`: 画像と対象を検証しますが、YouTubeへ送信しません。
- `live`: 選択したサイトへ送信します。

## API

- `thumbnail.check`
- `thumbnail.preview`
- `thumbnail.status`
- `thumbnail.set`
- `thumbnail.setBatch`
- `thumbnail.preferences`
- `thumbnail.importImage`
- `thumbnail.captureReady`
- `thumbnail.clearPending`

サイト選択、即時反映、対象指定はプラグイン専用の `thumbnail-settings.json` に保存され、画面再読み込みやMarustの再起動後も復元されます。認証情報はこの設定ファイルには保存しません。

テストは偽HTTPだけを使い、Google、YouTube、OBS、Twitchへ接続しません。

## 対象外

Twitch、OBSからのフレーム取得、Windows全体の左クリック監視、文字・ロゴ・テンプレート合成は未実装です。スクリーンショットはMarust画面から利用者が明示的に撮影します。

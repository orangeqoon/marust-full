# Snipping Tool共有連携の覚書

## 目的

このフォルダのSparse Packageは、Snipping Toolの「共有」に「Marustでサムネイルにする」を追加するためのthumbnailプラグイン専用部品です。Marust Coreの変更ではありません。

## 現在の配置と更新

### Explorer登録の永続化（2026-11-08）

`context-menu.ps1` が、次の自分の HKCU キーだけを対象に静的な verb を登録・診断します。

- `check`: 現在の登録、MUIVerb、Icon、command、対象の ProgID を読み取り、変更しない。
- `install`: `image`、`.png`、`.jpg`、`.jpeg` と現在の ProgID に登録する。
- `repair`: 現在の ProgID へ古い実行先・アイコンを直し、所有マーカーのある古い ProgID キーだけを整理する。
- `uninstall`: `MarustOwner` または旧形式の自分の表示名・command が一致するキーだけを削除する。既定の画像アプリや UserChoice は変更しない。

互換入口は次のとおりです。引数なしは install です。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\cli\install-thumbnail-context-menu.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\cli\install-thumbnail-context-menu.ps1 -Check
powershell -NoProfile -ExecutionPolicy Bypass -File .\cli\install-thumbnail-context-menu.ps1 -Repair
powershell -NoProfile -ExecutionPolicy Bypass -File .\cli\install-thumbnail-context-menu.ps1 -Uninstall
```

`-DryRun -Json` はレジストリを書き換えず、実行先・Icon・quote 済み command と操作計画を返します。日本語、空白、`&` を含む配置でも、Node と JS の絶対パスを個別に引用します。アイコンはこのフォルダの `assets/thumbnail.ico`（既存の緑の丸の Marust アイコンの固定コピー）です。`SHChangeNotify` は実際に変更した場合だけ呼びます。

右クリック入口は `cli/thumbnail-context.js` から既存の `thumbnail file --yes` を呼び、応答を JSON で検査します。Marust が停止中・未接続・応答時間切れなら元画像を移動・削除せず、具体的な復旧方法をダイアログに表示します。Marust へ到達できた場合の保留・再試行は、既存の thumbnail ジョブキューを使います。

起動時の `check` 呼び出し、メニュー有効設定、利用者が明示した `repair`／`uninstall` 操作、停止中の再試行またはキュー引き渡しは、thumbnail の本体・画面側で統合します。このフォルダの登録スクリプトは、起動時に削除された項目を勝手に復活させません。

### Explorerの画像メニュー（2026-11-07）

最終確認: 利用者の承認を受けてExplorerを再起動し、Screenshotsフォルダ内のPNG画像を右クリック。実画面で「Marustでサムネイルにする」が通常メニュー上部に表示されることを確認した。登録値の存在だけでなく表示まで確認済み。項目を選択しての外部サイト送信は、この表示確認では実施していない。

追加実機確認: 既定アプリのProgIDにも登録し、MUIVerbと同期SHChangeNotifyを追加した。実ハイブ（HKEY_USERSのユーザーClasses）でも表示名・commandの存在を確認。ただし稼働中Explorerでメニューを開き直しても項目が出ないことを画面で確認したため、表示問題は未解決。分類不足だけが原因だったとは断定しない。次はExplorer再起動後の確認が必要（複数のフォルダウィンドウが開いているため、利用者とタイミングを合わせる）。

共有先の登録とは別に、`cli/install-thumbnail-context-menu.ps1` が画像メニューを登録する。画像全般の `SystemFileAssociations/image` だけでは利用者のメニューに表示されなかったため、`.png` / `.jpg` / `.jpeg` の各分類にも同じ項目を登録し、SHChangeNotifyでExplorerへ変更を通知した。各キーの日本語表示名とNode呼び出し先を実機確認した。メニューを閉じて開き直した際の実表示は利用者確認待ち。項目選択は保存済み設定による明示送信であり、ファイルを選択するだけでは送信しない。

- `install-share.ps1` はソース開発用。SDKと既存の開発署名証明書を使って、このPCに登録する。
- ヘルパーは `receiver/releases/<version>-<unique-id>/` へ新規配置し、署名検証と登録成功後に `windows/out/active-receiver.txt` を更新する。以前の配置は回復用に保持する。
- クリップボード監視もactive-receiver.txtのヘルパーを使う。共有の処理中はインストールを中止し、既存画像の転送を強制終了しない。
- 共有画像は先に`%LOCALAPPDATA%\Marust\thumbnail\share-queue`へ移し、共有完了通知後にCLIへ転送する。Marust停止中やCLI失敗時も画像を残し、次の共有またはクリップボード監視開始時に再試行する。
- 受信EXEは`receiver-node.txt`、`MARUST_NODE`、PATHの順にNodeを解決する。WindowsシェルのPATHが通常のPowerShellと違っても、ビルド時に記録したNodeを使える。
- 共有から起動するNode CLIは`UseShellExecute=false`、`CreateNoWindow=true`、`WindowStyle=Hidden`で起動し、コンソール画面を表示しない。
- `-ExternalLocation` による任意の古いEXEの登録は受け付けない。ソースから一式を配置する。
- 画像の一時名は全経路で一意。クリップボードはPNGで保存し、同じスクショを別経路で取り込む場合の非可逆圧縮を避ける。
- 最終Windows診断: `Marust.Thumbnail_1.0.0.6` / `Status=Ok`。署名・表示名・設定・配置診断と受信補助処理試験に合格。共有メニューから実サイトへの反映は別の確認項目。

この後のインストール詳細は初期実装時の経緯を含む。現在の配置・更新では本節を優先する。

## インストールの流れ

`install-share.ps1` は次の順番で実行します。

1. `receiver/MarustThumbnailReceiver.csproj`をwin-x64・self-containedでpublishする。
2. `AppxManifest.xml`をSparse Package用MSIXとしてMakeAppxでpackする。MSIXにはマニフェストだけを入れ、実行ファイルとAssetsは`receiver/publish`に置く。
3. `CN=Marust Thumbnail Dev`の開発用CodeSigning証明書を作成または再利用する。
4. 証明書の公開部分をCurrentUserの`TrustedPeople`と`Root`へ登録する。管理者実行時はLocalMachineの同じストアにも登録する。
5. signtoolでMSIXに署名する。
6. 旧版の`Marust.Thumbnail`を解除してから、Package Manager APIで外部場所付き登録を行う。

登録前に必要な値は次の3か所で一致させる。

- MSIXの`Identity Name`：`Marust.Thumbnail`
- MSIXの`Publisher`：`CN=Marust Thumbnail Dev`
- Receiverの`app.manifest`にある`packageName`、`publisher`、`applicationId`

## 今回の問題と解決

### 2026-11-07 受信から送信までの修復

- 単一EXEはAppContext.BaseDirectoryが展開先になる構成だったため、EXE隣のreceiver-root.txtを見つけられなかった。Environment.ProcessPathから配置場所を求める。
- CLIの終了コードだけでなく、JSONのokとjobIdを検証してから共有受付を完了する。サイト反映の成否はMarustのジョブ結果で確認する。
- 共有受付とCLI転送を分離し、画像保存後に`ReportCompleted`を呼ぶ。CLI転送失敗は共有処理を固まらせず、保留キューの状態として扱う。
- StorageItemsに加えてBitmapのみの共有もPNG化して受け付ける。
- 診断ログはユーザーのLocalAppData配下 `Marust/thumbnail/diagnostics/receiver.log` に集約。画像内容やCLI出力をログへ複写しない。
- ビルド時にroot設定を生成する。MSIXは1.0.0.1へ更新し、署名検証後に登録を更新する。先に旧登録を削除しない。
- 開発署名はCurrentUser/Myの証明書をthumbprintで指定する。新たなPFX書き出しやRootストア登録は行わず、必要なTrustedPeople登録の失敗は明示する。既存の証明書は勝手に削除しない。
- ヘルパーの純粋処理試験: `dotnet run --project plugins/thumbnail/receiver.tests/MarustThumbnailReceiver.Tests.csproj`。追加テストフレームワークを導入しないコンソール試験として実行する。
- 読み取り診断: `powershell -NoProfile -ExecutionPolicy Bypass -File plugins/thumbnail/windows/test-share.ps1`。登録・署名成功と、共有から実サイトまでの動作成功は別に確認する。
- 更新を受信EXE自身のPackageManagerから行うと、自己パッケージが使用中のため0x80073D02で失敗することを実機で確認した。現在のinstall-share.ps1は受信ヘルパーを終了後、PowerShellのAdd-AppxPackageで外部場所付き更新を行う。1.0.0.1 / Status=Okへの更新を確認した。

以下の「インストールの流れ」は初期対応の履歴を含む。現在のスクリプト動作はこの修復節を優先する。

- `0x800B0109`：署名証明書のルートが信頼されていなかった。開発証明書をTrustedPeople/Rootへ登録した。
- `0x800B0100`：未署名MSIXを登録していた。MakeAppx後に必ずsigntoolで署名するようにした。
- `0x80070570`：Sparse Packageの構成・マニフェストを修正した。uap10名前空間を公式の`http://schemas.microsoft.com/appx/manifest/uap/windows10/10`に統一し、EXEへidentity metadataを埋め込んだ。
- 日本語の文字化け：PowerShell 5.1の`Get-Content`がUTF-8マニフェストをANSIとして読んでいた。`build-share.ps1`で`-Encoding UTF8`を指定した。
- 同じバージョンの再登録失敗：旧`Marust.Thumbnail`を先にRemove-AppxPackageする処理を追加した。

### 2026-11-11 共有処理の固着修正

- 症状：Snipping Toolの「共有」からMarustを選ぶとWindowsシェルエクスペリエンスが残り、共有が完了しないことがあった。
- 原因：受信EXEが`thumbnail.captureReady`のCLI完了を待ってから`ReportCompleted`を呼んでいた。また、Nodeを`node.exe`のPATHだけで解決していた。
- 解決：画像をLocalAppDataの`share-queue`へ移してから共有完了を通知し、CLI転送は後段で実行するように変更した。CLI停止・未接続・タイムアウト時は画像をキューに残し、次の共有またはクリップボード監視開始時に再試行する。Nodeは`receiver-node.txt`、`MARUST_NODE`、PATHの順に解決する。
- 試験：受信ヘルパーのビルド成功、ReceiverSupport試験成功、thumbnail share flow/capture/plugin試験成功、PowerShell構文試験成功。Snipping Toolからの実共有とサイト側表示は未確認。

## 配布時に必要な知識

開発PCで使うだけなら、自己署名のCodeSigning証明書をそのPCの信頼ストアへ登録すればよいです。別のPCへ配る場合は、自己署名証明書を配布するのではなく、信頼されたコード署名証明書でMSIXへ署名するのが基本です。外部場所のReceiver本体、`Assets`、署名済みMSIX、インストール処理を同じ配布物として扱います。

利用者のPCで自己署名版を使う場合は、公開証明書をTrustedPeopleへ信頼登録する管理者操作が必要です。証明書の秘密鍵（PFX）は配布しません。

配布前の確認項目：

- Windows 10 2004（19041）以降であること。
- `MarustThumbnailReceiver.exe`と`Assets`が外部場所にあること。
- MSIXのPublisherと署名証明書のSubjectが一致すること。
- EXEのidentity metadataとMSIXのName/Publisher/Application Idが一致すること。
- PowerShell 5.1でマニフェストを再保存する場合はUTF-8指定を外さないこと。

## 解除

```powershell
powershell -ExecutionPolicy Bypass -File .\plugins\thumbnail\windows\uninstall-share.ps1
```

参考：MicrosoftのSparse Package手順では、`AllowExternalContent`を有効にしたマニフェストをpack・署名し、外部場所を指定して登録します。

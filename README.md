# myBridge Capture

myBridge のCSVエクスポートには名刺画像が含まれないため、ログイン済みブラウザを自動操作して名刺画像を保存する個人利用向けツールです。

CSVの氏名・会社名を使って myBridge 上で検索し、該当する名刺を開き、画像ビューアに表示される名刺画像を保存します。可能な場合はスクリーンショットではなく、ビューア内の `original.jpg` 相当の画像URLから直接保存します。

## 注意

- 自分のアカウント、自分が管理する名刺データに限定して使ってください。
- `.auth`、CSV、出力画像、ログは絶対に公開リポジトリへ含めないでください。
- 大量実行時は `--delay 3000` などで間隔を空けてください。
- myBridge の公式エクスポートAPIではなく、通常のブラウザ操作を自動化するツールです。

## セットアップ

PowerShell では `npm` が実行ポリシーで止まることがあるため、`npm.cmd` を使います。

```powershell
cd C:\path\to\mybridge_capture
npm.cmd install
```

## ログイン

```powershell
npm.cmd run auth
```

このコマンドで開いたブラウザ内で myBridge にログインしてください。ログイン後、ターミナルで Enter を押すと終了します。

ログイン状態は `.auth/profile` に保存されます。普段使っている Edge/Chrome のログイン状態は使い回しません。

## 取得

100件ずつ取得し、保存済み画像の次から再開する基本コマンドです。

```powershell
npm.cmd run capture -- --csv ".\export.csv" --out output --resume --limit 100 --delay 3000
```

範囲を明示して取得する場合:

```powershell
npm.cmd run capture -- --csv ".\export.csv" --out output --start 101 --limit 100 --delay 3000
```

特定番号だけ取得する場合:

```powershell
npm.cmd run capture -- --csv ".\export.csv" --out output --only 123 --delay 3000
npm.cmd run capture -- --csv ".\export.csv" --out output --only 123,130-135 --delay 3000
```

番号は実行ログの `[123/2622]` の左側です。

失敗分だけ再取得する場合:

```powershell
npm.cmd run capture -- --csv ".\export.csv" --out output --retry-failed --limit 100 --delay 3000
```

## 出力

`original.jpg` 相当の画像を保存できた場合:

```text
0001_氏名_会社名.jpg
0001_氏名_会社名_back.jpg
```

`_back` は裏面画像が見つかった場合だけ作成されます。

直接保存に失敗した場合は、フォールバックとして `.png` のスクリーンショットを保存します。

管理用ファイル:

```text
output/status.json
output/failures.json
output/results.json
output/results_0001-0100.json
```

`status.json` は1件処理するたびに更新されます。途中で止まっても、失敗分の確認や再取得ができます。

## 検索ロジック

myBridge の検索は広めの OR 検索に近い挙動をするため、このツールでは複数の検索語を順番に試します。

- 会社名
- CSV内の `?` を中点・削除などに置き換えた会社名候補
- 氏名
- 会社名を分割したトークン
- 氏名 + 会社名

検索結果一覧では会社名が `...` で省略されることがあります。そのため、氏名が強く一致していて名刺サムネイルがある行は、会社名が一覧上で完全一致していなくても候補として扱います。

## 設定

必要な場合だけ `config.example.json` をコピーして調整します。

```powershell
Copy-Item config.example.json config.json
```

`config.json` は git の管理対象外です。

主な設定:

```json
{
  "searchQueryLimit": 6,
  "resultScrollAttempts": 12,
  "resultScrollPixels": 720,
  "waitAfterSearchMs": 2500,
  "waitAfterOpenMs": 1800,
  "waitAfterImageClickMs": 1200,
  "downloadOriginalImages": true
}
```

## 調査用

myBridge 側の画面構造が変わった場合は、調査用コマンドを使います。

```powershell
npm.cmd run inspect
```

`output/inspect/` にページ全体のスクリーンショットと画像候補のJSONが出力されます。

# Yutori Sync（同期プラグイン）

> **English:** Syncs an Obsidian vault with a private GitHub repository, transferring only the files that changed. Uses the GitHub REST API only (no git binary), so it works on desktop and mobile (iOS / Android). Edits from two devices on the same note are kept side by side as a conflict copy, never overwritten. Tokens and workspace files are never uploaded.

Obsidian の保管庫を、GitHub の非公開リポジトリと **変わったファイルだけ** 同期するプラグインです。git 本体を使わず GitHub の API だけで動くので、PC（Windows・Mac）でも、スマホ（iPhone・Android）でも同じものが動きます。

## 同期のしかた
- **いつ**：編集が止まって60秒後／起動したとき／アプリに戻ったとき・離れるとき（スマホ）／ボタンを押したとき。常時つなぎっぱなしにはしません
- **何を**：前回同期したときの「指紋」と比べて、変わったファイルだけを送受信します。何も変わっていなければ、GitHub への問い合わせは1回だけです
- **ぶつかったら**：同じノートを PC とスマホの両方で書き換えていたら、片方を消さずに `メモ（競合 スマホ 2026-12-18 0930）.md` のような別名で残します
- **消した vs 編集した**：片方で消して、もう片方で編集していたら、編集した版を残します
- **同期しないもの**：画面の状態（workspace.json）、プラグインの設定（鍵が入る data.json）、動画・音声、.env、20MB を超えるファイル
- **誤操作よけ**：一度に30件より多く消そうとしたら止めます

## 使い始める（1台目：PC）
1. GitHub で **非公開（Private）** のリポジトリを作る（中身は空でOK）
2. 鍵（Fine-grained personal access token）を作る
   - GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token
   - Repository access：**Only select repositories** で、1 のリポジトリだけ
   - Permissions → Repository permissions → **Contents：Read and write**
3. 下の「インストール」の方法でプラグインを入れる（雛形の保管庫には最初から入っています）

鍵はその端末の中だけに保存され、GitHub には上がりません。

## インストール

### BRAT で入れる（PC・スマホ共通・おすすめ）
1. Obsidian → 設定 → コミュニティプラグイン → 制限モードをオフ →「閲覧」で **BRAT** を探して入れ、オンにする
2. コマンドパレット →「BRAT: Add a beta plugin for testing」
3. `yutori-kun01/yutori-sync` を入れて「Add Plugin」
4. コミュニティプラグインの一覧で **Yutori Sync** をオンにする
5. 設定で「持ち主」「リポジトリ名」「鍵」を入れて「試す」→「今すぐ同期」

### 手で入れる
[リリース](https://github.com/yutori-kun01/yutori-sync/releases) から `main.js` と `manifest.json` をダウンロードし、保管庫の `.obsidian/plugins/yutori-sync/` に入れる。

### スマホの2台目
空の保管庫を作り、BRAT で入れて、PC と同じリポジトリ・別の鍵（または同じ鍵）を設定して同期すると、PC の中身がすべて届きます。

## 開発
```
npm install
npm run build      # main.js を作る
npm test           # 偽の GitHub で、2台の同期・競合・削除を試験
```

本物の GitHub で試すとき（試験用の非公開リポジトリを使うこと。中身が書き換わります）：
```
node esbuild.config.mjs live
GH_TOKEN=（鍵） GH_OWNER=（持ち主） GH_REPO=（リポジトリ名） node test-dist/live.mjs
```

| ファイル | 役割 |
|---|---|
| src/plan.ts | ファイルごとに「どちらに合わせるか」を決める判定 |
| src/sync.ts | 同期の流れ（比べる → 受け取る → まとめて送る） |
| src/github.ts | GitHub API とのやり取り |
| src/main.ts | Obsidian の設定画面・自動同期のタイミング |
| test/ | 偽の GitHub とメモリ上の保管庫を使った試験 |

## Disclosures（開示事項）
- **Network use**: This plugin sends and receives your vault files to/from `api.github.com` (the GitHub REST API), only for the repository you configure. No other servers are contacted.
- **Account required**: A GitHub account and a fine-grained personal access token with *Contents: Read and write* access to one repository.
- **Data storage**: The token is stored only in this plugin's `data.json` on each device and is never uploaded to the repository.
- **No telemetry, no ads, no payments.**

- **ネット通信**：設定したリポジトリについてだけ、`api.github.com`（GitHub の API）とノートを送受信します。それ以外のサーバーには接続しません
- **必要なアカウント**：GitHub のアカウントと、1つのリポジトリに対する Contents: Read and write 権限の鍵
- **データの保存**：鍵は各端末のプラグイン設定（`data.json`）にだけ保存され、リポジトリには上がりません
- **利用状況の送信・広告・課金はありません**

## ライセンス
MIT

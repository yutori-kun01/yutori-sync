// 本物の GitHub を相手にした試験。GH_TOKEN / GH_OWNER / GH_REPO を環境変数で渡す。
// 使い方: node esbuild.config.mjs live && node test-dist/live.mjs
import assert from "node:assert/strict";
import { Fetcher, GitHub } from "../src/github";
import { SyncOptions, SyncState, runSync } from "../src/sync";
import { globToRegExp } from "../src/util";
import { MemoryFs } from "./fakes";

const token = process.env.GH_TOKEN!;
const owner = process.env.GH_OWNER!;
const repo = process.env.GH_REPO!;

let calls = 0;
const fetcher: Fetcher = async (req) => {
  calls++;
  const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
};
const gh = () => new GitHub(fetcher, owner, repo, "main", token);
const ex = [".vault-hub", ".obsidian/workspace.json", ".obsidian/plugins/*/data.json", "*.mp4"].map(globToRegExp);

function device(name: string) {
  const fs = new MemoryFs();
  const state: SyncState = { files: {} };
  const opts: SyncOptions = { device: name, isExcluded: (p) => ex.some((r) => r.test(p)), maxBytes: 20 << 20, massDeleteLimit: 30 };
  return { fs, state, opts, sync: () => runSync(gh(), fs, state, opts) };
}

async function step(label: string, fn: () => Promise<void>) {
  const before = calls;
  await fn();
  console.log(`✔ ${label}（API ${calls - before} 回）`);
}

const pc = device("PC");
const phone = device("スマホ");

await step("PC から空のリポジトリへ初回送信", async () => {
  pc.fs.put("00_ホーム/ホーム.md", "# ホーム\n");
  pc.fs.put("02_日記/2026/12/2026-12-18.md", "本物の GitHub で試験\n");
  pc.fs.put(".obsidian/app.json", "{}\n");
  pc.fs.put(".obsidian/plugins/vault-hub-sync/data.json", "{\"token\":\"ここは上がらない\"}");
  pc.fs.put("画像.png", "\x89PNG fake binary \x00\x01\x02");
  const r = await pc.sync();
  assert.equal(r.uploaded.length, 4);
});

await step("スマホが空の状態から全部受け取る", async () => {
  const r = await phone.sync();
  assert.equal(r.downloaded.length, 4);
  assert.equal(phone.fs.text("02_日記/2026/12/2026-12-18.md"), "本物の GitHub で試験\n");
  assert.ok(!phone.fs.files.has(".obsidian/plugins/vault-hub-sync/data.json"));
});

await step("変更なしなら問い合わせ1回だけ", async () => {
  const before = calls;
  const r = await pc.sync();
  assert.equal(calls - before, 1);
  assert.equal(r.uploaded.length + r.downloaded.length, 0);
});

await step("スマホで1件編集 → PC が1件だけ受け取る", async () => {
  phone.fs.put("00_ホーム/ホーム.md", "# ホーム\nスマホから追記\n");
  assert.deepEqual((await phone.sync()).uploaded, ["00_ホーム/ホーム.md"]);
  assert.deepEqual((await pc.sync()).downloaded, ["00_ホーム/ホーム.md"]);
  assert.equal(pc.fs.text("00_ホーム/ホーム.md"), "# ホーム\nスマホから追記\n");
});

await step("両方で同じノートを編集 → 競合として両方残る", async () => {
  pc.fs.put("02_日記/2026/12/2026-12-18.md", "PC版\n");
  phone.fs.put("02_日記/2026/12/2026-12-18.md", "スマホ版\n");
  await pc.sync();
  const r = await phone.sync();
  assert.equal(r.conflicts.length, 1);
  assert.equal(phone.fs.text("02_日記/2026/12/2026-12-18.md"), "PC版\n");
  await pc.sync();
  const copy = [...pc.fs.files.keys()].find((p) => p.includes("競合"));
  assert.ok(copy, "競合の版が PC にも届く");
  assert.equal(pc.fs.text(copy!), "スマホ版\n");
});

await step("スマホで削除 → PC からも消える", async () => {
  await phone.fs.remove("画像.png");
  await phone.sync();
  assert.deepEqual((await pc.sync()).deletedLocal, ["画像.png"]);
});

// GitHub 上の最終状態を確認
const head = await gh().getHead();
const tree = await gh().getTree(head!.treeSha);
console.log("GitHub 上のファイル:", [...tree.keys()].join(", "));
assert.ok(![...tree.keys()].some((p) => p.endsWith("data.json")), "鍵のファイルは GitHub に無い");
console.log("すべて成功");

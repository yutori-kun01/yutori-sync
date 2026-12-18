import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub, MemoryFs } from "./fakes";
import { MassDeleteError, SyncOptions, SyncState, runSync } from "../src/sync";
import { decide } from "../src/plan";
import { gitBlobSha, globToRegExp } from "../src/util";

const EXCLUDES = [
  ".vault-hub",
  ".obsidian/workspace.json",
  ".obsidian/plugins/*/data.json",
  "*.mp4",
].map(globToRegExp);
const isExcluded = (p: string) => EXCLUDES.some((r) => r.test(p));

function device(name: string) {
  const fs = new MemoryFs();
  const state: SyncState = { files: {} };
  const opts: SyncOptions = {
    device: name,
    isExcluded,
    maxBytes: 1024 * 1024,
    massDeleteLimit: 30,
    configDir: ".obsidian",
    now: () => new Date(2026, 11, 18, 9, 30),
  };
  return { fs, state, opts };
}

async function sync(gh: FakeGitHub, d: ReturnType<typeof device>) {
  return runSync(gh.client(), d.fs, d.state, d.opts);
}

test("git の指紋が本物の git と一致する", async () => {
  // `printf 'hello\n' | git hash-object --stdin` と同じ値
  assert.equal(await gitBlobSha(new TextEncoder().encode("hello\n").buffer as ArrayBuffer), "ce013625030ba8dba906f756967f9e9ca394464a");
});

test("除外パターン", () => {
  assert.ok(isExcluded(".obsidian/plugins/vault-hub-sync/data.json"));
  assert.ok(isExcluded("02_日記/動画/旅行.mp4"));
  assert.ok(isExcluded(".obsidian/workspace.json"));
  assert.ok(!isExcluded(".obsidian/plugins/vault-hub-sync/main.js"));
  assert.ok(!isExcluded("00_ホーム/ホーム.md"));
  assert.ok(globToRegExp("Private/").test("Private/a/b.md"));
  assert.ok(!globToRegExp("Private/").test("NotPrivate/a.md"));
});

test("判定表", () => {
  assert.equal(decide("a", "x", "x", "y")?.kind, "download");
  assert.equal(decide("a", "x", "y", "x")?.kind, "upload");
  assert.equal(decide("a", "x", undefined, "x")?.kind, "deleteRemote");
  assert.equal(decide("a", "x", "x", undefined)?.kind, "deleteLocal");
  assert.equal(decide("a", "x", "y", "z")?.kind, "conflict");
  assert.equal(decide("a", "x", undefined, "z")?.kind, "download"); // 消した vs 編集 → 編集を残す
  assert.equal(decide("a", "x", "y", undefined)?.kind, "upload");
  assert.equal(decide("a", undefined, "y", "z")?.kind, "conflict");
  assert.equal(decide("a", "x", undefined, undefined), null);
});

test("PC → 空のリポジトリ → スマホ、の基本の流れ", async () => {
  const gh = new FakeGitHub();
  const pc = device("PC");
  pc.fs.put("00_ホーム/ホーム.md", "# ホーム");
  pc.fs.put("02_日記/2026/12/2026-12-18.md", "今日の日記");
  pc.fs.put(".obsidian/app.json", "{}");
  pc.fs.put(".obsidian/workspace.json", "{画面}");
  pc.fs.put(".obsidian/plugins/vault-hub-sync/data.json", "{鍵}");
  pc.fs.put("動画.mp4", "big");

  const r1 = await sync(gh, pc);
  assert.equal(r1.uploaded.length, 3);
  const remote = gh.files();
  assert.ok(remote.has("00_ホーム/ホーム.md"));
  assert.ok(remote.has(".obsidian/app.json"));
  assert.ok(!remote.has(".obsidian/workspace.json"), "画面の状態は上げない");
  assert.ok(!remote.has(".obsidian/plugins/vault-hub-sync/data.json"), "鍵は上げない");
  assert.ok(!remote.has("動画.mp4"), "動画は上げない");

  const phone = device("スマホ");
  phone.fs.put(".obsidian/workspace-mobile.json", "{スマホ画面}");
  const r2 = await sync(gh, phone);
  assert.equal(r2.downloaded.length, 3);
  assert.equal(phone.fs.text("02_日記/2026/12/2026-12-18.md"), "今日の日記");
  assert.ok(!phone.fs.files.has(".vault-hub"));
});

test("変わったファイルだけをやり取りする", async () => {
  const gh = new FakeGitHub();
  const pc = device("PC");
  for (let i = 0; i < 20; i++) pc.fs.put(`n/${i}.md`, `note ${i}`);
  await sync(gh, pc);
  const phone = device("スマホ");
  await sync(gh, phone);

  // 何も変わっていなければ、ブランチの確認1回だけ
  gh.calls = [];
  await sync(gh, pc);
  assert.deepEqual(gh.calls, ["GET /branches/main"]);

  // スマホで1件編集 → 送るのは1件
  phone.fs.put("n/3.md", "スマホで編集");
  gh.calls = [];
  const up = await sync(gh, phone);
  assert.deepEqual(up.uploaded, ["n/3.md"]);
  assert.equal(gh.calls.filter((c) => c === "POST /git/blobs").length, 1);

  // PC が受け取るのも1件
  gh.calls = [];
  const down = await sync(gh, pc);
  assert.deepEqual(down.downloaded, ["n/3.md"]);
  assert.equal(gh.calls.filter((c) => c.startsWith("GET /git/blobs")).length, 1);
  assert.equal(pc.fs.text("n/3.md"), "スマホで編集");
});

test("同じノートを両方で編集 → 両方残る", async () => {
  const gh = new FakeGitHub();
  const pc = device("PC");
  pc.fs.put("メモ.md", "元");
  await sync(gh, pc);
  const phone = device("スマホ");
  await sync(gh, phone);

  pc.fs.put("メモ.md", "PCで編集");
  phone.fs.put("メモ.md", "スマホで編集");
  await sync(gh, pc);
  const r = await sync(gh, phone);

  assert.deepEqual(r.conflicts, ["メモ.md"]);
  assert.equal(phone.fs.text("メモ.md"), "PCで編集");
  const copy = "メモ（競合 スマホ 2026-12-18 0930）.md";
  assert.equal(phone.fs.text(copy), "スマホで編集");

  await sync(gh, pc);
  assert.equal(pc.fs.text(copy), "スマホで編集", "競合の版は PC にも届く");
  assert.equal(pc.fs.text("メモ.md"), "PCで編集");
});

test("削除が伝わる・消した vs 編集なら編集が残る", async () => {
  const gh = new FakeGitHub();
  const pc = device("PC");
  pc.fs.put("c.md", "c");
  pc.fs.put("d.md", "d");
  await sync(gh, pc);
  const phone = device("スマホ");
  await sync(gh, phone);

  await phone.fs.remove("c.md");
  await sync(gh, phone);
  assert.ok(!gh.files().has("c.md"));
  const r = await sync(gh, pc);
  assert.deepEqual(r.deletedLocal, ["c.md"]);
  assert.ok(!pc.fs.files.has("c.md"));

  await pc.fs.remove("d.md");
  phone.fs.put("d.md", "スマホで追記");
  await sync(gh, pc);
  await sync(gh, phone);
  assert.equal(gh.files().get("d.md"), "スマホで追記");
  await sync(gh, pc);
  assert.equal(pc.fs.text("d.md"), "スマホで追記");
});

test("送る直前に別の端末が進めていても、やり直して両方入る", async () => {
  const gh = new FakeGitHub();
  const pc = device("PC");
  pc.fs.put("a.md", "a");
  await sync(gh, pc);

  pc.fs.put("b.md", "PCの新規");
  gh.beforeRefUpdate = () => gh.pushDirect("x.md", "スマホの新規");
  const r = await sync(gh, pc);
  const remote = gh.files();
  assert.equal(remote.get("b.md"), "PCの新規");
  assert.equal(remote.get("x.md"), "スマホの新規");
  assert.equal(pc.fs.text("x.md"), "スマホの新規");
  assert.deepEqual(r.conflicts, []);
});

test("大量削除は止める（GitHub 側はそのまま）", async () => {
  const gh = new FakeGitHub();
  const pc = device("PC");
  for (let i = 0; i < 40; i++) pc.fs.put(`n/${i}.md`, `${i}`);
  await sync(gh, pc);
  for (let i = 0; i < 40; i++) await pc.fs.remove(`n/${i}.md`);
  await assert.rejects(sync(gh, pc), MassDeleteError);
  assert.equal(gh.files().size, 41); // 40件 + 初期化ファイル
});

test("大きすぎるファイルは同期しないし、消しもしない", async () => {
  const gh = new FakeGitHub();
  const pc = device("PC");
  pc.opts.maxBytes = 10;
  pc.fs.put("small.md", "ok");
  pc.fs.put("big.pdf", "x".repeat(100));
  const r = await sync(gh, pc);
  assert.deepEqual(r.skippedLarge, ["big.pdf"]);
  assert.ok(!gh.files().has("big.pdf"));
  assert.ok(pc.fs.files.has("big.pdf"));
});

test("鍵が違うと 401", async () => {
  const gh = new FakeGitHub();
  const { GitHub } = await import("../src/github");
  const bad = new GitHub(gh.fetcher, "me", "vault", "main", "wrong");
  await assert.rejects(bad.getHead(), (e: any) => e.status === 401);
});

test("スマホの初回同期：設定は GitHub 側を優先し、プラグイン一覧は足し合わせる", async () => {
  const gh = new FakeGitHub();
  const pc = device("PC");
  pc.fs.put(".obsidian/app.json", '{"pc":true}');
  pc.fs.put(".obsidian/community-plugins.json", '["vault-hub-sync"]');
  pc.fs.put("メモ.md", "PC");
  await sync(gh, pc);

  const phone = device("スマホ");
  phone.fs.put(".obsidian/app.json", "{}");
  phone.fs.put(".obsidian/community-plugins.json", '["obsidian42-brat","vault-hub-sync"]');
  const r = await sync(gh, phone);

  assert.deepEqual(r.conflicts, [], "設定では競合コピーを作らない");
  assert.equal(phone.fs.text(".obsidian/app.json"), '{"pc":true}');
  assert.deepEqual(JSON.parse(phone.fs.text(".obsidian/community-plugins.json")!), ["vault-hub-sync", "obsidian42-brat"]);
  assert.ok(![...phone.fs.files.keys()].some((p) => p.includes("競合")));
  assert.deepEqual(JSON.parse(gh.files().get(".obsidian/community-plugins.json")!), ["vault-hub-sync", "obsidian42-brat"]);

  // もう一度同期しても何も起きない
  const again = await sync(gh, phone);
  assert.equal(again.uploaded.length + again.downloaded.length, 0);
});

test("持ち主・リポジトリ名の欄に URL などが入っていても分けられる", async () => {
  const { normalizeRepo } = await import("../src/util");
  const want = { owner: "yutori-kun01", repo: "ob-liquid" };
  assert.deepEqual(normalizeRepo("https://github.com/yutori-kun01/ob-liquid", "ob-liquid"), want);
  assert.deepEqual(normalizeRepo("https://github.com/yutori-kun01/ob-liquid.git", ""), want);
  assert.deepEqual(normalizeRepo("", "yutori-kun01/ob-liquid"), want);
  assert.deepEqual(normalizeRepo("@yutori-kun01", "github.com/yutori-kun01/ob-liquid/"), want);
  assert.deepEqual(normalizeRepo(" yutori-kun01 ", " ob-liquid "), want);
  assert.deepEqual(normalizeRepo("git@github.com:yutori-kun01/ob-liquid.git", ""), want);
});

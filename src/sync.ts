import { GitHub, GitHubError, RemoteHead, TreeChange } from "./github";
import { Action, conflictPath, planAll } from "./plan";
import { fromBase64, gitBlobSha, pool, toBase64 } from "./util";

export interface LocalEntry {
  path: string;
  mtime: number;
  size: number;
}

/** この端末のファイル操作。Obsidian 側と試験用で差し替える */
export interface LocalFs {
  list(): Promise<LocalEntry[]>;
  read(path: string): Promise<ArrayBuffer>;
  write(path: string, data: ArrayBuffer): Promise<void>;
  remove(path: string): Promise<void>;
  stat(path: string): Promise<{ mtime: number; size: number } | null>;
}

/** 前回同期したときの記録。端末の中だけに保存する（GitHub には上げない） */
export interface SyncState {
  commit?: string;
  files: Record<string, { sha: string; mtime: number; size: number }>;
}

export interface SyncOptions {
  device: string;
  isExcluded: (path: string) => boolean;
  maxBytes: number;
  /** 一度に消す数が多すぎるときに止める（誤操作よけ）。0 で無効 */
  massDeleteLimit?: number;
  /** 設定フォルダ（.obsidian）。ここで競合したら GitHub 側を優先し、コピーは作らない */
  configDir?: string;
  now?: () => Date;
}

export interface SyncResult {
  downloaded: string[];
  uploaded: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  conflicts: string[];
  skippedLarge: string[];
  commit?: string;
}

export class MassDeleteError extends Error {}

const CONCURRENCY = 4;

export async function runSync(gh: GitHub, fs: LocalFs, state: SyncState, opts: SyncOptions): Promise<SyncResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await syncOnce(gh, fs, state, opts);
    } catch (e) {
      // 同じタイミングで別の端末が GitHub を進めた → 取り込み直してやり直す
      const raced = e instanceof GitHubError && (e.status === 409 || e.status === 422);
      if (raced && attempt < 2) continue;
      throw e;
    }
  }
}

async function syncOnce(gh: GitHub, fs: LocalFs, state: SyncState, opts: SyncOptions): Promise<SyncResult> {
  const result: SyncResult = {
    downloaded: [],
    uploaded: [],
    deletedLocal: [],
    deletedRemote: [],
    conflicts: [],
    skippedLarge: [],
  };
  const now = opts.now ?? (() => new Date());
  const ignore = new Set<string>();

  // 1. GitHub の最新（コミット1件分の情報だけ）
  let head: RemoteHead | null = await gh.getHead();

  // 2. この端末のファイル。前回から日時とサイズが同じなら、中身は読まずに前回の指紋を使う
  const localEntries = new Map<string, LocalEntry>();
  const local = new Map<string, string>();
  const toHash: LocalEntry[] = [];
  for (const e of await fs.list()) {
    if (opts.isExcluded(e.path)) continue;
    if (e.size > opts.maxBytes) {
      ignore.add(e.path);
      result.skippedLarge.push(e.path);
      continue;
    }
    localEntries.set(e.path, e);
    const prev = state.files[e.path];
    if (prev && prev.mtime === e.mtime && prev.size === e.size) local.set(e.path, prev.sha);
    else toHash.push(e);
  }
  await pool(toHash, CONCURRENCY, async (e) => {
    local.set(e.path, await gitBlobSha(await fs.read(e.path)));
  });

  // 3. GitHub 側のファイル一覧。前回から進んでいなければ、取りに行かない
  const base = new Map<string, string>();
  for (const [p, v] of Object.entries(state.files)) base.set(p, v.sha);
  let remote = new Map<string, string>();
  if (head && head.commitSha === state.commit) {
    remote = new Map(base);
  } else if (head) {
    for (const [p, f] of await gh.getTree(head.treeSha)) {
      if (opts.isExcluded(p)) continue;
      if (f.size > opts.maxBytes) {
        ignore.add(p);
        if (!result.skippedLarge.includes(p)) result.skippedLarge.push(p);
        continue;
      }
      remote.set(p, f.sha);
    }
  }

  // 対象外のものは、どの側でも判定しない（設定を変えたときに消えないように）
  for (const m of [base, local, remote]) {
    for (const p of [...m.keys()]) if (ignore.has(p) || opts.isExcluded(p)) m.delete(p);
  }

  // 4. 判定
  const actions = planAll(base, local, remote);
  for (const p of base.keys()) {
    if (!local.has(p) && !remote.has(p)) delete state.files[p]; // 両方で消えた
  }

  const limit = opts.massDeleteLimit ?? 0;
  if (limit > 0) {
    const delL = actions.filter((a) => a.kind === "deleteLocal").length;
    const delR = actions.filter((a) => a.kind === "deleteRemote").length;
    if (delL > limit || delR > limit) {
      throw new MassDeleteError(
        `一度に ${Math.max(delL, delR)} 件のファイルを消そうとしたので止めました。意図した操作なら、設定の「大量削除の上限」を上げてからやり直してください。`,
      );
    }
  }

  const uploads: { path: string; data: ArrayBuffer }[] = [];
  const remoteDeletes: string[] = [];
  const cfg = opts.configDir;
  const isConfig = (p: string) => !!cfg && p.startsWith(cfg + "/");
  const recordLocal = async (path: string, sha: string) => {
    const st = await fs.stat(path);
    if (st) state.files[path] = { sha, mtime: st.mtime, size: st.size };
  };

  // 5. この端末側を GitHub に合わせる（ダウンロード・削除・競合）
  const localPhase = actions.filter((a) => a.kind === "download" || a.kind === "deleteLocal" || a.kind === "conflict");
  await pool(localPhase, CONCURRENCY, async (a: Action) => {
    if (a.kind === "download") {
      await fs.write(a.path, fromBase64(await gh.getBlob(a.sha)));
      await recordLocal(a.path, a.sha);
      result.downloaded.push(a.path);
    } else if (a.kind === "deleteLocal") {
      await fs.remove(a.path);
      delete state.files[a.path];
      result.deletedLocal.push(a.path);
    } else if (a.kind === "conflict" && isConfig(a.path)) {
      const theirs = fromBase64(await gh.getBlob(a.remoteSha));
      const merged = a.path.endsWith("/community-plugins.json") ? mergePluginLists(await fs.read(a.path), theirs) : null;
      if (merged) {
        // オンにするプラグインの一覧は、両方を足し合わせる
        await fs.write(a.path, merged);
        uploads.push({ path: a.path, data: merged });
      } else {
        await fs.write(a.path, theirs);
        await recordLocal(a.path, a.remoteSha);
      }
      result.downloaded.push(a.path);
    } else if (a.kind === "conflict") {
      // この端末の版は別名で残し、元の名前には GitHub の版を入れる。どちらも消さない
      const mine = await fs.read(a.path);
      const copy = conflictPath(a.path, opts.device, now());
      await fs.write(copy, mine);
      uploads.push({ path: copy, data: mine });
      await fs.write(a.path, fromBase64(await gh.getBlob(a.remoteSha)));
      await recordLocal(a.path, a.remoteSha);
      result.conflicts.push(a.path);
    }
  });

  for (const a of actions) {
    if (a.kind === "same") {
      const e = localEntries.get(a.path)!;
      state.files[a.path] = { sha: a.sha, mtime: e.mtime, size: e.size };
    } else if (a.kind === "upload") {
      uploads.push({ path: a.path, data: await fs.read(a.path) });
    } else if (a.kind === "deleteRemote") {
      remoteDeletes.push(a.path);
    }
  }
  // ここまでで、記録 = GitHub の最新（アップロード予定のもの以外）になった
  if (head) state.commit = head.commitSha;

  // 6. GitHub 側をこの端末に合わせる（変わったものだけを1コミットで）
  if (uploads.length || remoteDeletes.length) {
    if (!head) head = await gh.initialize();
    const changes: TreeChange[] = [];
    const shas = await pool(uploads, CONCURRENCY, async (u) => gh.createBlob(toBase64(u.data)));
    uploads.forEach((u, i) => changes.push({ path: u.path, sha: shas[i] }));
    for (const p of remoteDeletes) changes.push({ path: p, sha: null });

    const n = changes.length;
    const newHead = await gh.commit(head, changes, `vault: ${opts.device} から ${n} 件`);

    for (let i = 0; i < uploads.length; i++) {
      await recordLocal(uploads[i].path, shas[i]);
      result.uploaded.push(uploads[i].path);
    }
    for (const p of remoteDeletes) {
      delete state.files[p];
      result.deletedRemote.push(p);
    }
    state.commit = newHead.commitSha;
  }
  result.commit = state.commit;
  return result;
}

/** 2つの community-plugins.json を足し合わせる。GitHub 側と同じになるなら null */
export function mergePluginLists(mine: ArrayBuffer, theirs: ArrayBuffer): ArrayBuffer | null {
  try {
    const a: unknown = JSON.parse(new TextDecoder().decode(theirs));
    const b: unknown = JSON.parse(new TextDecoder().decode(mine));
    if (!Array.isArray(a) || !Array.isArray(b)) return null;
    const out: unknown[] = [...(a as unknown[])];
    for (const id of b as unknown[]) if (!out.includes(id)) out.push(id);
    if (out.length === a.length) return null;
    const bytes = new TextEncoder().encode(JSON.stringify(out, null, 2) + "\n");
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  } catch {
    return null;
  }
}

// 1ファイルごとに「どちらに合わせるか」を決める、純粋な判定ロジック。
// B = 前回同期したときの中身（指紋）、L = この端末の今、R = GitHub の今。
// 指紋は git の blob SHA。undefined は「そのファイルが無い」。

export type Action =
  | { kind: "same"; path: string; sha: string }
  | { kind: "download"; path: string; sha: string }
  | { kind: "upload"; path: string; sha: string }
  | { kind: "deleteLocal"; path: string }
  | { kind: "deleteRemote"; path: string }
  | { kind: "conflict"; path: string; localSha: string; remoteSha: string };

export function decide(
  path: string,
  B: string | undefined,
  L: string | undefined,
  R: string | undefined,
): Action | null {
  // 両方同じ（または両方とも無い）
  if (L === R) return L === undefined ? null : { kind: "same", path, sha: L };

  // 前回の記録が無い（初回、または新しく両側にできたファイル）
  if (B === undefined) {
    if (L === undefined) return { kind: "download", path, sha: R! };
    if (R === undefined) return { kind: "upload", path, sha: L };
    return { kind: "conflict", path, localSha: L, remoteSha: R };
  }

  // この端末は変わっていない → GitHub 側に合わせる
  if (L === B) {
    return R === undefined ? { kind: "deleteLocal", path } : { kind: "download", path, sha: R };
  }

  // GitHub 側は変わっていない → この端末に合わせる
  if (R === B) {
    return L === undefined ? { kind: "deleteRemote", path } : { kind: "upload", path, sha: L };
  }

  // 両方で変わった
  if (L === undefined) return { kind: "download", path, sha: R! }; // こちらで消した・向こうで編集 → 編集を残す
  if (R === undefined) return { kind: "upload", path, sha: L }; // 向こうで消した・こちらで編集 → 編集を残す
  return { kind: "conflict", path, localSha: L, remoteSha: R };
}

export function planAll(
  base: Map<string, string>,
  local: Map<string, string>,
  remote: Map<string, string>,
): Action[] {
  const paths = new Set<string>([...base.keys(), ...local.keys(), ...remote.keys()]);
  const out: Action[] = [];
  for (const p of [...paths].sort()) {
    const a = decide(p, base.get(p), local.get(p), remote.get(p));
    if (a) out.push(a);
  }
  return out;
}

/** 競合したとき、この端末の版を残すためのファイル名 */
export function conflictPath(path: string, device: string, now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}${pad(now.getMinutes())}`;
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const file = path.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  const name = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : "";
  const safeDevice = device.replace(/[\\/:*?"<>|]/g, "").trim() || "端末";
  return `${dir}${name}（競合 ${safeDevice} ${stamp}）${ext}`;
}

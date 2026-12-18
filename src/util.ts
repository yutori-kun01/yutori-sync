// スマホでも動くように、Node の Buffer は使わない。

export async function gitBlobSha(data: ArrayBuffer): Promise<string> {
  const header = new TextEncoder().encode(`blob ${data.byteLength}\0`);
  const all = new Uint8Array(header.byteLength + data.byteLength);
  all.set(header, 0);
  all.set(new Uint8Array(data), header.byteLength);
  const digest = await crypto.subtle.digest("SHA-1", all);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function toBase64(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function fromBase64(b64: string): ArrayBuffer {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/** 同時に動かす数を絞って順に処理する */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 簡単なパターン: `*` は1階層内の任意、`**` は複数階層、末尾 `/` はフォルダ以下すべて */
export function globToRegExp(pattern: string): RegExp {
  let p = pattern.trim().replace(/^\/+/, "");
  const folder = p.endsWith("/");
  if (folder) p = p.slice(0, -1);
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        re += ".*";
        i++;
        if (p[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // パターンに / が無いときは、どの階層の名前にも一致させる（.gitignore と同じ）
  const anchor = p.includes("/") ? "^" : "^(?:.*/)?";
  return new RegExp(anchor + re + (folder ? "(?:/.*)?$" : "(?:/.*)?$"));
}

/**
 * 「持ち主」「リポジトリ名」の欄に URL や「持ち主/名前」が入っていても、正しく分ける。
 * 例：https://github.com/a/b.git ・ github.com/a/b ・ a/b ・ @a
 */
export function normalizeRepo(owner: string, repo: string): { owner: string; repo: string } {
  const split = (v: string): string[] =>
    v
      .trim()
      .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "")
      .replace(/^git@github\.com:/i, "")
      .replace(/[?#].*$/, "")
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);
  const clean = (s: string) => s.replace(/^@/, "").replace(/\.git$/i, "");
  let o = split(owner);
  let r = split(repo);
  if (o.length >= 2) {
    // 持ち主の欄に「持ち主/名前」や URL が入っている
    if (!r.length) r = [o[1]];
    o = [o[0]];
  }
  if (r.length >= 2) {
    // リポジトリ名の欄に「持ち主/名前」や URL が入っている
    if (!o.length) o = [r[0]];
    r = [r[1]];
  }
  return { owner: clean(o[0] ?? ""), repo: clean(r[0] ?? "") };
}

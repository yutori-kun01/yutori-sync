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
  const results: R[] = new Array(items.length);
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

// 試験用：本物の GitHub API と同じ形で答える偽物と、メモリ上の保管庫
import { Fetcher, GitHub, HttpRequest } from "../src/github";
import { LocalEntry, LocalFs } from "../src/sync";
import { fromBase64, gitBlobSha } from "../src/util";

export class FakeGitHub {
  blobs = new Map<string, string>(); // sha -> base64
  trees = new Map<string, Map<string, string>>(); // treeSha -> path -> blobSha
  commits = new Map<string, { tree: string; parent: string | null; message: string }>();
  ref: string | null = null;
  calls: string[] = [];
  beforeRefUpdate: (() => Promise<void>) | null = null;
  private n = 0;

  private treeSha(entries: Map<string, string>) {
    const key = [...entries.entries()].sort().map((e) => e.join("=")).join("|");
    let h = 0;
    for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const sha = `tree${h.toString(16)}${(this.n++).toString(16)}`;
    this.trees.set(sha, new Map(entries));
    return sha;
  }

  private newCommit(tree: string, parent: string | null, message: string) {
    const sha = `commit${(this.n++).toString(16)}`;
    this.commits.set(sha, { tree, parent, message });
    return sha;
  }

  /** いま GitHub にあるファイル（path -> 中身の文字列） */
  files(): Map<string, string> {
    const out = new Map<string, string>();
    if (!this.ref) return out;
    const tree = this.trees.get(this.commits.get(this.ref)!.tree)!;
    for (const [p, sha] of tree) out.set(p, new TextDecoder().decode(fromBase64(this.blobs.get(sha)!)));
    return out;
  }

  /** 別の端末が直接コミットしたことにする */
  async pushDirect(path: string, text: string) {
    const b64 = Buffer.from(text).toString("base64");
    const sha = await gitBlobSha(fromBase64(b64));
    this.blobs.set(sha, b64);
    const cur = this.ref ? this.trees.get(this.commits.get(this.ref)!.tree)! : new Map<string, string>();
    const next = new Map(cur);
    next.set(path, sha);
    this.ref = this.newCommit(this.treeSha(next), this.ref, "direct");
  }

  fetcher: Fetcher = async (req: HttpRequest) => {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
    const body = req.body ? JSON.parse(req.body) : undefined;
    this.calls.push(`${req.method} ${path.split("/").slice(0, 3).join("/")}`);
    const ok = (json: any) => ({ status: 200, json });
    const err = (status: number, message: string) => ({ status, json: { message } });

    if (req.headers.Authorization !== "Bearer test-token") return err(401, "Bad credentials");

    if (req.method === "GET" && path === "") return ok({ private: true, permissions: { push: true } });

    if (req.method === "GET" && path.startsWith("/branches/")) {
      if (!this.ref) return err(this.commits.size ? 404 : 409, "empty");
      const c = this.commits.get(this.ref)!;
      return ok({ commit: { sha: this.ref, commit: { tree: { sha: c.tree } } } });
    }

    if (req.method === "PUT" && path.startsWith("/contents/")) {
      await this.pushDirect(decodeURIComponent(path.slice("/contents/".length)), "init\n");
      return { status: 201, json: {} };
    }

    if (!this.ref && path.startsWith("/git/")) return err(409, "Git Repository is empty.");

    if (req.method === "GET" && path.startsWith("/git/trees/")) {
      const sha = path.slice("/git/trees/".length);
      const t = this.trees.get(sha);
      if (!t) return err(404, "no tree");
      return ok({
        truncated: false,
        tree: [...t].map(([p, s]) => ({ path: p, type: "blob", sha: s, size: fromBase64(this.blobs.get(s)!).byteLength })),
      });
    }
    if (req.method === "GET" && path.startsWith("/git/blobs/")) {
      const b = this.blobs.get(path.slice("/git/blobs/".length));
      return b ? ok({ content: b, encoding: "base64" }) : err(404, "no blob");
    }
    if (req.method === "POST" && path === "/git/blobs") {
      const sha = await gitBlobSha(fromBase64(body.content));
      this.blobs.set(sha, body.content);
      return { status: 201, json: { sha } };
    }
    if (req.method === "POST" && path === "/git/trees") {
      const base = this.trees.get(body.base_tree);
      if (!base) return err(422, "bad base tree");
      const next = new Map(base);
      for (const e of body.tree) {
        if (e.sha === null) next.delete(e.path);
        else next.set(e.path, e.sha);
      }
      return { status: 201, json: { sha: this.treeSha(next) } };
    }
    if (req.method === "POST" && path === "/git/commits") {
      return { status: 201, json: { sha: this.newCommit(body.tree, body.parents[0], body.message) } };
    }
    if (req.method === "PATCH" && path.startsWith("/git/refs/heads/")) {
      if (this.beforeRefUpdate) {
        const hook = this.beforeRefUpdate;
        this.beforeRefUpdate = null;
        await hook();
      }
      const c = this.commits.get(body.sha)!;
      if (c.parent !== this.ref) return err(422, "Update is not a fast forward");
      this.ref = body.sha;
      return ok({});
    }
    return err(404, `not handled: ${req.method} ${path}`);
  };

  client() {
    return new GitHub(this.fetcher, "me", "vault", "main", "test-token", "https://api.github.test");
  }
}

export class MemoryFs implements LocalFs {
  files = new Map<string, { data: ArrayBuffer; mtime: number }>();
  private clock = 1000;

  put(path: string, text: string) {
    this.files.set(path, { data: new TextEncoder().encode(text).buffer as ArrayBuffer, mtime: this.clock++ });
  }
  text(path: string): string | undefined {
    const f = this.files.get(path);
    return f ? new TextDecoder().decode(f.data) : undefined;
  }
  async list(): Promise<LocalEntry[]> {
    return [...this.files].map(([path, f]) => ({ path, mtime: f.mtime, size: f.data.byteLength }));
  }
  async read(path: string) {
    const f = this.files.get(path);
    if (!f) throw new Error(`no file ${path}`);
    return f.data;
  }
  async write(path: string, data: ArrayBuffer) {
    this.files.set(path, { data, mtime: this.clock++ });
  }
  async remove(path: string) {
    this.files.delete(path);
  }
  async stat(path: string) {
    const f = this.files.get(path);
    return f ? { mtime: f.mtime, size: f.data.byteLength } : null;
  }
}

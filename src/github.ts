// GitHub の REST API（Git Data API）だけを使う。git 本体は使わないので、スマホでも動く。

export interface HttpRequest {
  url: string;
  method: "GET" | "POST" | "PATCH" | "PUT";
  headers: Record<string, string>;
  body?: string;
}
export interface HttpResponse {
  status: number;
  json: any;
}
export type Fetcher = (req: HttpRequest) => Promise<HttpResponse>;

export class GitHubError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface RemoteHead {
  commitSha: string;
  treeSha: string;
}
export interface RemoteFile {
  sha: string;
  size: number;
}
export interface TreeChange {
  path: string;
  sha: string | null; // null = 削除
}

export class GitHub {
  constructor(
    private fetcher: Fetcher,
    private owner: string,
    private repo: string,
    private branch: string,
    private token: string,
    private apiBase = "https://api.github.com",
  ) {}

  private async call(method: HttpRequest["method"], path: string, body?: unknown): Promise<any> {
    const res = await this.fetcher({
      url: `${this.apiBase}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${path}`,
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status >= 200 && res.status < 300) return res.json;
    const msg = (res.json && res.json.message) || `HTTP ${res.status}`;
    throw new GitHubError(res.status, msg);
  }

  /** リポジトリに入れるか確かめる（接続テスト用） */
  async checkAccess(): Promise<{ private: boolean; canPush: boolean }> {
    const r = await this.call("GET", "");
    return { private: !!r.private, canPush: !!(r.permissions && r.permissions.push) };
  }

  /** ブランチの最新。リポジトリが空なら null */
  async getHead(): Promise<RemoteHead | null> {
    try {
      const r = await this.call("GET", `/branches/${encodeURIComponent(this.branch)}`);
      return { commitSha: r.commit.sha, treeSha: r.commit.commit.tree.sha };
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || e.status === 409)) {
        // ブランチが無い or 空のリポジトリ。リポジトリ自体が無いなら、ここで 404 を投げる
        await this.call("GET", "");
        return null;
      }
      throw e;
    }
  }

  /** 空のリポジトリに最初の1件を作る（Git Data API は空のリポジトリでは使えないため） */
  async initialize(): Promise<RemoteHead> {
    await this.call("PUT", `/contents/.vault-hub`, {
      message: "yutori-sync: 初期化",
      content: btoa("vault-hub sync\n"),
      branch: this.branch,
    });
    const head = await this.getHead();
    if (!head) throw new GitHubError(500, "初期化に失敗しました");
    return head;
  }

  /** ファイルの一覧（中身は取らない。指紋とサイズだけ） */
  async getTree(treeSha: string): Promise<Map<string, RemoteFile>> {
    const r = await this.call("GET", `/git/trees/${treeSha}?recursive=1`);
    if (r.truncated) throw new GitHubError(413, "ファイル数が多すぎて一覧を取りきれません（10万件以上）");
    const out = new Map<string, RemoteFile>();
    for (const e of r.tree) {
      if (e.type === "blob") out.set(e.path, { sha: e.sha, size: e.size ?? 0 });
    }
    return out;
  }

  async getBlob(sha: string): Promise<string> {
    const r = await this.call("GET", `/git/blobs/${sha}`);
    return r.content as string; // base64
  }

  async createBlob(base64: string): Promise<string> {
    const r = await this.call("POST", `/git/blobs`, { content: base64, encoding: "base64" });
    return r.sha;
  }

  /** 変わったファイルだけを1つのコミットにまとめて、ブランチを進める */
  async commit(head: RemoteHead, changes: TreeChange[], message: string): Promise<RemoteHead> {
    const tree = await this.call("POST", `/git/trees`, {
      base_tree: head.treeSha,
      tree: changes.map((c) => ({ path: c.path, mode: "100644", type: "blob", sha: c.sha })),
    });
    const commit = await this.call("POST", `/git/commits`, {
      message,
      tree: tree.sha,
      parents: [head.commitSha],
    });
    // force: false なので、その間に別の端末が進めていたら失敗する（→ 呼び出し側でやり直す）
    await this.call("PATCH", `/git/refs/heads/${encodeURIComponent(this.branch)}`, {
      sha: commit.sha,
      force: false,
    });
    return { commitSha: commit.sha, treeSha: tree.sha };
  }
}

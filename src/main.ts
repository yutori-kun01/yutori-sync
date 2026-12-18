import {
  App,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  normalizePath,
  requestUrl,
  requireApiVersion,
} from "obsidian";
import { Fetcher, GitHub, GitHubError } from "./github";
import { LocalEntry, LocalFs, MassDeleteError, SyncResult, SyncState, runSync } from "./sync";
import { globToRegExp, normalizeRepo } from "./util";

interface Settings {
  owner: string;
  repo: string;
  branch: string;
  token: string;
  device: string;
  idleSeconds: number;
  intervalMinutes: number;
  syncOnStartup: boolean;
  syncOnResume: boolean;
  syncConfig: boolean;
  maxFileMB: number;
  massDeleteLimit: number;
  extraExcludes: string;
  openHomeOnStartup: boolean;
  homePath: string;
}

const DEFAULTS: Settings = {
  owner: "",
  repo: "",
  branch: "main",
  token: "",
  device: Platform.isMobile ? "スマホ" : "PC",
  idleSeconds: 60,
  intervalMinutes: 0,
  syncOnStartup: true,
  syncOnResume: true,
  syncConfig: true,
  maxFileMB: 20,
  massDeleteLimit: 30,
  extraExcludes: "",
  openHomeOnStartup: true,
  homePath: "00_ホーム/ホーム.md",
};

/** どんな設定でも同期しないもの */
const ALWAYS_EXCLUDE = [
  ".git/",
  ".trash/",
  ".vault-hub",
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  "*.mp4",
  "*.mov",
  "*.m4v",
  "*.avi",
  "*.mp3",
  "*.wav",
  "*.m4a",
  ".env",
  ".env.*",
];

interface Stored {
  settings: Settings;
  state: SyncState;
}

export default class YutoriSync extends Plugin {
  settings: Settings = { ...DEFAULTS };
  state: SyncState = { files: {} };
  private syncing = false;
  private again = false;
  private idleTimer: number | null = null;
  private intervalId: number | null = null;
  private statusEl: HTMLElement | null = null;
  private excludeRes: RegExp[] = [];

  async onload() {
    const stored = ((await this.loadData()) ?? {}) as Partial<Stored>;
    this.settings = { ...DEFAULTS, ...(stored.settings ?? {}) };
    Object.assign(this.settings, normalizeRepo(this.settings.owner, this.settings.repo));
    this.state = stored.state ?? { files: {} };
    this.rebuildExcludes();

    this.statusEl = this.addStatusBarItem();
    this.setStatus("待機中");
    this.addRibbonIcon("refresh-cw", "GitHub と同期", () => this.sync(true));
    this.addCommand({ id: "sync-now", name: "今すぐ同期", callback: () => this.sync(true) });
    this.addCommand({ id: "open-home", name: "ホームを開く", callback: () => this.openHome() });
    this.addSettingTab(new SettingsTab(this.app, this));

    // 編集が止まって少し経ったら同期（打っている最中には同期しない）
    const touched = () => this.scheduleIdleSync();
    this.registerEvent(this.app.vault.on("modify", touched));
    this.registerEvent(this.app.vault.on("create", touched));
    this.registerEvent(this.app.vault.on("delete", touched));
    this.registerEvent(this.app.vault.on("rename", touched));

    // スマホ：アプリに戻ったとき取り込み、離れるときに送る
    this.registerDomEvent(activeDocument, "visibilitychange", () => {
      if (!this.settings.syncOnResume) return;
      if (activeDocument.visibilityState === "visible" || Platform.isMobile) void this.sync(false);
    });

    this.resetInterval();

    this.app.workspace.onLayoutReady(async () => {
      if (this.settings.openHomeOnStartup) await this.openHome();
      if (this.settings.syncOnStartup) void this.sync(false);
    });
  }

  onunload() {
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
  }

  async save() {
    await this.saveData({ settings: this.settings, state: this.state } satisfies Stored);
  }

  rebuildExcludes() {
    const cfg = this.app.vault.configDir;
    const patterns = [
      ...ALWAYS_EXCLUDE,
      `${cfg}/workspace.json`,
      `${cfg}/workspace-mobile.json`,
      `${cfg}/cache`,
      `${cfg}/plugins/*/data.json`, // ここに GitHub の鍵が入る
      ...(this.settings.syncConfig ? [] : [`${cfg}/`]),
      ...this.settings.extraExcludes.split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("#")),
    ];
    this.excludeRes = patterns.map(globToRegExp);
  }

  isExcluded(path: string): boolean {
    return this.excludeRes.some((re) => re.test(path));
  }

  resetInterval() {
    if (this.intervalId !== null) window.clearInterval(this.intervalId);
    this.intervalId = null;
    const m = this.settings.intervalMinutes;
    if (m > 0) {
      this.intervalId = window.setInterval(() => void this.sync(false), m * 60 * 1000);
      this.registerInterval(this.intervalId);
    }
  }

  private scheduleIdleSync() {
    if (this.syncing || this.settings.idleSeconds <= 0) return;
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      this.idleTimer = null;
      void this.sync(false);
    }, this.settings.idleSeconds * 1000);
  }

  private setStatus(text: string) {
    this.statusEl?.setText(`同期: ${text}`);
  }

  private ready(): boolean {
    const s = this.settings;
    return !!(s.owner && s.repo && s.branch && s.token);
  }

  github(): GitHub {
    const s = this.settings;
    const fetcher: Fetcher = async (req) => {
      const r = await requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, throw: false });
      let json: unknown;
      try {
        json = r.json as unknown;
      } catch {
        json = null;
      }
      return { status: r.status, json };
    };
    return new GitHub(fetcher, s.owner.trim(), s.repo.trim(), s.branch.trim(), s.token.trim());
  }

  async sync(manual: boolean) {
    if (!this.ready()) {
      if (manual) new Notice("先に設定で GitHub のリポジトリと鍵を入れてください");
      return;
    }
    if (this.syncing) {
      this.again = true; // 終わったらもう一度
      return;
    }
    this.syncing = true;
    this.setStatus("同期中…");
    try {
      const result = await runSync(this.github(), new ObsidianFs(this.app, (p) => this.isExcluded(p)), this.state, {
        device: this.settings.device,
        isExcluded: (p) => this.isExcluded(p),
        maxBytes: this.settings.maxFileMB * 1024 * 1024,
        massDeleteLimit: this.settings.massDeleteLimit,
        configDir: this.app.vault.configDir,
      });
      this.report(result, manual);
      const t = new Date();
      this.setStatus(`${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")} 完了`);
    } catch (e) {
      this.setStatus("エラー");
      const msg = explain(e);
      // 自動同期でのネット切れは静かにやり過ごす
      if (manual || !(msg.startsWith("ネット"))) new Notice(`同期できませんでした：${msg}`, 10000);
      console.error("[yutori-sync]", e);
    } finally {
      await this.save();
      this.syncing = false;
      if (this.again) {
        this.again = false;
        void this.sync(false);
      }
    }
  }

  private report(r: SyncResult, manual: boolean) {
    if (r.conflicts.length) {
      new Notice(
        `同じノートが別の端末でも書き換えられていました（${r.conflicts.length} 件）。\nこの端末の版は「（競合 …）」という名前で残しています。`,
        15000,
      );
    }
    if (r.skippedLarge.length && manual) {
      new Notice(`大きすぎるため同期しなかったファイル：${r.skippedLarge.length} 件`);
    }
    if (manual) {
      const parts = [
        r.downloaded.length && `受信 ${r.downloaded.length}`,
        r.uploaded.length && `送信 ${r.uploaded.length}`,
        r.deletedLocal.length + r.deletedRemote.length && `削除 ${r.deletedLocal.length + r.deletedRemote.length}`,
      ].filter(Boolean);
      new Notice(parts.length ? `同期しました（${parts.join("・")}）` : "同期済みです（変更なし）");
    }
  }

  async openHome() {
    const path = normalizePath(this.settings.homePath);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) await this.app.workspace.getLeaf(false).openFile(file);
  }

  async testConnection() {
    if (!this.ready()) {
      new Notice("リポジトリ名と鍵を入れてください");
      return;
    }
    const where = `${this.settings.owner}/${this.settings.repo}`;
    try {
      const r = await this.github().checkAccess();
      if (!r.private) new Notice("⚠ このリポジトリは公開（Public）です。ノートが誰でも見られます。非公開にしてください。", 15000);
      else if (!r.canPush) new Notice("つながりましたが、書き込み権限がありません。鍵の権限「Contents: Read and write」を確認してください。", 15000);
      else new Notice(`つながりました：${where}（非公開・書き込みOK）`);
    } catch (e) {
      new Notice(`${where} につながりませんでした：${explain(e)}`, 10000);
    }
  }
}

function explain(e: unknown): string {
  if (e instanceof MassDeleteError) return e.message;
  if (e instanceof GitHubError) {
    if (e.status === 401) return "鍵（トークン）が無効か、期限切れです";
    if (e.status === 403) return `GitHub に断られました（権限か回数制限）：${e.message}`;
    if (e.status === 404) return "リポジトリが見つかりません。名前と、鍵がそのリポジトリを使えるかを確認してください";
    return `GitHub エラー ${e.status}：${e.message}`;
  }
  const m = e instanceof Error ? e.message : String(e);
  if (/net::|ENOTFOUND|ECONNREFUSED|Failed to fetch|network/i.test(m)) return "ネットにつながっていません";
  return m;
}

/** Obsidian の保管庫を LocalFs として扱う */
class ObsidianFs implements LocalFs {
  constructor(private app: App, private isExcluded: (p: string) => boolean) {}

  private get adapter() {
    return this.app.vault.adapter;
  }
  /** 名前が「.」で始まるもの（.obsidian や .gitkeep）は、Obsidian の通常の一覧に出ないので直接扱う */
  private isConfig(path: string) {
    return path.split("/").some((seg) => seg.startsWith("."));
  }

  async list(): Promise<LocalEntry[]> {
    const out: LocalEntry[] = this.app.vault
      .getFiles()
      .map((f) => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size }));
    // 空のフォルダを残すための目印（.gitkeep）も同期する
    for (const f of this.app.vault.getAllLoadedFiles()) {
      if (!(f instanceof TFolder) || f.isRoot()) continue;
      const keep = `${f.path}/.gitkeep`;
      if (this.isExcluded(keep)) continue;
      const st = await this.adapter.stat(keep);
      if (st && st.type === "file") out.push({ path: keep, mtime: st.mtime, size: st.size });
    }
    // 設定フォルダ（.obsidian）は通常の一覧に出ないので、直接たどる
    const cfg = this.app.vault.configDir;
    if (!this.isExcluded(cfg + "/") && (await this.adapter.exists(cfg))) {
      const walk = async (dir: string) => {
        const l = await this.adapter.list(dir);
        for (const f of l.files) {
          if (this.isExcluded(f)) continue;
          const st = await this.adapter.stat(f);
          if (st) out.push({ path: f, mtime: st.mtime, size: st.size });
        }
        for (const d of l.folders) if (!this.isExcluded(d + "/")) await walk(d);
      };
      await walk(cfg);
    }
    return out;
  }

  read(path: string): Promise<ArrayBuffer> {
    return this.adapter.readBinary(path);
  }

  private async ensureFolder(path: string) {
    const slash = path.lastIndexOf("/");
    if (slash <= 0) return;
    const dir = path.slice(0, slash);
    if (await this.adapter.exists(dir)) return;
    if (this.isConfig(dir)) await this.adapter.mkdir(dir);
    else await this.app.vault.createFolder(dir).catch(async () => this.adapter.mkdir(dir));
  }

  async write(path: string, data: ArrayBuffer): Promise<void> {
    await this.ensureFolder(path);
    if (!this.isConfig(path)) {
      const f = this.app.vault.getAbstractFileByPath(path);
      if (f instanceof TFile) return this.app.vault.modifyBinary(f, data);
      if (!f) {
        await this.app.vault.createBinary(path, data);
        return;
      }
    }
    await this.adapter.writeBinary(path, data);
  }

  async remove(path: string): Promise<void> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) {
      await this.app.fileManager.trashFile(f); // ユーザーのゴミ箱設定に従う（すぐには消えない）
    } else if (await this.adapter.exists(path)) {
      await this.adapter.trashLocal(path);
    }
    await this.removeEmptyParents(path);
  }

  private async removeEmptyParents(path: string) {
    let dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    while (dir && !this.isConfig(dir)) {
      const f = this.app.vault.getAbstractFileByPath(dir);
      if (!(f instanceof TFolder) || f.children.length > 0) return;
      // Obsidian の一覧に出ない .gitkeep などが残っていたら、フォルダは消さない
      const inside = await this.adapter.list(dir);
      if (inside.files.length > 0 || inside.folders.length > 0) return;
      await this.app.fileManager.trashFile(f).catch(() => undefined);
      dir = dir.slice(0, Math.max(0, dir.lastIndexOf("/")));
    }
  }

  async stat(path: string) {
    const st = await this.adapter.stat(path);
    return st ? { mtime: st.mtime, size: st.size } : null;
  }
}

class SettingsTab extends PluginSettingTab {
  constructor(app: App, private plugin: YutoriSync) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const p = this.plugin;
    const s = p.settings;
    const saveSettings = async () => {
      p.rebuildExcludes();
      p.resetInterval();
      await p.save();
    };
    containerEl.empty();

    new Setting(containerEl).setName("GitHub リポジトリ").setHeading();
    new Setting(containerEl)
      .setName("持ち主（ユーザー名）")
      .setDesc("github.com/〇〇/リポジトリ名 の 〇〇")
      .addText((t) => t.setValue(s.owner).onChange(async (v) => { Object.assign(s, normalizeRepo(v, s.repo)); await saveSettings(); }));
    new Setting(containerEl)
      .setName("リポジトリ名")
      .setDesc("必ず非公開（Private）のリポジトリを使ってください")
      .addText((t) => t.setValue(s.repo).onChange(async (v) => { Object.assign(s, normalizeRepo(s.owner, v)); await saveSettings(); }));
    new Setting(containerEl)
      .setName("ブランチ")
      .addText((t) => t.setValue(s.branch).onChange(async (v) => { s.branch = v.trim() || "main"; await saveSettings(); }));
    new Setting(containerEl)
      .setName("鍵（トークン）")
      .setDesc("GitHub の Fine-grained token。このリポジトリだけ・Contents を Read and write。この端末の中だけに保存され、GitHub には上がりません")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.token).onChange(async (v) => { s.token = v.trim(); await saveSettings(); });
      });
    new Setting(containerEl)
      .setName("接続テスト")
      .addButton((b) => b.setButtonText("試す").onClick(() => p.testConnection()))
      .addButton((b) => b.setButtonText("今すぐ同期").setCta().onClick(() => p.sync(true)));

    new Setting(containerEl).setName("同期のタイミング").setHeading();
    new Setting(containerEl)
      .setName("この端末の名前")
      .setDesc("コミットと、競合したときのファイル名に入ります")
      .addText((t) => t.setValue(s.device).onChange(async (v) => { s.device = v.trim() || DEFAULTS.device; await saveSettings(); }));
    new Setting(containerEl)
      .setName("編集が止まってから同期するまで（秒）")
      .setDesc("0 で、編集では同期しない")
      .addText((t) => t.setValue(String(s.idleSeconds)).onChange(async (v) => { s.idleSeconds = Math.max(0, Number(v) || 0); await saveSettings(); }));
    new Setting(containerEl)
      .setName("定期的に同期（分）")
      .setDesc("0 で、定期同期しない（おすすめ）")
      .addText((t) => t.setValue(String(s.intervalMinutes)).onChange(async (v) => { s.intervalMinutes = Math.max(0, Number(v) || 0); await saveSettings(); }));
    new Setting(containerEl)
      .setName("起動したときに同期")
      .addToggle((t) => t.setValue(s.syncOnStartup).onChange(async (v) => { s.syncOnStartup = v; await saveSettings(); }));
    new Setting(containerEl)
      .setName("アプリに戻ったとき・離れるときに同期")
      .setDesc("スマホ向け")
      .addToggle((t) => t.setValue(s.syncOnResume).onChange(async (v) => { s.syncOnResume = v; await saveSettings(); }));

    new Setting(containerEl).setName("同期するもの").setHeading();
    new Setting(containerEl)
      .setName("設定フォルダも同期する")
      .setDesc("テンプレート設定・CSS・プラグインを端末間でそろえる（画面の状態と鍵は同期しません）")
      .addToggle((t) => t.setValue(s.syncConfig).onChange(async (v) => { s.syncConfig = v; await saveSettings(); }));
    new Setting(containerEl)
      .setName("これより大きいファイルは同期しない（MB）")
      .addText((t) => t.setValue(String(s.maxFileMB)).onChange(async (v) => { s.maxFileMB = Math.max(1, Number(v) || 20); await saveSettings(); }));
    new Setting(containerEl)
      .setName("同期しないもの（1行に1つ）")
      .setDesc("例：Private/　*.pdf　（動画・音声・.env は最初から同期しません）")
      .addTextArea((t) => {
        t.inputEl.rows = 4;
        t.setValue(s.extraExcludes).onChange(async (v) => { s.extraExcludes = v; await saveSettings(); });
      });
    new Setting(containerEl)
      .setName("大量削除の上限")
      .setDesc("一度にこれより多く消そうとしたら止めます（誤操作よけ）。0 で無効")
      .addText((t) => t.setValue(String(s.massDeleteLimit)).onChange(async (v) => { s.massDeleteLimit = Math.max(0, Number(v) || 0); await saveSettings(); }));

    new Setting(containerEl).setName("ホーム").setHeading();
    new Setting(containerEl)
      .setName("起動したらホームを開く")
      .addToggle((t) => t.setValue(s.openHomeOnStartup).onChange(async (v) => { s.openHomeOnStartup = v; await saveSettings(); }));
    new Setting(containerEl)
      .setName("ホームのノート")
      .addText((t) => t.setValue(s.homePath).onChange(async (v) => { s.homePath = v.trim(); await saveSettings(); }));

    new Setting(containerEl).setName("困ったとき").setHeading();
    new Setting(containerEl)
      .setName("同期の記録をリセット")
      .setDesc("リポジトリを変えたときなどに使います。ファイルは消えません。次の同期で全ファイルを比べ直し、違うものは「競合」として両方残します")
      .addButton((b) =>
        (requireApiVersion("1.13.0") ? b.setDestructive() : b.setWarning()).setButtonText("リセット").onClick(async () => {
          p.state = { files: {} };
          await p.save();
          new Notice("同期の記録をリセットしました");
        }),
      );
  }
}

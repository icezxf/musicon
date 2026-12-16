import type { AListProviderConfig, Env } from "./types";
import { trimRightSlash } from "./util";

/** 一次请求内只读一次 app_settings，行为对齐 Go 版 settings.Manager 的缓存语义 */
let settingsCache: { s: Settings; at: number } | null = null;

export class Settings {
  private m: Record<string, string>;

  constructor(m: Record<string, string>) {
    this.m = m;
  }

  static async load(env: Env): Promise<Settings> {
    // stream 等高频路径每次都要读 app_settings（D1 每查一次上百 ms），短缓存 10 秒
    if (settingsCache && Date.now() - settingsCache.at < 10_000) return settingsCache.s;
    const rows = await env.DB.prepare("SELECT key, value FROM app_settings").all<{ key: string; value: string }>();
    const m: Record<string, string> = {};
    for (const r of rows.results || []) m[r.key] = r.value;
    const s = new Settings(m);
    settingsCache = { s, at: Date.now() };
    return s;
  }

  static invalidate(): void {
    settingsCache = null;
  }

  get(key: string): string {
    return this.m[key] ?? "";
  }

  getAll(): Record<string, string> {
    return { ...this.m };
  }

  async set(env: Env, key: string, value: string): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO app_settings(key,value) VALUES(?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=CURRENT_TIMESTAMP`,
    )
      .bind(key, value)
      .run();
    this.m[key] = value;
    settingsCache = null; // 本 isolate 立即失效；其他 isolate 最多 10 秒陈旧
  }

  // ---------- AList 配置（端口自 settings.GetAList / GetAListByID） ----------

  alistConfig(): AListCfg {
    const cfg: AListCfg = {
      url: this.get("alist_url"),
      user: this.get("alist_user"),
      pass: this.get("alist_password"),
      token: this.get("alist_token"),
      provider: "",
    };
    const raw = this.get("storage_providers");
    if (raw) {
      const list = parseProviders(raw);
      const defaultID = this.get("storage_default_provider_id");
      for (const p of list) {
        if (p.type !== "alist") continue;
        if (defaultID && p.id !== defaultID) continue;
        if (p.config.base_url) cfg.url = p.config.base_url;
        if (p.config.refresh_username) cfg.user = p.config.refresh_username;
        if (p.config.refresh_password) cfg.pass = p.config.refresh_password;
        if (p.config.token) cfg.token = p.config.token;
        cfg.provider = p.id;
        break;
      }
    }
    return cfg;
  }

  alistConfigByID(id: string): AListCfg {
    if (!id || id === "default") return this.alistConfig();
    const raw = this.get("storage_providers");
    if (!raw) return this.alistConfig();
    const list = parseProviders(raw);
    for (const p of list) {
      if (p.id !== id || p.type !== "alist") continue;
      return {
        url: p.config.base_url || "",
        user: p.config.refresh_username || "",
        pass: p.config.refresh_password || "",
        token: p.config.token || "",
        provider: p.id,
      };
    }
    return this.alistConfig();
  }

  async setAListToken(env: Env, id: string, token: string): Promise<void> {
    const raw = this.get("storage_providers");
    if (!raw) {
      await this.set(env, "alist_token", token);
      return;
    }
    let list: AListProviderConfig[];
    try {
      list = JSON.parse(raw);
    } catch {
      await this.set(env, "alist_token", token);
      return;
    }
    let changed = false;
    for (const p of list) {
      if (p.id === id) {
        p.config = { ...(p.config || {}), token };
        changed = true;
        break;
      }
    }
    if (!changed) {
      await this.set(env, "alist_token", token);
      return;
    }
    await this.set(env, "storage_providers", JSON.stringify(list));
  }

  // ---------- 存储提供者（alist / 139 / …） ----------

  providerList(): AListProviderConfig[] {
    return parseProviders(this.get("storage_providers"));
  }

  provider(id: string): AListProviderConfig | null {
    const list = this.providerList();
    if (!id) return list[0] ?? null;
    return list.find((p) => p.id === id) ?? null;
  }

  providerConfig(id: string): Record<string, string> {
    return (this.provider(id)?.config as Record<string, string>) || {};
  }

  /** 未知/老数据的 provider 一律按 alist 处理，保持兼容 */
  providerType(id: string): string {
    return this.provider(id)?.type || "alist";
  }

  async setProviderConfig(env: Env, id: string, patch: Record<string, string>): Promise<void> {
    const list = this.providerList();
    let hit = false;
    for (const p of list) {
      if (p.id === id) {
        p.config = { ...(p.config || {}), ...patch } as AListProviderConfig["config"];
        hit = true;
        break;
      }
    }
    if (!hit) return;
    await this.set(env, "storage_providers", JSON.stringify(list));
  }

  // ---------- 其它 ----------

  lastScanPath(): string {
    return this.get("last_scan_path") || this.get("scan_path");
  }

  lxURL(): string {
    return trimRightSlash(this.get("lx_server_url") || "http://127.0.0.1:9527");
  }

  ncmURL(): string {
    return trimRightSlash(this.get("ncm_server_url") || "http://127.0.0.1:3000");
  }
}

export interface AListCfg {
  url: string;
  user: string;
  pass: string;
  token: string;
  provider: string;
}

function parseProviders(raw: string): AListProviderConfig[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as AListProviderConfig[]) : [];
  } catch {
    return [];
  }
}

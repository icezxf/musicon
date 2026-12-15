import type { Env } from "./types";
import type { AListCfg, Settings } from "./settings";
import { fetchT, trimRightSlash } from "./util";

export interface FileEntry {
  name: string;
  size: number;
  is_dir: boolean;
  modified: string;
}

class AListError extends Error {}

function isAuthError(msg: string): boolean {
  const s = msg.toLowerCase();
  return (
    s.includes("401") ||
    s.includes("token is expired") ||
    s.includes("token is invalidated") ||
    s.includes("unauthorized")
  );
}

/** 端口自 internal/alist：list / getRawURL + 过期重登 */
export class AListClient {
  private cfg: AListCfg;
  constructor(
    private env: Env,
    private S: Settings,
    private providerId: string,
  ) {
    this.cfg = S.alistConfigByID(providerId || "default");
  }

  private base(): string {
    return trimRightSlash(this.cfg.url || "");
  }

  private async login(user: string, pass: string): Promise<string> {
    const resp = await fetchT(`${this.base()}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: user, password: pass }),
    });
    const out = (await resp.json()) as { code?: number; message?: string; data?: { token?: string } };
    if (out.code !== 200 || !out.data?.token) {
      throw new AListError(`AList 登录失败: ${out.code} ${out.message ?? ""}`);
    }
    return out.data.token;
  }

  private async saveToken(token: string): Promise<void> {
    if (!this.providerId || this.providerId === "default") {
      await this.S.set(this.env, "alist_token", token);
    } else {
      await this.S.setAListToken(this.env, this.providerId, token);
    }
    this.cfg = { ...this.cfg, token };
  }

  private async ensureToken(): Promise<string> {
    if (this.cfg.token) return this.cfg.token;
    if (!this.cfg.user || !this.cfg.pass) {
      throw new AListError("AList 未配置");
    }
    const tok = await this.login(this.cfg.user, this.cfg.pass);
    await this.saveToken(tok);
    return tok;
  }

  private async doList(path: string, token: string): Promise<FileEntry[]> {
    const resp = await fetchT(`${this.base()}/api/fs/list`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: token } : {}) },
      body: JSON.stringify({ path, page: 1, per_page: 1000, refresh: false }),
    });
    const out = (await resp.json()) as {
      code?: number;
      message?: string;
      data?: { content?: FileEntry[] | null };
    };
    if (out.code !== 200) throw new AListError(`alist ${out.code}: ${out.message ?? ""}`);
    return out.data?.content ?? [];
  }

  async list(path: string): Promise<FileEntry[]> {
    const tok = await this.ensureToken();
    try {
      return await this.doList(path, tok);
    } catch (e) {
      if (!isAuthError(String((e as Error).message))) throw e;
      await this.saveToken("");
      const tok2 = await this.ensureToken();
      return await this.doList(path, tok2);
    }
  }

  private async doGetRawURL(path: string, token: string): Promise<string> {
    const resp = await fetchT(`${this.base()}/api/fs/get`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: token } : {}) },
      body: JSON.stringify({ path }),
    });
    const out = (await resp.json()) as {
      code?: number;
      message?: string;
      data?: { raw_url?: string };
    };
    if (out.code !== 200) throw new AListError(`alist ${out.code}: ${out.message ?? ""}`);
    return out.data?.raw_url ?? "";
  }

  async getRawURL(path: string): Promise<string> {
    const tok = await this.ensureToken();
    try {
      return await this.doGetRawURL(path, tok);
    } catch (e) {
      if (!isAuthError(String((e as Error).message))) throw e;
      await this.saveToken("");
      const tok2 = await this.ensureToken();
      return await this.doGetRawURL(path, tok2);
    }
  }
}

export function alistClient(env: Env, S: Settings, providerId: string): AListClient {
  return new AListClient(env, S, providerId || "alist-1");
}

/**
 * 中国移动云盘（139）驱动 —— 移植自 icezxf/rust-em-cf 的 src/drives/drive139.ts
 * （那份又是从 LitePan/Ponphil 的 drivers/139Cloud 来的）。
 *
 * 与参考实现的差别：
 *   1. 凭据存在 musicon 的 storage_providers JSON 里（config.authorization），
 *      不再读 drive_accounts 表；刷新后写回同一个 provider 配置。
 *   2. 去掉了扫码登录（那是 web 层的事）；这里只认已有的 authorization 令牌。
 *   3. 增加了 host 的 isolate 内缓存：路由发现 (qryRoutePolicy) 每请求一次太贵。
 *
 * 139 的鉴权串形如 base64("pc:账号:token|...|过期毫秒|...")，请求头里还要带
 * 一个自造的 mcloud-sign（对排序后的 JSON 体做 md5 链式签名）。
 */
import { md5 } from "./md5";
import type { Settings } from "./settings";
import type { Env } from "./types";
import { fetchT } from "./util";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const ROUTE_URL = "https://user-njs.yun.139.com/user/route/qryRoutePolicy";
const REFRESH_URL = "https://aas.caiyun.feixin.10086.cn/tellin/authTokenRefresh.do";
const WEB_ORIGIN = "https://yun.139.com";
const OP_DELAY_MS = 120;

export interface Auth139 {
  prefix: string;
  account: string;
  token: string;
  expires: number;
}

export interface Entry139 {
  name: string;
  isDir: boolean;
  id: string;
  size: number;
  modified: string;
}

/** base64("pc:账号:token|...|过期毫秒|...") */
export function parse139Auth(raw: string): Auth139 | null {
  try {
    const norm = raw.trim().replace(/^Basic\s+/i, "");
    const decoded = atob(norm);
    const parts = decoded.split(":");
    if (parts.length < 3 || !parts[1].trim() || !parts[2].trim()) return null;
    const tokenParts = parts[2].split("|");
    const expires = Number(tokenParts[3] || 0);
    return { prefix: parts[0].trim(), account: parts[1].trim(), token: parts[2], expires };
  } catch {
    return null;
  }
}

/** 深度按 key 排序：等价 Go json.Marshal 对 map 的排序，签名和发送必须用同一份 */
function goSorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(goSorted);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = goSorted((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

function goQueryEscape(s: string): string {
  return encodeURIComponent(s)
    .replace(/!/g, "%21")
    .replace(/\*/g, "%2A")
    .replace(/'/g, "%27")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
}

function calcSign(body: string, ts: string, rand: string): string {
  const sorted = goQueryEscape(body).split("").sort().join("");
  const md5a = md5(btoa(sorted));
  const md5b = md5(`${ts}:${rand}`);
  return md5(md5a + md5b).toUpperCase();
}

function randomStr(n: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const a = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(a, (b) => chars[b % chars.length]).join("");
}

/** 服务端按北京时间校验签名 */
function beijingTs(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 直链偏好：cmecloud/eos 支持 Range（能拖动进度），mcloud 节点会忽略 Range */
function pick139Url(d: { cdnUrl?: string; url?: string } | undefined | null): string {
  const list = [String(d?.cdnUrl || ""), String(d?.url || "")].filter(Boolean);
  if (!list.length) return "";
  return list.find((u) => /cmecloud|eos\./i.test(u)) || list[0];
}

/** 路由发现的 host 缓存（每 isolate 一份，10 分钟） */
const hostCache = new Map<string, { host: string; at: number }>();

/** 每 isolate 的直链内存缓存（D1 查询也省掉） */
const urlMemo = new Map<string, { url: string; expires: number; fileId: string; fileAt: number }>();

type Ctx = { auth: string; account: string; host: string };

export class Drive139 {
  constructor(
    private env: Env,
    private S: Settings,
    private providerId: string,
  ) {}

  private authRaw(): string {
    return this.S.providerConfig(this.providerId).authorization || "";
  }

  private async signed(
    ctx: Ctx,
    url: string,
    body: unknown,
  ): Promise<{ code?: string; data?: Record<string, unknown>; message?: string } | null> {
    // 必须用同一个排序后的字符串既签名又发送，否则服务端重算签名对不上
    const raw = JSON.stringify(goSorted(body));
    const ts = beijingTs();
    const rand = randomStr(16);
    const sign = calcSign(raw, ts, rand);
    const headers: Record<string, string> = {
      accept: "application/json, text/plain, */*",
      authorization: `Basic ${ctx.auth}`,
      "content-type": "application/json;charset=UTF-8",
      "mcloud-sign": `${ts},${rand},${sign}`,
      "mcloud-channel": "1000101",
      "mcloud-client": "10701",
      "mcloud-route": "001",
      "mcloud-version": "7.14.0",
      "cms-device": "default",
      "inner-hcy-router-https": "1",
      caller: "web",
      origin: WEB_ORIGIN,
      referer: `${WEB_ORIGIN}/w/`,
      "user-agent": UA,
      "x-deviceinfo": "||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||",
      "x-huawei-channelsrc": "10000034",
      "x-inner-ntwk": "2",
      "x-m4c-caller": "PC",
      "x-m4c-src": "10002",
      "x-svctype": "1",
      "x-yun-api-version": "v1",
      "x-yun-app-channel": "10000034",
      "x-yun-channel-source": "10000034",
      "x-yun-client-info": "||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||dW5kZWZpbmVk||",
      "x-yun-module-type": "100",
      "x-yun-svc-type": "1",
    };
    try {
      const r = await fetchT(url, { method: "POST", headers, body: raw }, 25000);
      if (r.status === 401) return { code: "AUTH_EXPIRED" };
      const txt = await r.text();
      if (!r.ok) return null;
      try {
        return JSON.parse(txt) as { code?: string; data?: Record<string, unknown> };
      } catch {
        return null;
      }
    } catch {
      return null;
    }
  }

  private async personalHost(ctx: Ctx): Promise<string | null> {
    const cached = hostCache.get(ctx.account);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.host;
    // D1 全局缓存（不同 isolate 各自的内存缓存经常冷）
    try {
      const row = await this.env.DB.prepare("SELECT host, updated_at FROM drive139_host WHERE account=?")
        .bind(ctx.account).first<{ host: string; updated_at: number }>();
      if (row?.host && Date.now() - Number(row.updated_at || 0) < 12 * 3600 * 1000) {
        hostCache.set(ctx.account, { host: row.host, at: Date.now() });
        return row.host;
      }
    } catch { /* 表不存在忽略 */ }
    const j = await this.signed(ctx, ROUTE_URL, {
      userInfo: { userType: 1, accountType: 1, accountName: ctx.account },
      modAddrType: 1,
    });
    const list = (j?.data?.routePolicyList as Array<Record<string, unknown>>) || [];
    for (const item of list) {
      if (String(item.modName || "").toLowerCase() === "personal") {
        const host = String(item.httpsUrl || item.httpUrl || "").replace(/\/+$/, "");
        if (host) {
          hostCache.set(ctx.account, { host, at: Date.now() });
          try {
            await this.env.DB.prepare(
              "INSERT INTO drive139_host(account,host,updated_at) VALUES(?,?,?) ON CONFLICT(account) DO UPDATE SET host=excluded.host, updated_at=excluded.updated_at",
            ).bind(ctx.account, host, Date.now()).run();
          } catch { /* ignore */ }
          return host;
        }
      }
    }
    return null;
  }

  /** 令牌过期前 5 分钟刷新一次，刷新结果写回 provider 配置 */
  private async refresh(): Promise<string | null> {
    const info = parse139Auth(this.authRaw());
    if (!info) return null;
    const xml = `<root><token>${info.token}</token><account>${info.account}</account><clienttype>656</clienttype></root>`;
    try {
      const r = await fetchT(
        REFRESH_URL,
        { method: "POST", headers: { "content-type": "application/xml", "user-agent": UA }, body: xml },
        20000,
      );
      const text = await r.text();
      const m = text.match(/<token>\s*([^<]+?)\s*<\/token>/i) || text.match(/<AccessToken>\s*([^<]+?)\s*<\/AccessToken>/i);
      if (!m) return null;
      const next = btoa(`${info.prefix || "pc"}:${info.account}:${m[1].trim()}`);
      await this.S.setProviderConfig(this.env, this.providerId, { authorization: next });
      return next;
    } catch {
      return null;
    }
  }

  private async makeCtx(): Promise<Ctx | null> {
    let auth = this.authRaw().trim().replace(/^Basic\s+/i, "");
    if (!auth) return null;
    let info = parse139Auth(auth);
    if (!info) return null;
    if (info.expires && info.expires - Date.now() < 5 * 60 * 1000) {
      const fresh = await this.refresh();
      if (fresh) {
        auth = fresh;
        info = parse139Auth(auth) ?? info;
      }
    }
    return { auth, account: info.account, host: "" };
  }

  /** 逐段解析路径 → fileId（139 没有目录树接口，只能一级级列） */
  private async pathToFileId(ctx: Ctx, path: string): Promise<string | null> {
    const host = await this.personalHost(ctx);
    if (!host) return null;
    const segs = path.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    let parent = "/";
    for (const seg of segs) {
      let found: Record<string, unknown> | null = null;
      let cursor = "";
      for (let page = 0; page < 50; page++) {
        const j = await this.signed(ctx, `${host}/file/list`, {
          imageThumbnailStyleList: ["Small", "Large"],
          orderBy: "updated_at",
          orderDirection: "DESC",
          pageInfo: { pageCursor: cursor, pageSize: 100 },
          parentFileId: parent,
        });
        if (j?.code === "AUTH_EXPIRED") return null;
        const items = (j?.data?.items as Array<Record<string, unknown>>) || [];
        found = items.find((it) => String(it.name || "").trim() === seg) ?? null;
        if (found) break;
        cursor = String(j?.data?.nextPageCursor || "");
        if (!cursor) break;
        await sleep(OP_DELAY_MS);
      }
      if (!found) return null;
      parent = String(found.fileId || found.catalogId || "");
      if (!parent) return null;
      await sleep(OP_DELAY_MS);
    }
    return parent;
  }

  async list(path: string): Promise<Entry139[]> {
    const ctx = await this.makeCtx();
    if (!ctx) return [];
    const host = await this.personalHost(ctx);
    if (!host) return [];
    const parent = path && path !== "/" ? await this.pathToFileId(ctx, path) : "/";
    if (!parent) return [];
    const out: Entry139[] = [];
    let cursor = "";
    for (let page = 0; page < 50; page++) {
      const j = await this.signed(ctx, `${host}/file/list`, {
        imageThumbnailStyleList: ["Small", "Large"],
        orderBy: "updated_at",
        orderDirection: "DESC",
        pageInfo: { pageCursor: cursor, pageSize: 100 },
        parentFileId: parent,
      });
      if (j?.code === "AUTH_EXPIRED") break;
      const items = (j?.data?.items as Array<Record<string, unknown>>) || [];
      for (const it of items) {
        out.push({
          name: String(it.name || it.catalogName || ""),
          isDir: String(it.type || "").toLowerCase() === "folder",
          id: String(it.fileId || it.catalogId || ""),
          size: Number(it.size || 0),
          modified: String(it.updatedAt || it.updateTime || ""),
        });
      }
      cursor = String(j?.data?.nextPageCursor || "");
      if (!cursor) break;
      await sleep(OP_DELAY_MS);
    }
    return out;
  }

  /** 预填 fileId 缓存：对某个目录列一次（递归 2 层），把 path→fileId 写进 drive139_cache */
  async warmFolder(folder: string, depth = 2): Promise<number> {
    const ctx = await this.makeCtx();
    if (!ctx) throw new Error("139 未授权");
    const host = await this.personalHost(ctx);
    if (!host) throw new Error("139 路由发现失败");
    const folderId = folder === "" || folder === "/" ? "/" : await this.pathToFileId(ctx, folder);
    if (!folderId) throw new Error(`139 找不到路径: ${folder}`);
    const now = Date.now();
    let count = 0;
    const dirs: { path: string; id: string; d: number }[] = [{ path: folder.replace(/\/+$/, ""), id: folderId, d: depth }];
    while (dirs.length) {
      const cur = dirs.pop()!;
      let cursor = "";
      for (let page = 0; page < 50; page++) {
        const j = await this.signed(ctx, `${host}/file/list`, {
          imageThumbnailStyleList: ["Small", "Large"],
          orderBy: "updated_at",
          orderDirection: "DESC",
          pageInfo: { pageCursor: cursor, pageSize: 100 },
          parentFileId: cur.id,
        });
        if (j?.code === "AUTH_EXPIRED") break;
        const items = (j?.data?.items as Array<Record<string, unknown>>) || [];
        for (const it of items) {
          const name = String(it.name || it.catalogName || "");
          const id = String(it.fileId || it.catalogId || "");
          if (!name || !id) continue;
          const full = cur.path + "/" + name;
          if (String(it.type || "").toLowerCase() === "folder") {
            if (cur.d > 0) dirs.push({ path: full, id, d: cur.d - 1 });
            continue;
          }
          try {
            await this.env.DB.prepare(
              `INSERT INTO drive139_cache(provider,path,file_id,file_at) VALUES(?,?,?,?)
               ON CONFLICT(provider,path) DO UPDATE SET file_id=excluded.file_id, file_at=excluded.file_at`,
            ).bind(this.providerId, full, id, now).run();
            count++;
          } catch { /* ignore */ }
        }
        cursor = String(j?.data?.nextPageCursor || "");
        if (!cursor) break;
        await sleep(OP_DELAY_MS);
      }
    }
    return count;
  }

  async url(path: string): Promise<string> {
    const now = Date.now();
    const memoKey = this.providerId + "\u0000" + path;
    const memo = urlMemo.get(memoKey);
    if (memo && memo.expires > now + 30_000) return memo.url;
    // 缓存：139 直链带 X-Amz-Expires（实测 900s）；路径→fileId 基本不变
    let cached: { file_id?: string; file_at?: number; url?: string; url_expires?: number } | null = null;
    try {
      cached = await this.env.DB.prepare(
        "SELECT file_id, file_at, url, url_expires FROM drive139_cache WHERE provider=? AND path=?",
      )
        .bind(this.providerId, path)
        .first();
    } catch { /* 表还没建就忽略 */ }
    if (cached?.url && Number(cached.url_expires || 0) > now + 30_000) {
      urlMemo.set(memoKey, { url: cached.url, expires: Number(cached.url_expires), fileId: String(cached.file_id || ""), fileAt: Number(cached.file_at || 0) });
      return cached.url;
    }

    const tA = Date.now();
    const ctx = await this.makeCtx();
    if (!ctx) throw new Error("139 未授权（settings.storage_providers 里缺 authorization）");
    const tB = Date.now();
    const host = await this.personalHost(ctx);
    const tC = Date.now();
    if (!host) throw new Error("139 路由发现失败（qryRoutePolicy 没返回 personal host）");
    let fileId = "";
    let fileHit = false;
    if (cached?.file_id && now - Number(cached.file_at || 0) < 7 * 24 * 3600 * 1000) {
      fileId = cached.file_id;
      fileHit = true;
    }
    if (!fileId) {
      fileId = (await this.pathToFileId(ctx, path)) || "";
      if (!fileId) throw new Error(`139 找不到路径: ${path}`);
    }
    const tD = Date.now();
    const j = await this.signed(ctx, `${host}/file/getDownloadUrl`, { fileId });
    const tE = Date.now();
    const timing = `ctx=${tB - tA} host=${tC - tB} fileId=${tD - tC}(hit=${fileHit}) dlUrl=${tE - tD} cached=${cached?.url ? "url-row" : "none"}`;
    console.log(`[139] ms: ${timing} path=${path}`);
    try {
      await this.env.DB.prepare(
        "INSERT INTO client_log(protocol,method,path,query,status,note) VALUES('139','GET',?,?,0,?)",
      ).bind(path.slice(0, 300), "", timing.slice(0, 240)).run();
    } catch { /* ignore */ }
    if (j?.code === "AUTH_EXPIRED") {
      await this.refresh();
      throw new Error("139 令牌已过期，已尝试刷新，请重试");
    }
    const u = pick139Url(j?.data as { cdnUrl?: string; url?: string });
    if (!u) throw new Error("139 没有返回直链");
    let ttlMs = 8 * 60 * 1000;
    try {
      const exp = Number(new URL(u).searchParams.get("X-Amz-Expires") || "0");
      if (exp > 60) ttlMs = Math.max(60, Math.min(exp - 60, 3600)) * 1000;
    } catch { /* 用默认 */ }
    try {
      await this.env.DB.prepare(
        `INSERT INTO drive139_cache(provider,path,file_id,file_at,url,url_expires) VALUES(?,?,?,?,?,?)
         ON CONFLICT(provider,path) DO UPDATE SET file_id=excluded.file_id, file_at=excluded.file_at, url=excluded.url, url_expires=excluded.url_expires`,
      )
        .bind(this.providerId, path, fileId, now, u, now + ttlMs)
        .run();
    } catch { /* 缓存写失败不影响返回 */ }
    urlMemo.set(memoKey, { url: u, expires: now + ttlMs, fileId, fileAt: now });
    return u;
  }
}

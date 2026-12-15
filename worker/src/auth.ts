import type { Env } from "./types";
import { timingSafeEqual } from "./util";

export const WEB_COOKIE = "musicon_session";

function rfc3339(d: Date): string {
  return d.toISOString().replace(/\.\d+Z$/, "Z");
}

export function cookieValue(req: Request, name: string): string {
  const raw = req.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}

export async function createWebSession(env: Env, username: string): Promise<string> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const exp = rfc3339(new Date(Date.now() + 30 * 24 * 3600 * 1000));
  await env.DB.prepare("INSERT INTO web_sessions(token, username, expires_at) VALUES(?,?,?)")
    .bind(token, username, exp)
    .run();
  await env.DB.prepare("DELETE FROM web_sessions WHERE expires_at < ?").bind(rfc3339(new Date())).run();
  return token;
}

export async function checkWebSession(env: Env, req: Request): Promise<string | null> {
  const token = cookieValue(req, WEB_COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT s.username, s.expires_at, u.enabled
     FROM web_sessions s LEFT JOIN subsonic_users u ON u.username=s.username
     WHERE s.token=?`,
  )
    .bind(token)
    .first<{ username: string; expires_at: string; enabled: number | null }>();
  if (!row) return null;
  const exp = Date.parse(row.expires_at);
  if (Number.isNaN(exp) || exp < Date.now() || row.enabled !== 1) {
    await env.DB.prepare("DELETE FROM web_sessions WHERE token=?").bind(token).run();
    return null;
  }
  return row.username;
}

export async function deleteWebSession(env: Env, token: string): Promise<void> {
  if (!token) return;
  await env.DB.prepare("DELETE FROM web_sessions WHERE token=?").bind(token).run();
}

export function sessionCookie(token: string, secure: boolean): string {
  const maxAge = 30 * 24 * 3600;
  const parts = [
    `${WEB_COOKIE}=${token}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Strict",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookie(secure = false): string {
  return `${WEB_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}

/** 管理员校验，供 /admin/* 使用 */
export function checkIngestToken(env: Env, req: Request): boolean {
  const expect = env.INGEST_TOKEN || "";
  if (!expect) return false;
  const h = req.headers.get("authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  if (!m) return false;
  return timingSafeEqual(m[1].trim(), expect);
}

/**
 * 首次部署时创建管理员：等价于 Go 版 auth.EnsureDefaultUser + config.Load 的 WEB_USER/WEB_PASS。
 * Workers 没有"启动钩子"，所以按 isolate 懒执行一次。
 */
let bootstrapped: Promise<void> | null = null;
export function bootstrap(env: Env): Promise<void> {
  if (!bootstrapped) {
    bootstrapped = (async () => {
      const user = env.WEB_USER || "admin";
      const pass = env.WEB_PASS || "";
      const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM subsonic_users WHERE username=?")
        .bind(user)
        .first<{ n: number }>();
      if (!n || !n.n) {
        // 安全：绝不自动创建 admin/admin。首次建号必须有显式 WEB_PASS。
        if (!pass) {
          throw new Error("WEB_PASS 未配置：请用 wrangler secret put WEB_PASS 设置管理员密码");
        }
        await env.DB.prepare("INSERT INTO subsonic_users(username, password, role) VALUES(?,?,'admin')")
          .bind(user, pass)
          .run();
      }
      // 顺手补一条默认设置，方便前端设置页有初始值
      const has = await env.DB.prepare("SELECT COUNT(*) AS n FROM app_settings").first<{ n: number }>();
      if (!has || !has.n) {
        await env.DB.prepare("INSERT OR IGNORE INTO app_settings(key,value) VALUES('storage_providers','[]')").run();
      }
    })().catch((e) => {
      bootstrapped = null;
      throw e;
    });
  }
  return bootstrapped;
}

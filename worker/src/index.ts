import { alistClient } from "./alist";
import { handleAdmin } from "./admin";
import {
  bootstrap,
  checkWebSession,
  clearCookie,
  createWebSession,
  deleteWebSession,
  sessionCookie,
} from "./auth";
import * as DB from "./db";
import { ncmArtist, ncmLyric, ncmSearch, ncmSongUrl } from "./ncm-direct";
import { qrPoll, qrStart } from "./drive139-qr";
import { handleNavidrome } from "./navidrome";
import { handleSubsonic } from "./subsonic";
import { Settings } from "./settings";
import { storageFor } from "./storage";
import type { Env, SongRow } from "./types";
import { fail, fetchT, json, num, parseDur, shortId, strOf, truncate } from "./util";

type ExecCtx = { waitUntil(p: Promise<unknown>): void };

export default {
  async fetch(req: Request, env: Env, ctx?: ExecCtx): Promise<Response> {
    const url = new URL(req.url);
    const p = normPath(url.pathname);
    const t0 = Date.now();
    try {
      return await route(req, env, url, p, t0, ctx);
    } catch (e) {
      console.error("[worker] unhandled", p, e);
      const msg = String((e as Error)?.message ?? e);
      if (msg.includes("no such table")) {
        return fail(503, "数据库未初始化：请先 POST /admin/migrate（Bearer INGEST_TOKEN）");
      }
      return fail(500, "internal error");
    }
  },
};

/** 客户端协议诊断日志：只记录路径/参数名/鉴权有无/状态/简介长度，绝不记录密码和 token 值 */
function logClientAsync(env: Env, req: Request, url: URL, protocol: string, resp: Response, t0: number, ctx?: ExecCtx): void {
  // 诊断日志不该拖慢响应：有 ctx 就放到响应之后（waitUntil），否则同步等
  const p = logClientNow(env, req, url, protocol, resp, t0);
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p.catch(() => undefined));
}

async function logClientNow(env: Env, req: Request, url: URL, protocol: string, resp: Response, t0 = Date.now()): Promise<void> {
  try {
    const p = url.pathname;
    // 封面图不记；音频流记（带耗时/跳转主机，诊断播放慢）
    if (/\/(cover|rest\/getCoverArt)/i.test(p)) return;
    const secret = new Set(["p", "t", "s", "token", "password", "pass", "encSecKey", "params"]);
    const pairs: string[] = [];
    url.searchParams.forEach((v, k) => {
      pairs.push(k + "=" + (secret.has(k.toLowerCase()) ? "***" : v));
    });
    const query = pairs.join("&").slice(0, 400);
    const hasSub = !!(url.searchParams.get("u") || url.searchParams.get("t") || url.searchParams.get("p"));
    const hasNd = (req.headers.get("x-nd-authorization") || "").includes("Bearer ");
    // 简介相关响应检查：看返回的 biography/bio 是否为空
    let bioLen = -1;
    if (/getArtistInfo|\/artist\//.test(p)) {
      try {
        const txt = await resp.clone().text();
        const m = txt.match(/"biography"\s*:\s*"((?:[^"\\]|\\.)*)"/) || txt.match(/"bio"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        bioLen = m ? m[1].length : 0;
      } catch { /* ignore */ }
    }
    const ua = (req.headers.get("user-agent") || "").slice(0, 160);
    const hdr: string[] = [];
    for (const name of ["authorization", "x-nd-authorization", "x-nd-client-unique-id", "cookie", "x-api-key"]) {
      if (req.headers.get(name)) hdr.push(name);
    }
    let extra = "";
    if (/stream/i.test(p)) {
      let locHost = "";
      try { locHost = new URL(resp.headers.get("location") || "").host; } catch { /* ignore */ }
      const rg = req.headers.get("range") ? "y" : "n";
      extra = ` ms=${Date.now() - t0} loc=${locHost} range=${rg}`;
    }
    const note = `ua=${ua} hdr=${hdr.join(",")}${extra}`.slice(0, 200);
    const ins = await env.DB.prepare(
      "INSERT INTO client_log(protocol,method,path,query,has_subsonic_auth,has_nd_auth,status,bio_len,note) VALUES(?,?,?,?,?,?,?,?,?)",
    ).bind(protocol, req.method, p.slice(0, 300), query, hasSub ? 1 : 0, hasNd ? 1 : 0, resp.status, bioLen, note.slice(0, 200)).run();
    // 滚动保留最近 500 条
    if (ins.meta && typeof ins.meta.last_row_id === "number" && ins.meta.last_row_id % 25 === 0) {
      await env.DB.prepare("DELETE FROM client_log WHERE id <= (SELECT MAX(id) FROM client_log) - 500").run();
    }
  } catch { /* 日志失败不影响业务 */ }
}

/** 记录未匹配任何协议的请求（客户端连不上/权限不足时定位用） */
async function logProbe(env: Env, req: Request, url: URL, tag: string, status: number): Promise<void> {
  try {
    const secret = new Set(["p", "t", "s", "token", "password", "pass"]);
    const pairs: string[] = [];
    url.searchParams.forEach((v, k) => { pairs.push(k + "=" + (secret.has(k.toLowerCase()) ? "***" : v)); });
    const h: string[] = [];
    for (const name of ["authorization", "x-nd-authorization", "x-nd-client-unique-id", "cookie", "x-api-key"]) {
      if (req.headers.get(name)) h.push(name);
    }
    const ua = (req.headers.get("user-agent") || "").slice(0, 120);
    const note = `tag=${tag} hdr=${h.join(",")} ua=${ua}`.slice(0, 240);
    await env.DB.prepare(
      "INSERT INTO client_log(protocol,method,path,query,status,note) VALUES(?,?,?,?,?,?)",
    ).bind(tag, req.method, url.pathname.slice(0, 300), pairs.join("&").slice(0, 400), status, note).run();
  } catch { /* ignore */ }
}

/** 便宜的路径预判：只有这些前缀才可能是 Navidrome 原生接口 */
function isNavidromePath(p: string): boolean {
  if (p === "/auth/login") return true;
  return /^\/api\/(artist|album|song|playlist|star|unstar|cover|stream|keepalive|user|ping)(\/|$)/.test(p);
}

function normPath(pathname: string): string {
  const p = pathname.replace(/\/+$/, "");
  return p === "" ? "/" : p;
}

async function route(req: Request, env: Env, url: URL, p: string, t0 = Date.now(), ctx?: ExecCtx): Promise<Response> {
  if (p === "/health") {
    return new Response("ok", { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (p === "/favicon.ico") return new Response(null, { status: 204 });

  // 封面（公开，和 Go 版一致：不走 session）
  if (p.startsWith("/api/covers/thumb/")) return coverThumb(env, p);
  if (p.startsWith("/app/data/covers/")) return coverRaw(env, p);
  // 歌手头像（公开图片：<img src> 不会带登录 cookie，必须和封面一样免鉴权）
  if (p === "/api/artist/image" && req.method === "GET") {
    const name = url.searchParams.get("name") || "";
    if (!name) return fail(400, "name required");
    const pubS = await Settings.load(env);
    let pic = (await DB.loadArtist(env, name))?.pic || "";
    if (!pic) { try { pic = (await ncmArtist(name)).pic; } catch { /* ignore */ } }
    if (!pic) return new Response("not found", { status: 404 });
    return proxyImage(pic);
  }

  // 音频流（内部自己校验 session）
  const streamMatch = /^\/api\/songs\/(.+)\/stream$/.exec(p);
  if (streamMatch && req.method === "GET") return songStream(req, env, decodeURIComponent(streamMatch[1]));

  const admin = await handleAdmin(req, env, url, p);
  if (admin) return admin;

  // Subsonic 协议（/rest/*）自己解析 u/p/t/s 鉴权，不能走网页 cookie 门禁
  if (p === "/rest" || p.startsWith("/rest/")) {
    const S = await Settings.load(env);
    const resp = await handleSubsonic(req, env, S, p, ctx ? (pr) => ctx.waitUntil(pr) : undefined);
    logClientAsync(env, req, url, "subsonic", resp, t0, ctx);
    return resp;
  }

  // Navidrome 原生接口自带 token 鉴权，必须排在网页 cookie 门禁和静态兜底之前，
  // 否则第三方客户端会一律 401 / 拿到 index.html。
  if (isNavidromePath(p)) {
    const S = await Settings.load(env);
    const nd = await handleNavidrome(req, env, S, p);
    if (nd) {
      logClientAsync(env, req, url, "navidrome", nd, t0, ctx);
      return nd;
    }
  }

  // 静态资源兜底：交给 Workers Assets，找不到再回 index.html（前端是单文件 SPA）
  if (!p.startsWith("/api")) {
    const asset = await env.ASSETS.fetch(req);
    if (asset.status !== 404 || p.includes(".")) return asset;
    return env.ASSETS.fetch(new Request(new URL("/index.html", url).toString(), { method: "GET" }));
  }

  // 首次访问时补默认管理员
  try {
    await bootstrap(env);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (msg.includes("no such table")) {
      return fail(503, "数据库未初始化：请先 POST /admin/migrate（Bearer INGEST_TOKEN）");
    }
    throw e;
  }

  if (p === "/api/web-auth/login" && req.method === "POST") return login(req, env);
  if (p === "/api/web-auth/logout") return logout(req, env);
  if (p === "/api/web-auth/session") return sessionInfo(req, env);

  // 移动云盘（139）扫码登录：生成二维码深链（需登录才能用）
  if (p === "/api/drive139/qr-start" && req.method === "POST") {
    const user = await checkWebSession(env, req);
    if (!user) return fail(401, "Unauthorized");
    return json(qrStart());
  }
  // 轮询扫码结果；成功后 qrPoll 会把 authorization 直接写进本项目的 storage_providers
  if (p === "/api/drive139/qr-poll" && req.method === "POST") {
    const user = await checkWebSession(env, req);
    if (!user) return fail(401, "Unauthorized");
    const body = (await req.json().catch(() => ({}))) as { token?: string; name?: string };
    if (!body.token) return fail(400, "token required");
    const S = await Settings.load(env);
    try {
      return json(await qrPoll(env, S, body.token, body.name || ""));
    } catch (e) {
      return fail(502, String((e as Error)?.message ?? e));
    }
  }

  if (p === "/api" || p.startsWith("/api/")) {
    const user = await checkWebSession(env, req);
    if (!user) {
      await logProbe(env, req, url, "api401", 401);
      return fail(401, "Unauthorized");
    }
    const S = await Settings.load(env);
    return handle(req, env, url, p, user, S);
  }

  // 其他未知路径（如 /auth/xxx、客户端拼错的端点）也记下，否则客户端"连不上"时一片空白
  if (p.startsWith("/auth/") || p.startsWith("/rest/") || p.startsWith("/api/")) {
    await logProbe(env, req, url, "unknown", 0);
  }
  return env.ASSETS.fetch(req);
}

// ==================== 认证 ====================

async function login(req: Request, env: Env): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as { username?: string; password?: string };
  const username = String(body.username ?? "");
  const password = String(body.password ?? "");
  const rec = await DB.getUserPassword(env, username);
  if (!rec || !rec.enabled || rec.password !== password) {
    return fail(401, "用户名或密码错误");
  }
  const token = await createWebSession(env, username);
  const secure = new URL(req.url).protocol === "https:";
  return json(
    { ok: true, username, role: rec.role || "user" },
    200,
    { "set-cookie": sessionCookie(token, secure) },
  );
}

async function logout(req: Request, env: Env): Promise<Response> {
  const raw = req.headers.get("cookie") || "";
  const m = new RegExp(`${"musicon_session"}=([^;]+)`).exec(raw);
  if (m) await deleteWebSession(env, decodeURIComponent(m[1]));
  return json({ ok: true }, 200, { "set-cookie": clearCookie(new URL(req.url).protocol === "https:") });
}

async function sessionInfo(req: Request, env: Env): Promise<Response> {
  const user = await checkWebSession(env, req);
  if (!user) return fail(401, "Unauthorized");
  const role = (await DB.getUserRole(env, user)) || "user";
  return json({ username: user, role });
}

// ==================== 权限 ====================

function isAdminOnly(p: string, method: string): boolean {
  if (
    p === "/api/settings" ||
    p === "/api/settings/storage/test" ||
    p === "/api/scan" ||
    p === "/api/tasks" ||
    p === "/api/music/import"
  ) {
    return true;
  }
  if (p.startsWith("/api/subsonic/users")) return true;
  if (p.startsWith("/api/users")) return true;
  if (p.startsWith("/api/artist/refresh")) return true;
  if (p.startsWith("/api/sources") && method !== "GET") return true;
  if (p === "/api/songs" && method === "DELETE") return true;
  if (p.startsWith("/api/songs/") && method === "PUT") return true;
  return false;
}

// ==================== 主分发 ====================

async function handle(
  req: Request,
  env: Env,
  url: URL,
  p: string,
  user: string,
  S: Settings,
): Promise<Response> {
  const method = req.method;
  const role = (await DB.getUserRole(env, user)) || "user";

  if (isAdminOnly(p, method) && role !== "admin") return fail(403, "需要管理员权限");

  // ---------- 用户 ----------
  if ((p === "/api/users" || p === "/api/subsonic/users") && method === "GET") {
    return json({ users: await DB.listUsersWithSources(env) });
  }
  if ((p === "/api/users" || p === "/api/subsonic/users") && method === "POST") {
    const body = (await req.json().catch(() => ({}))) as {
      username?: string;
      password?: string;
      role?: string;
      sources?: string[];
    };
    if (!body.username || !body.password) return fail(400, "用户名和密码必填");
    let r = body.role === "admin" || body.role === "user" ? body.role : "user";
    try {
      await env.DB.prepare("INSERT INTO subsonic_users(username, password, role, enabled) VALUES(?,?,?,1)")
        .bind(body.username, body.password, r)
        .run();
    } catch (e) {
      return fail(500, String((e as Error).message));
    }
    if (body.sources?.length) await DB.setUserSources(env, body.username, body.sources);
    return json({ message: "用户已创建", username: body.username });
  }
  if ((p.startsWith("/api/users/") || p.startsWith("/api/subsonic/users/")) && method === "PATCH") {
    const u = decodeURIComponent(
      p.startsWith("/api/users/") ? p.slice("/api/users/".length) : p.slice("/api/subsonic/users/".length),
    );
    const body = (await req.json().catch(() => ({}))) as {
      password?: string;
      role?: string;
      enabled?: boolean;
      sources?: string[] | null;
    };
    if (body.password) {
      await env.DB.prepare("UPDATE subsonic_users SET password=? WHERE username=?").bind(body.password, u).run();
    }
    if (body.role === "admin" || body.role === "user") {
      await env.DB.prepare("UPDATE subsonic_users SET role=? WHERE username=?").bind(body.role, u).run();
    }
    if (body.enabled !== undefined) {
      await env.DB.prepare("UPDATE subsonic_users SET enabled=? WHERE username=?")
        .bind(body.enabled ? 1 : 0, u)
        .run();
      if (!body.enabled) {
        // 禁用账号：立刻作废该用户所有会话（web + Navidrome）
        await env.DB.prepare("DELETE FROM web_sessions WHERE username=?").bind(u).run();
        await env.DB.prepare("DELETE FROM nd_sessions WHERE username=?").bind(u).run();
      }
    }
    // 改密码后也应让旧会话失效
    if (body.password) {
      await env.DB.prepare("DELETE FROM web_sessions WHERE username=?").bind(u).run();
      await env.DB.prepare("DELETE FROM nd_sessions WHERE username=?").bind(u).run();
    }
    if (body.sources !== undefined && body.sources !== null) {
      await DB.setUserSources(env, u, body.sources);
    }
    return json({ message: "已更新" });
  }
  if ((p.startsWith("/api/users/") || p.startsWith("/api/subsonic/users/")) && method === "DELETE") {
    const u = decodeURIComponent(
      p.startsWith("/api/users/") ? p.slice("/api/users/".length) : p.slice("/api/subsonic/users/".length),
    );
    if (!u) return fail(400, "缺少用户名");
    if (u === user) return fail(400, "不能删除自己");
    await env.DB.prepare("DELETE FROM subsonic_users WHERE username=?").bind(u).run();
    // 清掉该用户的授权和登录会话（否则被删用户仍可用旧 cookie 访问）
    await env.DB.prepare("DELETE FROM web_sessions WHERE username=?").bind(u).run();
    await env.DB.prepare("DELETE FROM nd_sessions WHERE username=?").bind(u).run();
    await DB.setUserSources(env, u, []);
    return json({ message: "已删除" });
  }

  // ---------- 歌曲 ----------
  if (p === "/api/songs" || p === "/api/songs/top") {
    if (method === "GET") return json({ songs: await DB.listSongs(env, user, role) });
    if (method === "DELETE") {
      const body = (await req.json().catch(() => ({}))) as { song_ids?: string[] };
      if (!body.song_ids?.length) return fail(400, "song_ids required");
      await DB.deleteSongs(env, body.song_ids);
      return json({ message: `已删除 ${body.song_ids.length} 首` });
    }
  }
  if (p.startsWith("/api/songs/") && p.endsWith("/lyric") && method === "GET") {
    const id = decodeURIComponent(p.slice("/api/songs/".length, -"/lyric".length));
    if (!id) return fail(400, "missing id");
    if (!(await DB.userCanSeeSong(env, user, id))) return fail(403, "无权访问");
    const s = await DB.getSong(env, id);
    if (!s) return fail(404, "Song not found");
    return json({ id, title: s.title, lyric: s.lyrics ?? "" });
  }
  if (p.startsWith("/api/songs/") && method === "GET") {
    const id = decodeURIComponent(p.slice("/api/songs/".length));
    const s = await DB.getSong(env, id);
    if (!s) return fail(404, "Not Found");
    if (!(await DB.userCanSeeSong(env, user, s.id))) return fail(403, "无权访问");
    return json({ song: s });
  }
  if (p.startsWith("/api/songs/") && method === "PUT") {
    const id = decodeURIComponent(p.slice("/api/songs/".length));
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const fields: Record<string, string> = {};
    for (const k of ["title", "artist", "album", "album_artist", "genre", "lyrics", "cover_art"]) {
      if (typeof body[k] === "string") fields[k] = body[k] as string;
    }
    await DB.updateSong(env, id, fields);
    return json({ message: "已更新" });
  }

  // ---------- 歌单 ----------
  if (p === "/api/playlists" && method === "GET") {
    const pls = await DB.listPlaylists(env, user, role);
    return json({ playlists: pls.map(DB.playlistJSON) });
  }
  if (p === "/api/playlists" && method === "POST") {
    const body = (await req.json().catch(() => ({}))) as {
      name?: string;
      comment?: string;
      song_ids?: string[];
      public?: boolean;
    };
    if (!body.name) return fail(400, "歌单名不能为空");
    const id = shortId("pl");
    await DB.createPlaylist(env, body.name, body.comment ?? "", user, !!body.public, id);
    if (body.song_ids?.length) await DB.addSongsToPlaylist(env, id, body.song_ids);
    return json({ message: "歌单已创建", id });
  }
  if (p.startsWith("/api/playlists/")) {
    const id = decodeURIComponent(p.slice("/api/playlists/".length));
    const pl = await DB.getPlaylist(env, id);
    if (method === "GET") {
      if (!pl) return fail(404, "Not Found");
      if (role !== "admin" && pl.owner !== user && pl.public !== 1) return fail(403, "无权访问");
      const entries = await DB.getPlaylistSongs(env, id, user, role);
      return json({
        playlist: {
          id: pl.id,
          name: pl.name,
          comment: pl.comment,
          owner: pl.owner,
          is_readonly: pl.is_readonly === 1,
          song_count: pl.song_count,
          entries,
        },
      });
    }
    if (!pl) return fail(404, "歌单不存在");
    if (role !== "admin" && pl.owner !== user) {
      return fail(403, method === "PATCH" ? "只能修改自己的歌单" : "只能删除自己的歌单");
    }
    if (method === "PATCH") {
      const body = (await req.json().catch(() => ({}))) as {
        song_ids_to_add?: unknown;
        song_ids_to_remove?: unknown;
      };
      const add = toStringsLoose(body.song_ids_to_add);
      const remove = toStringsLoose(body.song_ids_to_remove);
      if (add.length) await DB.addSongsToPlaylist(env, id, add);
      if (remove.length) await DB.removeSongsFromPlaylist(env, id, remove);
      return json({ message: "歌单已更新" });
    }
    if (method === "DELETE") {
      await DB.deletePlaylist(env, id);
      return json({ message: "歌单已删除" });
    }
  }

  // ---------- 艺术家 ----------
  if (p === "/api/artist/photo" && method === "GET") {
    const name = url.searchParams.get("name") || "";
    if (!name) return fail(400, "name required");
    // 优先读扫描器刮削写入的缓存（含简介），没有再回落网易云直连
    const cached = await DB.loadArtist(env, name);
    if (cached?.bio) {
      return json({ name, pic: cached.pic, bio: cached.bio, source: cached.source || "scanner" });
    }
    try {
      const d = await ncmArtist(name);
      return json({ name: d.name, pic: d.pic || (cached?.pic || ""), bio: d.bio || (cached?.bio || ""), source: d.source });
    } catch {
      return json({ name, pic: cached?.pic || "", bio: cached?.bio || "", source: cached ? "scanner" : "none" });
    }
  }
  if (p === "/api/artist/refresh" && method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { name?: string };
    if (!body.name) return fail(400, "name required");
    try {
      const d = await ncmArtist(body.name);
      return json({ ok: true, name: d.name, pic: d.pic, source: d.source });
    } catch (e) {
      return fail(502, String((e as Error).message));
    }
  }

  // ---------- AList 目录 ----------
  if (p === "/api/alist/list" && method === "GET") {
    const path = url.searchParams.get("path") || "/";
    const pid = url.searchParams.get("provider_id") || url.searchParams.get("source") || "alist-1";
    try {
      // 走统一存储门面：AList/OpenList 和移动云盘（139）共用同一个浏览接口
      const entries = await storageFor(env, S, pid).list(path);
      const dirs = entries
        .filter((e) => e.isDir)
        .map((e) => ({ name: e.name, path: `${path.replace(/\/+$/, "")}/${e.name}` }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return json({ path, dirs });
    } catch (e) {
      return fail(500, String((e as Error).message));
    }
  }

  // ---------- 音源 ----------
  if (p === "/api/sources" && method === "GET") {
    return json({ sources: await DB.listSourcesByUser(env, user) });
  }
  if (p === "/api/sources" && method === "POST") {
    const body = (await req.json().catch(() => ({}))) as {
      name?: string;
      paths?: { provider_id?: string; path?: string }[];
    };
    const paths = (body.paths || []).map((x) => ({ provider_id: x.provider_id || "", path: x.path || "" }));
    if (!body.name || !paths.length) return fail(400, "name 和至少一条路径必填");
    if (paths.some((x) => !x.provider_id || !x.path)) {
      return fail(400, "每条路径的 provider_id 和 path 必填");
    }
    const id = shortId("src");
    await DB.createSource(
      env,
      id,
      paths.map(() => shortId("sp")),
      body.name,
      paths,
    );
    return json({ id, message: "音源已创建" });
  }
  if (p.startsWith("/api/sources/") && (method === "PUT" || method === "DELETE")) {
    const id = decodeURIComponent(p.slice("/api/sources/".length));
    if (method === "DELETE") {
      await DB.deleteSource(env, id);
      return json({ message: "音源已删除" });
    }
    const body = (await req.json().catch(() => ({}))) as {
      name?: string;
      paths?: { provider_id?: string; path?: string }[];
    };
    const paths = (body.paths || []).map((x) => ({ provider_id: x.provider_id || "", path: x.path || "" }));
    if (!body.name || !paths.length) return fail(400, "name 和至少一条路径必填");
    if (paths.some((x) => !x.provider_id || !x.path)) {
      return fail(400, "每条路径的 provider_id 和 path 必填");
    }
    await DB.updateSource(
      env,
      id,
      paths.map(() => shortId("sp")),
      body.name,
      paths,
    );
    return json({ message: "音源已更新" });
  }

  // ---------- 在线音乐（LX / NCM 代理） ----------
  if (p === "/api/music/metadata-search" && method === "GET") {
    const kw = url.searchParams.get("keyword") || "";
    if (!kw) return fail(400, "keyword required");
    const source = url.searchParams.get("source") || "wy";
    try {
      // 内置网易云直连，忽略外部 lx/ncm 服务
      const songs = await ncmSearch(kw, source, num(url.searchParams.get("page")), num(url.searchParams.get("limit")));
      return json({
        source,
        count: songs.length,
        results: songs.map((s) => ({
          id: s.id,
          name: s.name,
          singer: s.singer,
          album: s.album,
          source: s.source,
          duration: s.duration,
          cover: s.cover,
          raw: s.raw ?? {},
        })),
      });
    } catch (e) {
      return fail(502, String((e as Error).message));
    }
  }
  if (p === "/api/music/metadata-lyric" && method === "GET") {
    const source = url.searchParams.get("source") || "";
    const songId = url.searchParams.get("songId") || "";
    if (!source || !songId) return fail(400, "source and songId required");
    try {
      return json({ source, songId, lyric: await ncmLyric(songId) });
    } catch (e) {
      return fail(502, String((e as Error).message));
    }
  }
  if (p === "/api/music/play-url" && method === "POST") {
    const body = (await req.json().catch(() => ({}))) as {
      songInfo?: Record<string, unknown>;
      quality?: string;
    };
    if (!body.songInfo) return fail(400, "songInfo required");
    try {
      const songID = strOf(body.songInfo, "id") || strOf(body.songInfo, "songmid") || strOf(body.songInfo, "songId");
      return json({ url: await ncmSongUrl(songID) });
    } catch (e) {
      return fail(502, String((e as Error).message));
    }
  }
  if (p === "/api/music/import" && method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { songs?: Record<string, unknown>[] };
    if (!body.songs?.length) return fail(400, "songs required");
    let imported = 0;
    let skipped = 0;
    for (const raw of body.songs) {
      const song = lxToSong(raw);
      if (!song) {
        skipped++;
        continue;
      }
      try {
        await DB.upsertSongs(env, [song]);
        imported++;
      } catch {
        skipped++;
      }
    }
    return json({ imported, skipped });
  }
  if (p === "/api/lx/status" && method === "GET") {
    // 音源已内置（直连网易云公开接口），不再依赖独立的 lxserver / ncm-server
    return json({
      lx: { running: true, url: "builtin-netease" },
      ncm: { running: true, url: "builtin-netease" },
    });
  }

  // ---------- 任务 ----------
  if (p === "/api/tasks" && method === "GET") {
    return json({ tasks: await DB.listScanTasks(env, 50) });
  }
  if (p === "/api/scan" && method === "POST") {
    const body = (await req.json().catch(() => ({}))) as {
      path?: string;
      mode?: string;
      source?: string;
      source_id?: string;
    };
    if (body.source_id) {
      if (body.source_id.length > 100 || /[\r\n\0]/.test(body.source_id)) {
        return fail(400, "音源 ID 非法");
      }
      const src = (await DB.getSource(env, body.source_id)) as { paths?: { provider_id: string; path: string }[] } | null;
      if (!src) return fail(404, "音源不存在");
      const paths = src.paths || [];
      if (!paths.length) return fail(400, "该音源没有配置任何路径");
      const taskId = shortId("scan");
      const dispatched = await dispatchScan(env, {
        task_id: taskId,
        source_id: body.source_id,
        ...(body.mode === "full" ? { full: "true" } : {}),
      });
      if (!dispatched.ok) return scanDispatchFailed(dispatched.message);
      await DB.createScanTask(env, taskId, paths[0].path, body.mode || "", paths[0].provider_id, body.source_id);
      return json({ message: "扫描任务已创建", task_id: taskId, dispatched: true });
    }
    if (!body.path) return fail(400, "path 或 source_id 必填");
    // path/source 会作为 GitHub Actions 的 inputs/env 传给 Actions，必须限制形状；
    // 换行/控制字符会污染 env，超长会塞爆 workflow_dispatch。
    if (body.path.length > 500 || /[\r\n\0]/.test(body.path)) {
      return fail(400, "扫描路径过长或含非法字符");
    }
    const source = body.source || "alist-1";
    if (source.length > 100 || /[\r\n\0]/.test(source)) {
      return fail(400, "音源 ID 非法");
    }
    const taskId = shortId("scan");
    const dispatched = await dispatchScan(env, {
      task_id: taskId, path: body.path, source,
      ...(body.mode === "full" ? { full: "true" } : {}),
    });
    if (!dispatched.ok) return scanDispatchFailed(dispatched.message);
    await S.set(env, "last_scan_path", body.path);
    await DB.createScanTask(env, taskId, body.path, body.mode || "", source, "");
    return json({ message: "扫描任务已创建", task_id: taskId, dispatched: true });
  }

  // ---------- 设置 ----------
  if (p === "/api/settings" && method === "GET") {
    const all = S.getAll();
    // 脱敏：任何 token/password 类键都不回明文，只回「是否已配置」
    for (const k of Object.keys(all)) {
      if (/pass(word)?$|token$/i.test(k) && all[k]) {
        all[`has_${k}`] = "true";
        all[k] = "";
      }
    }
    return json({ settings: all });
  }
  if (p === "/api/settings" && method === "POST") {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    for (const [k, v] of Object.entries(body)) {
      if (typeof v === "string") {
        if (v === "" && ["alist_password", "web_pass", "subsonic_pass"].includes(k)) continue;
        await S.set(env, k, v);
      } else if (typeof v === "boolean") {
        await S.set(env, k, v ? "true" : "false");
      } else if (typeof v === "number") {
        await S.set(env, k, String(v));
      } else if (v && typeof v === "object") {
        await S.set(env, k, JSON.stringify(v));
      }
    }
    if ("storage_providers" in body) await S.set(env, "alist_token", "");
    return json({ ok: true });
  }
  if (p === "/api/settings/storage/test" && method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { provider_id?: string };
    try {
      const pid = body.provider_id || "alist-1";
      const entries = await storageFor(env, S, pid).list("/");
      const kind = S.providerType(pid);
      return json({ ok: true, message: `${kind} 连通，根目录列出 ${entries.length} 项`, count: entries.length });
    } catch (e) {
      return fail(400, { message: String((e as Error).message), hint: "检查 AList 地址和账号密码" });
    }
  }

  // ---------- 统计 ----------
  if (p === "/api/stats" && method === "GET") {
    return json({ total_songs: await DB.countSongs(env) });
  }
  if (p === "/api/plays/recent" && method === "GET") {
    return json({ plays: await DB.recentPlays(env, 10) });
  }

  return fail(404, "Not Found");
}

// ==================== 封面 ====================

function guessType(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  return "image/jpeg";
}

async function coverObject(env: Env, size: number, filename: string): Promise<R2ObjectBody | null> {
  return (await env.COVERS.get(`${size}/${filename}`)) ?? (await env.COVERS.get(filename));
}

async function coverThumb(env: Env, p: string): Promise<Response> {
  const rest = p.slice("/api/covers/thumb/".length);
  const i = rest.indexOf("/");
  if (i < 0) return new Response("bad path", { status: 400 });
  let size = num(rest.slice(0, i));
  if (!size || size <= 0 || size > 2000) size = 96;
  const filename = decodeURIComponent(rest.slice(i + 1)).split("/").pop() || "";
  if (!filename || !/^[A-Za-z0-9._-]+$/.test(filename)) return new Response("bad filename", { status: 400 });

  const obj = await coverObject(env, size, filename);
  if (!obj) return new Response("not found", { status: 404 });
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType || guessType(filename),
      "cache-control": "public, max-age=2592000",
      etag: obj.httpEtag,
    },
  });
}

async function coverRaw(env: Env, p: string): Promise<Response> {
  const filename = decodeURIComponent(p.slice("/app/data/covers/".length)).split("/").pop() || "";
  if (!filename || !/^[A-Za-z0-9._-]+$/.test(filename)) return new Response("bad filename", { status: 400 });
  const obj = await env.COVERS.get(filename);
  if (!obj) return new Response("not found", { status: 404 });
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType || guessType(filename),
      "cache-control": "public, max-age=2592000",
      etag: obj.httpEtag,
    },
  });
}

// ==================== 播放 ====================

/**
 * 音频播放的唯一形态：302 跳转到网盘直链。
 * 架构红线：音频绝不经过 Worker 中转、绝不转码 —— 只返回 302 + Location，
 * 让浏览器/客户端直接从 CDN 拉流（封面/头像走 R2 与代理，不受此约束）。
 */
async function songStream(req: Request, env: Env, id: string): Promise<Response> {
  const user = await checkWebSession(env, req);
  if (!user) return fail(401, "Unauthorized");
  const s = await DB.getSong(env, id);
  if (!s) return fail(404, "Song not found");
  if (!(await DB.userCanSeeSong(env, user, s.id))) return fail(403, "无权访问");

  try {
    if (s.fmt === "VIRTUAL" || s.id.startsWith("lxv-")) {
      const S = await Settings.load(env);
      const url = await virtualPlayURL(s);
      return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store" } });
    }
    const S = await Settings.load(env);
    const pid = s.provider_id || "alist-1";
    const url = await storageFor(env, S, pid).url(s.path);
    return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store" } });
  } catch (e) {
    const msg = String((e as Error).message);
    if (s.fmt === "VIRTUAL" || s.id.startsWith("lxv-")) {
      return fail(502, `在线歌曲播放失败：${msg}`);
    }
    return fail(500, msg);
  }
}

async function virtualPlayURL(s: SongRow): Promise<string> {
  // 虚拟歌 id: lxv-<source>-<mid>，取 mid 直接找网易云要直链
  const rest = s.id.replace(/^lxv-/, "");
  const i = rest.indexOf("-");
  if (i < 0) throw new Error("invalid virtual id");
  const mid = rest.slice(i + 1);
  return await ncmSongUrl(mid);
}

/** 只允许网易云图片 CDN，防止把封面代理变成任意 URL SSRF */
function safeImageURL(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return "";
    const host = u.hostname.toLowerCase();
    // 仅网易云图片域名；禁止 IP 字面量
    if (!/(^|\.)music\.126\.net$/.test(host)) return "";
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return "";
    return u.toString();
  } catch {
    return "";
  }
}

async function proxyImage(rawURL: string): Promise<Response> {
  const url = safeImageURL(rawURL);
  if (!url) return new Response("bad gateway", { status: 502 });
  try {
    const resp = await fetchT(
      url,
      { headers: { referer: "https://music.163.com/", "user-agent": "Mozilla/5.0" } },
      15000,
    );
    if (!resp.ok) return new Response("bad gateway", { status: 502 });
    return new Response(resp.body, {
      headers: {
        "content-type": resp.headers.get("content-type") || "image/jpeg",
        "cache-control": "public, max-age=86400",
      },
    });
  } catch {
    return new Response("bad gateway", { status: 502 });
  }
}

// ==================== 扫描派发 ====================

/**
 * 扫描实际跑在 GitHub Actions。触发不成功就不留下永远 running 的任务，
 * 把原因直接抛给前端（api() 会把 detail 文本当错误显示）。
 */
function scanDispatchFailed(reason?: string): Response {
  return fail(
    400,
    `扫描由 GitHub Actions 执行，这次没能触发：${reason || "未知原因"}。可以到仓库手动运行 Scan Music Library workflow。`,
  );
}


/** 有 GH_TOKEN 时直接触发 Actions；没配就只建任务（前端照常轮询） */
interface DispatchResult {
  ok: boolean;
  /** 给前端看的失败原因（api() 会把 detail 当错误文本显示） */
  message?: string;
}

async function dispatchScan(env: Env, inputs: Record<string, string>): Promise<DispatchResult> {
  if (!env.GH_TOKEN || !env.GH_REPO) {
    return { ok: false, message: "未配置 GH_TOKEN / GH_REPO，无法触发 GitHub Actions" };
  }
  const wf = env.GH_WORKFLOW || "scan.yml";
  const ref = env.GH_REF || "cc";
  try {
    const resp = await fetchT(
      `https://api.github.com/repos/${env.GH_REPO}/actions/workflows/${wf}/dispatches`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.GH_TOKEN}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": "musicon-worker",
        },
        body: JSON.stringify({ ref, inputs }),
      },
      15000,
    );
    if (resp.status === 204 || resp.ok) return { ok: true };
    const body = await resp.text().catch(() => "");
    if (resp.status === 404) {
      return {
        ok: false,
        message: `GitHub 返回 404：${env.GH_WORKFLOW || "scan.yml"} 还没在默认分支注册，先把分支合并到 ${env.GH_REF || "cc"}`,
      };
    }
    return { ok: false, message: `GitHub ${resp.status}: ${body.slice(0, 200)}` };
  } catch (e) {
    return { ok: false, message: `调用 GitHub 失败: ${String((e as Error)?.message ?? e)}` };
  }
}

// ==================== 工具 ====================

function toStringsLoose(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function lxToSong(raw: Record<string, unknown>): Partial<SongRow> | null {
  const source = strOf(raw, "source");
  if (!source) return null;
  const mid = lxMidOf(raw);
  if (!mid) return null;
  const name = strOf(raw, "name", "title");
  const singer = strOf(raw, "singer", "artist");
  const album = strOf(raw, "albumName", "album");
  const cover = strOf(raw, "img", "cover", "pic", "albumPic");
  const durStr = strOf(raw, "interval", "duration");
  return {
    id: `lxv-${source}-${mid}`,
    title: name,
    artist: singer,
    album,
    fmt: "VIRTUAL",
    dur: durStr ? parseDur(durStr) : 0,
    provider_id: `lx-${source}`,
    cover_art: cover,
  };
}

function lxMidOf(raw: Record<string, unknown>): string {
  for (const k of ["songmid", "songId", "id", "mid", "hash"]) {
    const v = raw[k];
    if (typeof v === "string" && v) return v;
    if (typeof v === "number") return String(Math.trunc(v));
  }
  return "";
}

export { truncate };

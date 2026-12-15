/**
 * Navidrome 原生接口（/auth/login、/api/artist、/api/album、/api/song、/api/playlist …）
 * 的 Worker 版，逐函数移植自 internal/navidrome/navidrome.go。
 *
 * JSON 键名、嵌套与派生字段（orderTitle / orderAlbumName / orderArtistName /
 * orderAlbumArtistName、coverArt、starredAt …）刻意和 Go 版一字不差：Navidrome / 音流这类
 * 客户端会按这些字段排序、按 id 做本地缓存，少一个键或换算方式变了，前端列表就会空掉或重复。
 *
 * 与 Go 版最大差别是「Workers 没有进程内状态」：
 *  - sessionTokens sync.Map → nd_sessions 表。每个 isolate 各有一份内存，token 只放内存的话
 *    下一次请求换个 isolate 就 401，所以登录时落库、校验时读库并顺带清过期。
 *  - Go 的 New() 里做的 ALTER TABLE songs / CREATE TABLE user_favorites 已由 schema.ts 负责，
 *    本文件不做任何 DDL。
 *  - MD5：Workers 的 crypto.subtle 不提供 MD5，而 album/artist/song/playlist owner 的 id、
 *    登录 token、subsonic token 全是 Go 的 md5.Sum 算出来的；输入拼法必须完全一致，
 *    否则客户端缓存的 key 会漂移（收藏/封面全部对不上）。
 */
import { defaultCover } from "./covers";
import { alistClient } from "./alist";
import { storageFor } from "./storage";
import {
  addSongsToPlaylist,
  createPlaylist,
  deletePlaylist,
  getPlaylist,
  getPlaylistSongs,
  getSong,
  loadArtist,
  getUserPassword,
  getUserRole,
  listPlaylists,
  listSongs,
  removeSongsFromPlaylist,
  saveArtist,
} from "./db";
import { ncmArtistDetailByName } from "./ncm-direct";
import type { Settings } from "./settings";
import type { Env, SongRow } from "./types";
import { fetchT, json, num, shortId, timingSafeEqual } from "./util";

/** 本模块负责的一级路径；其余一律返回 null 交回主控 */
const OWNED: ReadonlySet<string> = new Set([
  "artist",
  "album",
  "song",
  "playlist",
  "star",
  "unstar",
  "cover",
  "stream",
  "user",
]);

/** Go 版到处用的「零值时间」：Navidrome 前端拿它表示"从未播放/收藏" */
const ZERO_TIME = "1970-01-01T00:00:00Z";
/** Go time.Time 的零值，歌手 externalInfoUpdatedAt 用它 */
const GO_ZERO_TIME = "0001-01-01T00:00:00Z";

// ==================== MD5（RFC 1321）====================

// 常量表直接抄 RFC 1321，不按公式 floor(2^32·|sin(i+1)|) 现算：
// 三角函数在 JS 里是双精度近似，个别项会差 1，而 id 差一位客户端缓存就全废。
const MD5_K = [
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
  14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

function md5Bytes(msg: Uint8Array): Uint8Array {
  const len = msg.length;
  const bitLen = len * 8;
  // 补一个 0x80 + 若干 0，再补 8 字节小端长度，总长补齐到 64 的倍数
  const total = (((len + 8) >>> 6) + 1) << 6;
  const buf = new Uint8Array(total);
  buf.set(msg);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, bitLen >>> 0, true);
  dv.setUint32(total - 4, Math.floor(bitLen / 4294967296), true);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  const m = new Uint32Array(16);

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) m[i] = dv.getUint32(off + i * 4, true);
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const tmp = d;
      d = c;
      c = b;
      f = (f + a + MD5_K[i] + m[g]) | 0;
      const s = MD5_S[i];
      b = (b + ((f << s) | (f >>> (32 - s)))) | 0;
      a = tmp;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
  }

  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, h0 >>> 0, true);
  odv.setUint32(4, h1 >>> 0, true);
  odv.setUint32(8, h2 >>> 0, true);
  odv.setUint32(12, h3 >>> 0, true);
  return out;
}

function toHex(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
  return s;
}

/** 等价于 Go 的 fmt.Sprintf("%x", md5.Sum([]byte(s))) */
function md5Hex(s: string): string {
  return toHex(md5Bytes(new TextEncoder().encode(s)));
}

/** Go: genID(name) —— album/artist/song 的对外 id 都靠它 */
function genID(name: string): string {
  return md5Hex(name);
}

// ==================== 会话（D1 代替 sync.Map）====================

/** 与 web_sessions 一致：30 天。Go 版内存 map 永不过期，Workers 必须有 TTL 才能自清 */
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

/** 对齐 Go 的 time.Format(time.RFC3339)：秒级、无毫秒 */
function rfc3339(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

function nowRFC3339(): string {
  return rfc3339(Date.now());
}

async function saveSession(env: Env, token: string, username: string): Promise<void> {
  // Go 的 sessionTokens.Store 是覆盖写，这里用 upsert 保持同样的语义
  await env.DB.prepare(
    `INSERT INTO nd_sessions(token, username, expires_at) VALUES(?,?,?)
     ON CONFLICT(token) DO UPDATE SET username=excluded.username, expires_at=excluded.expires_at`,
  )
    .bind(token, username, rfc3339(Date.now() + SESSION_TTL_MS))
    .run();
  // 顺手清过期，免得表无限长（Go 版靠进程重启清空）
  await env.DB.prepare("DELETE FROM nd_sessions WHERE expires_at < ?").bind(nowRFC3339()).run();
}

/**
 * Go 的 checkAuth：先看 x-nd-authorization: Bearer xxx，再看 ?token=xxx。
 * 返回用户名，失败返回 null。
 */
async function checkNdAuth(req: Request, env: Env, url: URL): Promise<string | null> {
  const header = req.headers.get("x-nd-authorization") || req.headers.get("authorization") || "";
  let token = "";
  if (header.startsWith("Bearer ")) token = header.slice("Bearer ".length);
  if (!token) token = url.searchParams.get("token") || "";
  if (!token) return null;

  const row = await env.DB.prepare("SELECT username, expires_at FROM nd_sessions WHERE token=?")
    .bind(token)
    .first<{ username: string; expires_at: string }>();
  if (!row) return null;
  const exp = Date.parse(row.expires_at);
  if (Number.isNaN(exp) || exp <= Date.now()) {
    await env.DB.prepare("DELETE FROM nd_sessions WHERE token=?").bind(token).run();
    return null;
  }
  return row.username;
}

// ==================== 入口 ====================

/**
 * 返回 null 表示"这条路不归我"，主控继续往下兜底。
 * 返回类型带 null 是刻意的：契约要求未覆盖的路径交给主控，`Promise<Response>` 装不下 null。
 */
/** Navidrome 用户 id：用户名 md5（稳定，客户端会拿它调 /api/user/{id}） */
function ndUserID(username: string): string {
  return md5Hex(username);
}

type NdUser = { id: string; userName: string; name: string; email: string; isAdmin: boolean; lastLoginAt: null; lastAccessAt: null; createdAt: string; updatedAt: string; libraries: never[] };

/** Navidrome /api/user 与 /api/user/{id}（客户端登录后取用户信息，缺了会显示权限不足） */
async function handleUsers(env: Env, url: URL, sub: string, _user: string): Promise<Response> {
  const rows = await env.DB.prepare("SELECT username, role, created_at FROM subsonic_users ORDER BY username")
    .all<{ username: string; role: string; created_at: string }>();
  const users: NdUser[] = (rows.results || []).map((r) => {
    const created = (r.created_at || "").replace(" ", "T") + "Z";
    return {
      id: ndUserID(r.username),
      userName: r.username,
      name: r.username,
      email: "",
      isAdmin: r.role === "admin",
      lastLoginAt: null,
      lastAccessAt: null,
      createdAt: created,
      updatedAt: created,
      libraries: [],
    };
  });
  if (sub === "user") return json(paginate(users, url));
  const id = decodeURIComponent(sub.slice("user/".length).split("/")[0] || "");
  let hit = users.find((u) => u.id === id || u.userName === id);
  if (!hit && id.startsWith("musicon-")) {
    // 兼容旧登录响应里的 id（musicon-<token前8位>）：按会话前缀反查用户
    const row = await env.DB.prepare(
      "SELECT username FROM nd_sessions WHERE token LIKE ? ORDER BY rowid DESC LIMIT 1",
    ).bind(id.slice("musicon-".length) + "%").first<{ username: string }>();
    if (row) hit = users.find((u) => u.userName === row.username);
  }
  if (!hit) return json({ error: "not found" }, 404);
  return json(hit);
}

export async function handleNavidrome(
  req: Request,
  env: Env,
  S: Settings,
  p: string,
): Promise<Response | null> {
  const url = new URL(req.url);
  const path = normPath(p);

  // 这三个是主控自己的接口。Go 用的 ServeMux 里精确路径优先于 navidrome 注册的 "/api/artist/"
  // 前缀，所以它们本来就不归 navidrome；这里显式让出去，避免 /api/artist/<id> 抢走。
  if (path === "/api/artist/photo" || path === "/api/artist/refresh" || path === "/api/artist/image") {
    return null;
  }

  if (path === "/auth/login") return await login(req, env);
  // 音流等客户端会 GET /api/ping 探活（Navidrome 根 /ping 的心跳语义）
  if (path === "/api/ping") return new Response(".", { status: 200, headers: { "content-type": "text/plain" } });
  if (path === "/api/keepalive/keepalive") {
    const user = await checkNdAuth(req, env, url);
    if (!user) return json({ error: "unauthorized" }, 401);
    return json({});
  }

  const sub = apiSub(path);
  if (sub === null) return null;
  const head = sub.split("/")[0];
  if (!OWNED.has(head)) return null;

  const user = await checkNdAuth(req, env, url);
  if (!user) return json({ error: "unauthorized" }, 401);

  // Go 的 route() 有 defer recover()，panic 时回 200 + "[]"。这里同样兜一层：
  // 一条脏数据（比如极长的歌名）不该让整个列表变成 500。
  try {
    if (head === "user") return await handleUsers(env, url, sub, user);
    if (head === "stream") return await handleStream(env, S, url, sub);
    if (head === "cover") {
      // Go: /api/cover 精确匹配时落 switch default，回 "{}"
      if (sub === "cover") return json({});
      return await handleCover(env, url, sub, user);
    }
    if (head === "star" || head === "unstar") return await handleStar(req, env, url, user, head === "star");
    if (head === "artist") {
      if (sub === "artist") return await getArtists(env, url, user);
      const rest = sub.slice("artist/".length);
      // Navidrome 0.55+ / 音流取歌手简介会调 /api/artist/{id}/info（或 /biography、
      // /similar、/topSongs）。这些子路径要把第一段当 id，别把整段当 id 导致 bio 空。
      const artistId = rest.split("/")[0] || "";
      return await getArtistDetail(env, artistId, user);
    }
    if (head === "album") {
      return sub === "album"
        ? await getAlbums(env, url, user)
        : await getAlbumDetail(env, sub.slice("album/".length), user);
    }
    if (head === "song") {
      return sub === "song"
        ? await getSongs(env, url, user)
        : await getSongDetail(env, sub.slice("song/".length), user);
    }
    if (sub === "playlist") return await handlePlaylistRoot(req, env, url, user);
    return await handlePlaylistSub(req, env, url, sub, user);
  } catch (e) {
    console.error("[navidrome] handler failed", path, e);
    if (head === "stream" || head === "cover") return text("internal error", 500);
    return json([]);
  }
}

function normPath(p: string): string {
  let x = p;
  if (!x.startsWith("/")) x = `/${x}`;
  x = x.replace(/\/+$/, "");
  return x === "" ? "/" : x;
}

/** "/api/artist/xxx" → "artist/xxx"；不是 /api/* 返回 null */
function apiSub(path: string): string | null {
  const prefix = "/api/";
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  return rest === "" ? null : rest;
}

// ==================== 认证 ====================

/**
 * Go 的 auth.VerifySubsonic 只用了"明文密码"这一种方式（另外两参传空），
 * 这里照抄：支持 enc: 前缀的 hex 密码，比较用常量时间。
 */
function verifyPassword(input: string, stored: string): boolean {
  if (!input) return false;
  let plain = input;
  if (input.startsWith("enc:")) {
    const decoded = hexToUtf8(input.slice(4));
    if (decoded !== null) plain = decoded;
  }
  return timingSafeEqual(plain, stored);
}

function hexToUtf8(s: string): string | null {
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) return null;
  const bytes = new Uint8Array(s.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return new TextDecoder().decode(bytes);
}

async function login(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") return text("Method not allowed", 405);
  let body: Record<string, unknown> | null = await readJsonObject(req);
  if (!body && (req.headers.get("content-type") || "").includes("application/x-www-form-urlencoded")) {
    try {
      const form = await req.clone().formData().catch(() => null);
      if (form) body = { username: form.get("username"), password: form.get("password") };
    } catch { /* ignore */ }
  }
  if (!body) return text("Bad request", 400);
  const username = typeof body.username === "string" ? body.username : "";
  const password = typeof body.password === "string" ? body.password : "";

  const rec = await getUserPassword(env, username);
  if (!rec || !rec.enabled || !verifyPassword(password, rec.password)) {
    return json({ error: "invalid credentials" }, 401);
  }

  // 随机 token：不再用 md5(username+password)（那样知道口令就能离线算出 token、
  // 且在任意设备复用）。32 字节随机值，登录一次换一个；旧 token 到期自然失效。
  const tokenBuf = crypto.getRandomValues(new Uint8Array(32));
  const token = Array.from(tokenBuf, (b) => b.toString(16).padStart(2, "0")).join("");
  // Navidrome 的 login.id 是用户 id（客户端随后会 GET /api/user/{id}）；用稳定 id 而不是 token 前缀
  const clientID = ndUserID(username);
  await saveSession(env, token, username);

  // 纳秒时间戳当 salt（Go 用 UnixNano）；Subsonic 那一侧只用它做 md5(password+salt) 校验
  const salt = (BigInt(Date.now()) * 1000000n + BigInt(Math.floor(Math.random() * 1000000))).toString();
  return json({
    id: clientID,
    isAdmin: rec.role === "admin",
    name: username,
    token,
    username,
    subsonicSalt: salt,
    subsonicToken: md5Hex(password + salt),
    lastFMApiKey: "",
  });
}

// ==================== 收藏 ====================

async function favoriteIDs(env: Env, user: string, kind: string): Promise<Set<string>> {
  const r = await env.DB.prepare("SELECT item_id FROM user_favorites WHERE username=? AND kind=?")
    .bind(user, kind)
    .all<{ item_id: string }>();
  return new Set((r.results || []).map((x) => x.item_id));
}

/** songs.starred 是全局列（不区分用户），和 Go 的 getStarredMap 一样 */
async function starredSongIDs(env: Env): Promise<Set<string>> {
  const r = await env.DB.prepare("SELECT id FROM songs WHERE starred=1").all<{ id: string }>();
  return new Set((r.results || []).map((x) => x.id));
}

async function setFavorite(
  env: Env,
  user: string,
  kind: string,
  itemID: string,
  star: boolean,
): Promise<void> {
  if (star) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO user_favorites (username, kind, item_id) VALUES (?,?,?)",
    )
      .bind(user, kind, itemID)
      .run();
  } else {
    await env.DB.prepare("DELETE FROM user_favorites WHERE username=? AND kind=? AND item_id=?")
      .bind(user, kind, itemID)
      .run();
  }
}

async function handleStar(
  req: Request,
  env: Env,
  url: URL,
  user: string,
  isStar: boolean,
): Promise<Response> {
  let ids: string[] = [];
  let albumIds: string[] = [];
  let artistIds: string[] = [];

  if (req.method === "POST") {
    const body = await readJsonObject(req);
    if (body) {
      ids = strArray(body.ids);
      albumIds = strArray(body.albumIds);
      artistIds = strArray(body.artistIds);
      const one = typeof body.id === "string" ? body.id : "";
      if (one) {
        if (one.startsWith("al-")) albumIds.push(one);
        else if (one.startsWith("ar-")) artistIds.push(one);
        else ids.push(one);
      }
    }
  }
  const qID = url.searchParams.get("id") || "";
  if (qID) {
    if (qID.startsWith("al-")) albumIds.push(qID);
    else if (qID.startsWith("ar-")) artistIds.push(qID);
    else ids.push(qID);
  }
  const albumID = url.searchParams.get("albumId") || "";
  if (albumID) albumIds.push(albumID);
  const artistID = url.searchParams.get("artistId") || "";
  if (artistID) artistIds.push(artistID);

  // Go: 只要有专辑/歌手 id，就整批忽略歌曲 id（Navidrome 的批量收藏会混着发）
  if (albumIds.length > 0 || artistIds.length > 0) ids = [];

  const val = isStar ? 1 : 0;
  for (const aid of albumIds) await setFavorite(env, user, "album", trimPrefix(aid, "al-"), isStar);
  for (const arid of artistIds) await setFavorite(env, user, "artist", trimPrefix(arid, "ar-"), isStar);

  for (const id of ids) {
    const cleanID = trimPrefix(id, "mf-");
    const res = await env.DB.prepare("UPDATE songs SET starred=? WHERE id=?").bind(val, cleanID).run();
    if ((res.meta.changes ?? 0) === 0) {
      // 不是歌曲 id：Go 把 al-/ar- 都剥一遍当收藏写进去，保持同样行为
      await setFavorite(env, user, "artist", trimPrefix(id, "ar-"), isStar);
      await setFavorite(env, user, "album", trimPrefix(id, "al-"), isStar);
    }
  }
  return json({});
}

// ==================== 音频流 302 ====================

/** 音频只做 302 跳转：不代理、不转码，音频字节流不进 Worker */
async function handleStream(env: Env, S: Settings, url: URL, sub: string): Promise<Response> {
  let songID = url.searchParams.get("id") || "";
  if (!songID && sub.startsWith("stream/")) songID = sub.slice("stream/".length);
  if (!songID) return text("missing id", 400);

  const song = await getSong(env, songID);
  if (!song) return text("song not found", 404);
  if (song.id.startsWith("lxv-") || song.fmt === "VIRTUAL") {
    return text("virtual songs not supported", 501);
  }

  const providerID = song.provider_id || "alist-1";
  let raw = "";
  try {
    // 走统一存储门面：AList / 移动云盘 139 都能播放
    raw = await storageFor(env, S, providerID).url(song.path);
  } catch (e) {
    console.error("[navidrome] stream error", e);
    return text("stream error", 500);
  }
  // 签名 URL 会过期，任何缓存都只会让下一次播放 403
  return new Response(null, { status: 302, headers: { location: raw, "cache-control": "no-store" } });
}

// ==================== 封面 ====================

async function handleCover(env: Env, url: URL, sub: string, user: string): Promise<Response> {
  const rawID = sub.slice("cover/".length);
  let id = rawID;
  try {
    id = decodeURIComponent(rawID);
  } catch {
    /* 保留原串 */
  }

  const size = num(url.searchParams.get("size"));
  const songs = await visibleSongs(env, user);
  const file = coverFileNameFor(songs, id);
  // Go 版缺封面时回一张 1x1 PNG（clients 显示占位而不是碎图）
  if (!file) {
    // 歌手头像：客户端用 artist 的 coverArt（md5 歌手名）来调 /api/cover/<id>
    const clean = trimPrefix(id, "ar-");
    let artistName = "";
    for (const s of songs) {
      const nm = splitArtists(cleanSongMeta(s).artist).find((n) => genID(n) === clean);
      if (nm) { artistName = nm; break; }
    }
    if (artistName) {
      let pic = "";
      try { pic = (await loadArtist(env, artistName))?.pic || ""; } catch { /* ignore */ }
      if (!pic) {
        try {
          const d = await ncmArtistDetailByName(artistName);
          if (d.bio || d.pic) await saveArtist(env, artistName, d.pic, d.bio, "wy-weapi");
          pic = d.pic;
        } catch { /* ignore */ }
      }
      if (pic) {
        try {
          const r = await fetchT(pic, { headers: { referer: "https://music.163.com/", "user-agent": "Mozilla/5.0" } }, 15000);
          if (r.ok) {
            return new Response(r.body, {
              headers: {
                "content-type": r.headers.get("content-type") || "image/jpeg",
                "cache-control": "public, max-age=86400",
              },
            });
          }
        } catch { /* 回默认封面 */ }
      }
    }
    return defaultCover();
  }

  // R2 里只有 96/500 两档缩略图 + 原图，封面图本身按 <sha1>.jpg 存
  const tier = size > 0 && size <= 96 ? "96" : "500";
  const other = tier === "96" ? "500" : "96";
  const obj =
    (await env.COVERS.get(`${tier}/${file}`)) ??
    (await env.COVERS.get(file)) ??
    (await env.COVERS.get(`${other}/${file}`));
  if (!obj) return defaultCover();

  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType || guessImageType(file),
      "cache-control": "public, max-age=2592000",
      etag: obj.httpEtag,
    },
  });
}

/**
 * 把 coverArt id 还原成 R2 里的文件名。
 * Go 版收到 /api/cover/<id> 后 302 到 /rest/getCoverArt，由 Subsonic 那边按
 * 歌曲 id → 专辑 id(md5(album|artist)) → 歌手 id(md5(name)) 的顺序找；这里同样顺序，
 * 只是不再有 NCM 歌手头像和默认封面兜底，找不到就 404。
 */
function coverFileNameFor(songs: SongRow[], rawID: string): string {
  let id = rawID;
  let hint = "";
  if (id.startsWith("mf-")) {
    id = id.slice(3);
    hint = "song";
  } else if (id.startsWith("al-")) {
    id = id.slice(3);
    hint = "album";
  } else if (id.startsWith("ar-")) {
    id = id.slice(3);
    hint = "artist";
  }
  if (!id) return "";

  if (hint === "song") {
    const s = songs.find((x) => x.id === id);
    if (s) {
      const f = baseName(s.cover_path);
      if (f) return f;
    }
  }

  for (const s of songs) {
    const m = cleanSongMeta(s);
    if (genID(`${m.album}|${m.artist}`) !== id) continue;
    const f = baseName(s.cover_path);
    if (f) return f;
  }

  for (const s of songs) {
    const m = cleanSongMeta(s);
    if (!splitArtists(m.artist).some((n) => genID(n) === id)) continue;
    const f = baseName(s.cover_path);
    if (f) return f;
  }

  // Go 的"兼容旧逻辑"：直接把 id 当歌曲 id / 专辑拼接 id 再匹配一遍
  for (const s of songs) {
    if (s.id === rawID || s.id === id) {
      const f = baseName(s.cover_path);
      if (f) return f;
    }
    const m = cleanSongMeta(s);
    if (genID(`${m.album}|${m.artist}`) === rawID) {
      const f = baseName(s.cover_path);
      if (f) return f;
    }
  }
  return "";
}

function baseName(p: string): string {
  const i = p.lastIndexOf("/");
  return (i >= 0 ? p.slice(i + 1) : p).trim();
}

function guessImageType(name: string): string {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  return "image/jpeg";
}

// ==================== 基础清洗（对应 Go 的 cleanSongMeta 等）====================

interface SongMeta {
  album: string;
  artist: string;
  albumArtist: string;
  title: string;
  suffix: string;
}

/** 只依赖歌曲的这几个字段，内核对象也能传（Go 里传的是零值 db.Song） */
type SongLike = Pick<
  SongRow,
  | "id"
  | "title"
  | "artist"
  | "album"
  | "album_artist"
  | "genre"
  | "fmt"
  | "dur"
  | "path"
  | "cover_path"
  | "track_number"
  | "disc_number"
  | "year"
  | "bitrate"
  | "channels"
  | "file_size"
  | "lyrics"
>;

function cleanSongMeta(s: SongLike): SongMeta {
  let album = (s.album || "").trim();
  if (!album) album = "未知专辑";
  let artist = (s.artist || "").trim();
  if (!artist) artist = "未知歌手";
  let albumArtist = (s.album_artist || "").trim();
  if (!albumArtist) albumArtist = artist;
  let title = (s.title || "").trim();
  if (!title) title = "未知歌曲";
  let suffix = (s.fmt || "").toLowerCase();
  if (!suffix) {
    const ext = pathExt(s.path || "");
    suffix = ext ? ext.slice(1) : "mp3";
  }
  return { album, artist, albumArtist, title, suffix };
}

/** Go 的 path.Ext：最后一个 "/" 之后最后一个 "." 起到结尾（".bashrc" 也算扩展名） */
function pathExt(p: string): string {
  const slash = p.lastIndexOf("/");
  const base = slash >= 0 ? p.slice(slash + 1) : p;
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot) : "";
}

/** 与 Go 的 splitArtistRe 逐项对齐（RE2 的 \s 只含 ASCII 空白，这里也用白名单类） */
const WS = "[\\t\\n\\f\\r ]";
const SPLIT_ARTIST_RE = new RegExp(
  `[、,，&＆;；]|${WS}+feat\\.?${WS}+|${WS}+ft\\.?${WS}+|${WS}+vs\\.?${WS}+|${WS}*/${WS}*`,
);

function splitArtists(s: string): string[] {
  if (!s) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of s.split(SPLIT_ARTIST_RE)) {
    const p = raw.trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  if (out.length === 0) return [s];
  return out;
}

function primaryArtist(artist: string): string {
  const parts = splitArtists(artist);
  return parts.length > 0 ? parts[0] : artist;
}

function safeSongDate(year: number): string {
  return year <= 0 ? "1970" : String(year);
}

function safeAlbumDate(year: number): string {
  return year <= 0 ? ZERO_TIME : `${String(year).padStart(4, "0")}-01-01T00:00:00Z`;
}

function isStarredFilter(url: URL): boolean {
  const v = url.searchParams.get("starred") || "";
  return v === "true" || v === "1";
}

// ==================== 通用小工具 ====================

function text(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

async function readJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await req.json();
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function trimPrefix(s: string, prefix: string): string {
  return s.startsWith(prefix) ? s.slice(prefix.length) : s;
}

/** 严格 Atoi：Go 的 strconv.Atoi 不认空格和尾随字符，这里保持一致 */
function atoiOrNaN(s: string | null): number {
  if (s === null || !/^[+-]?\d+$/.test(s)) return Number.NaN;
  return Number(s);
}

/** 对应 Go 的 paginate(data, r)：_start/_end 缺省或非法时退化为全量 */
function paginate<T>(data: T[], url: URL): T[] {
  let start = atoiOrNaN(url.searchParams.get("_start"));
  let end = atoiOrNaN(url.searchParams.get("_end"));
  if (Number.isNaN(start) || start < 0) start = 0;
  if (Number.isNaN(end) || end <= 0 || end > data.length) end = data.length;
  if (start > end) start = end;
  if (start >= data.length) return [];
  return data.slice(start, end);
}

type NamedRow = { name: string } & Record<string, unknown>;

/** Go 的 visibleSongs：admin 全量，普通用户按 user_sources 白名单（listSongs 已实现） */
async function visibleSongs(env: Env, user: string): Promise<SongRow[]> {
  const role = await getUserRole(env, user);
  // Navidrome 客户端要显示歌词，这里需要真实 lyrics（网页 API 不需要，故默认不带）
  return await listSongs(env, user, role, true);
}

// ==================== 歌手 ====================

interface ArtistAgg {
  name: string;
  songCount: number;
  size: number;
  albums: Set<string>;
}

async function getArtists(env: Env, url: URL, user: string): Promise<Response> {
  const songs = await visibleSongs(env, user);
  const nameFilter = (url.searchParams.get("name") || "").toLowerCase();
  const starFilter = isStarredFilter(url);
  const favArtists = await favoriteIDs(env, user, "artist");

  const artistMap = new Map<string, ArtistAgg>();
  for (const s of songs) {
    const meta = cleanSongMeta(s);
    for (const name of splitArtists(meta.artist)) {
      if (nameFilter && !name.toLowerCase().includes(nameFilter)) continue;
      const id = genID(name);
      if (starFilter && !favArtists.has(id)) continue;
      let agg = artistMap.get(name);
      if (!agg) {
        agg = { name, songCount: 0, size: 0, albums: new Set<string>() };
        artistMap.set(name, agg);
      }
      agg.songCount++;
      agg.size += s.file_size;
      agg.albums.add(meta.album);
    }
  }

  const nowStr = nowRFC3339();
  const out: NamedRow[] = [];
  for (const agg of artistMap.values()) {
    const id = genID(agg.name);
    const isFav = favArtists.has(id);
    out.push({
      playCount: 0,
      playDate: ZERO_TIME,
      rating: 0,
      starred: isFav,
      starredAt: isFav ? nowStr : ZERO_TIME,
      id,
      name: agg.name,
      albumCount: agg.albums.size,
      songCount: agg.songCount,
      genres: [],
      fullText: ` ${agg.name}`,
      orderArtistName: agg.name,
      size: agg.size,
      mbzArtistId: "",
      smallImageUrl: "",
      mediumImageUrl: "",
      largeImageUrl: "",
      externalUrl: "",
      externalInfoUpdatedAt: GO_ZERO_TIME,
      coverArt: id,
    });
  }

  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const total = out.length;
  return json(paginate(out, url), 200, { "x-total-count": String(total) });
}

async function getArtistDetail(env: Env, id: string, user: string): Promise<Response> {
  const searchID = trimPrefix(id, "ar-");
  const songs = await visibleSongs(env, user);

  let artistName = "";
  let songCount = 0;
  let totalSize = 0;
  const albumSet = new Set<string>();

  for (const s of songs) {
    const meta = cleanSongMeta(s);
    for (const name of splitArtists(meta.artist)) {
      if (genID(name) !== searchID) continue;
      artistName = name;
      songCount++;
      totalSize += s.file_size;
      albumSet.add(meta.album);
    }
  }
  if (!artistName) artistName = "未知歌手";

  // 读扫描器刮削缓存（bio/头像），客户端详情要用
  let bio = "";
  let pic = "";
  try {
    const cached = await loadArtist(env, artistName);
    if (cached) { bio = cached.bio || ""; pic = cached.pic || ""; }
  } catch { /* 缓存不可用 */ }
  // 缓存没有就按需走网易云 weapi（音流点任意歌手都能看到简介/头像）
  if (artistName && artistName !== "未知歌手" && (!bio || !pic)) {
    try {
      const d = await ncmArtistDetailByName(artistName);
      if (d.bio) bio = d.bio;
      if (d.pic) pic = d.pic;
      if (d.bio || d.pic) await saveArtist(env, artistName, d.pic, d.bio, "wy-weapi");
    } catch { /* 取不到就不显示 */ }
  }
  const imgURL = pic && /^https?:\/\//i.test(pic) ? pic : "";

  const favArtists = await favoriteIDs(env, user, "artist");
  const isFav = favArtists.has(searchID);

  return json({
    bio,
    biography: bio,   // 部分客户端(Navidrome风格)读 biography 而非 bio
    playCount: 0,
    playDate: ZERO_TIME,
    rating: 0,
    starred: isFav,
    starredAt: isFav ? nowRFC3339() : ZERO_TIME,
    id,
    name: artistName,
    coverArt: searchID,
    albumCount: albumSet.size,
    songCount,
    genres: [],
    fullText: ` ${artistName}`,
    orderArtistName: artistName,
    size: totalSize,
    mbzArtistId: "",
    smallImageUrl: imgURL,
    mediumImageUrl: imgURL,
    largeImageUrl: imgURL,
    externalUrl: "",
    externalInfoUpdatedAt: GO_ZERO_TIME,
  });
}

// ==================== 专辑 ====================

interface AlbumAgg {
  name: string;
  artist: string;
  count: number;
  dur: number;
  size: number;
  minYear: number;
  maxYear: number;
  coverPath: string;
  paths: string;
}

async function getAlbums(env: Env, url: URL, user: string): Promise<Response> {
  const songs = await visibleSongs(env, user);
  const artistIDFilter = trimPrefix(url.searchParams.get("artist_id") || "", "ar-");
  const nameFilter = (url.searchParams.get("name") || "").toLowerCase();
  const starFilter = isStarredFilter(url);
  const favAlbums = await favoriteIDs(env, user, "album");

  const albumMap = new Map<string, AlbumAgg>();
  for (const s of songs) {
    const meta = cleanSongMeta(s);
    if (artistIDFilter) {
      const matched = splitArtists(meta.artist).some((n) => genID(n) === artistIDFilter);
      if (!matched) continue;
    }
    if (nameFilter && !meta.album.toLowerCase().includes(nameFilter)) continue;
    const key = `${meta.album}|${meta.artist}`;
    const id = genID(key);
    if (starFilter && !favAlbums.has(id)) continue;
    let agg = albumMap.get(key);
    if (!agg) {
      agg = {
        name: meta.album,
        artist: meta.artist,
        count: 0,
        dur: 0,
        size: 0,
        minYear: 9999,
        maxYear: 0,
        // 封面与路径取该专辑下第一首歌的（Go 也是"先遇到先记"）
        coverPath: s.cover_path,
        paths: s.path,
      };
      albumMap.set(key, agg);
    }
    agg.count++;
    agg.dur += s.dur;
    agg.size += s.file_size;
    if (s.year > 0) {
      if (s.year < agg.minYear) agg.minYear = s.year;
      if (s.year > agg.maxYear) agg.maxYear = s.year;
    }
  }

  const nowStr = nowRFC3339();
  const out: NamedRow[] = [];
  for (const agg of albumMap.values()) {
    const id = genID(`${agg.name}|${agg.artist}`);
    const arID = genID(primaryArtist(agg.artist));
    const minYear = agg.minYear === 9999 ? 0 : agg.minYear;
    const isFav = favAlbums.has(id);
    out.push({
      id,
      name: agg.name,
      embedArtPath: agg.coverPath,
      coverArt: id,
      artistId: arID,
      artist: agg.artist,
      albumArtistId: arID,
      albumArtist: agg.artist,
      allArtistIds: arID,
      maxYear: agg.maxYear,
      minYear,
      date: safeAlbumDate(minYear),
      maxOriginalYear: 0,
      minOriginalYear: 0,
      releases: 1,
      compilation: false,
      songCount: agg.count,
      duration: agg.dur + 0.001,
      size: agg.size,
      genre: "",
      genres: [],
      fullText: ` ${agg.name} ${agg.artist}`,
      orderAlbumName: agg.name,
      orderAlbumArtistName: agg.artist,
      paths: agg.paths,
      playCount: 0,
      playDate: ZERO_TIME,
      rating: 0,
      starred: isFav,
      starredAt: isFav ? nowStr : ZERO_TIME,
      externalInfoUpdatedAt: GO_ZERO_TIME,
      createdAt: nowStr,
      updatedAt: nowStr,
      mbzAlbumId: "",
      mbzAlbumArtistId: "",
      mbzReleaseGroupId: "",
    });
  }

  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const total = out.length;
  return json(paginate(out, url), 200, { "x-total-count": String(total) });
}

async function getAlbumDetail(env: Env, id: string, user: string): Promise<Response> {
  const searchID = trimPrefix(id, "al-");
  const songs = await visibleSongs(env, user);

  let outAlbum: Record<string, unknown> | null = null;
  let songCount = 0;
  let totalDur = 0;
  let totalSize = 0;
  let company = "";
  let description = "";

  for (const s of songs) {
    const meta = cleanSongMeta(s);
    if (genID(`${meta.album}|${meta.artist}`) !== searchID) continue;
    if (!company && s.company) company = s.company;
    if (!description && s.album_description) description = s.album_description;
    const nowStr = nowRFC3339();
    if (outAlbum === null) {
      const arID = genID(primaryArtist(meta.artist));
      outAlbum = {
        id,
        name: meta.album,
        embedArtPath: s.cover_path,
        coverArt: id,
        artistId: arID,
        artist: meta.artist,
        albumArtistId: arID,
        albumArtist: meta.albumArtist,
        allArtistIds: arID,
        maxYear: s.year,
        minYear: s.year,
        date: safeAlbumDate(s.year),
        description,
        company,
        maxOriginalYear: 0,
        minOriginalYear: 0,
        releases: 1,
        compilation: false,
        genre: s.genre,
        genres: [],
        fullText: ` ${meta.album} ${meta.artist}`,
        orderAlbumName: meta.album,
        orderAlbumArtistName: meta.artist,
        paths: s.path,
        playCount: 0,
        playDate: ZERO_TIME,
        rating: 0,
        starred: false,
        starredAt: ZERO_TIME,
        externalInfoUpdatedAt: GO_ZERO_TIME,
        createdAt: nowStr,
        updatedAt: nowStr,
        mbzAlbumId: "",
        mbzAlbumArtistId: "",
        mbzReleaseGroupId: "",
      };
    }
    songCount++;
    totalDur += s.dur;
    totalSize += s.file_size;
  }

  if (outAlbum === null) {
    const nowStr = nowRFC3339();
    outAlbum = {
      id,
      name: "未知专辑",
      embedArtPath: "",
      coverArt: id,
      artistId: "",
      artist: "未知歌手",
      albumArtistId: "",
      albumArtist: "未知歌手",
      allArtistIds: "",
      maxYear: 0,
      minYear: 0,
      date: safeAlbumDate(0),
      maxOriginalYear: 0,
      minOriginalYear: 0,
      releases: 1,
      compilation: false,
      genre: "",
      genres: [],
      fullText: " ",
      orderAlbumName: "未知专辑",
      orderAlbumArtistName: "未知歌手",
      paths: "",
      playCount: 0,
      playDate: ZERO_TIME,
      rating: 0,
      starred: false,
      starredAt: ZERO_TIME,
      externalInfoUpdatedAt: GO_ZERO_TIME,
      createdAt: nowStr,
      updatedAt: nowStr,
      mbzAlbumId: "",
      mbzAlbumArtistId: "",
      mbzReleaseGroupId: "",
    };
  }

  const favAlbums = await favoriteIDs(env, user, "album");
  const isFav = favAlbums.has(searchID);
  outAlbum.starred = isFav;
  outAlbum.starredAt = isFav ? nowRFC3339() : ZERO_TIME;
  outAlbum.songCount = songCount;
  outAlbum.duration = totalDur + 0.001;
  outAlbum.size = totalSize;
  return json(outAlbum);
}

// ==================== 歌曲 ====================

async function getSongs(env: Env, url: URL, user: string): Promise<Response> {
  const songs = await visibleSongs(env, user);
  const albumIDFilter = trimPrefix(url.searchParams.get("album_id") || "", "al-");
  const artistIDFilter = trimPrefix(url.searchParams.get("artist_id") || "", "ar-");
  const titleFilter = (url.searchParams.get("title") || "").toLowerCase();
  const starFilter = isStarredFilter(url);
  const starredMap = await starredSongIDs(env);

  const filtered: SongRow[] = [];
  for (const s of songs) {
    if (starFilter && !starredMap.has(s.id)) continue;
    const meta = cleanSongMeta(s);
    if (albumIDFilter && genID(`${meta.album}|${meta.artist}`) !== albumIDFilter) continue;
    if (artistIDFilter && !splitArtists(meta.artist).some((n) => genID(n) === artistIDFilter)) continue;
    if (titleFilter && !meta.title.toLowerCase().includes(titleFilter)) continue;
    filtered.push(s);
  }

  const nowStr = nowRFC3339();
  const out: Record<string, unknown>[] = [];
  for (const s of filtered) {
    const meta = cleanSongMeta(s);
    const aID = genID(`${meta.album}|${meta.artist}`);
    const arID = genID(primaryArtist(meta.artist));
    out.push(songObj(s, aID, arID, starredMap.has(s.id), nowStr));
  }
  const total = out.length;
  return json(paginate(out, url), 200, { "x-total-count": String(total) });
}

async function getSongDetail(env: Env, id: string, user: string): Promise<Response> {
  const searchID = trimPrefix(id, "mf-");
  const songs = await visibleSongs(env, user);
  const found = songs.find((s) => s.id === searchID);
  const nowStr = nowRFC3339();

  if (!found) {
    // Go: 找不到也给一个形状完整的"未知歌曲"，前端详情页不会崩
    const fake: SongLike = {
      id,
      title: "未知歌曲",
      artist: "",
      album: "",
      album_artist: "",
      genre: "",
      fmt: "",
      dur: 0,
      path: "",
      cover_path: "",
      track_number: 0,
      disc_number: 0,
      year: 0,
      bitrate: 0,
      channels: 0,
      file_size: 0,
    };
    return json(songObj(fake, "", "", false, nowStr));
  }

  const meta = cleanSongMeta(found);
  const aID = genID(`${meta.album}|${meta.artist}`);
  const arID = genID(primaryArtist(meta.artist));
  const starredMap = await starredSongIDs(env);
  return json(songObj(found, aID, arID, starredMap.has(found.id), nowStr));
}

/** LRC 文本转 Navidrome 的 lyrics JSON（音流会 JSON.parse 后按 start 毫秒滚动） */
function navidromeLyrics(lrc?: string): string {
  if (!lrc || !lrc.trim()) {
    return '[{"lang":"xxx","line":[{"start":0,"value":" "}],"synced":false}]';
  }
  type L = { start: number; value: string };
  const lines: L[] = [];
  const re = /\[(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?\]/g;
  for (const raw of lrc.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const matches = [...line.matchAll(re)];
    if (!matches.length) {
      // 跳过 LRC 元数据标签（[ti:]/[ar:]/[al:]/[by:]/[offset:] 等），它们不是歌词
      if (/^\[(ti|ar|al|by|offset|length|re|ve|encoding|kana)\s*:/i.test(line)) continue;
      lines.push({ start: -1, value: line });
      continue;
    }
    const text = line.replace(re, "").trim();
    if (!text) continue;
    for (const m of matches) {
      const mm = Number(m[1]) || 0;
      const ss = Number(m[2]) || 0;
      let frac = m[3] ?? "0";
      while (frac.length < 3) frac += "0";
      const start = (mm * 60 + ss) * 1000 + (Number(frac.slice(0, 3)) || 0);
      lines.push({ start, value: text });
    }
  }
  if (!lines.length) {
    return '[{"lang":"xxx","line":[{"start":0,"value":" "}],"synced":false}]';
  }
  return JSON.stringify([{ lang: "xxx", line: lines, synced: lines.some((l) => l.start >= 0) }]);
}

function songObj(
  s: SongLike,
  aID: string,
  arID: string,
  starred: boolean,
  nowStr: string,
): Record<string, unknown> {
  const meta = cleanSongMeta(s);
  // Go 把 0 秒当 1 秒，避免客户端拿 duration=0 判定为损坏文件
  const dur = s.dur > 0 ? s.dur : 1;

  return {
    playCount: 0,
    playDate: ZERO_TIME,
    rating: 0,
    starred,
    starredAt: starred ? nowStr : ZERO_TIME,
    bookmarkPosition: 0,
    id: s.id,
    path: s.path,
    title: meta.title,
    album: meta.album,
    artistId: arID,
    artist: meta.artist,
    albumArtistId: genID(primaryArtist(meta.albumArtist)),
    albumArtist: meta.albumArtist,
    albumId: aID,
    coverArt: aID,
    hasCoverArt: true,
    trackNumber: Math.max(1, s.track_number),
    discNumber: Math.max(1, s.disc_number),
    year: s.year,
    date: safeSongDate(s.year),
    originalYear: 0,
    releaseYear: 0,
    size: s.file_size,
    suffix: meta.suffix,
    duration: dur + 0.001,
    bitRate: s.bitrate,
    channels: s.channels,
    genre: s.genre,
    genres: [],
    fullText: ` ${meta.title} ${meta.album} ${meta.artist}`,
    orderTitle: meta.title,
    orderAlbumName: meta.album,
    orderArtistName: meta.artist,
    orderAlbumArtistName: meta.albumArtist,
    compilation: false,
    // 真实歌词：LRC → Navidrome lyrics JSON（无歌词时回退占位）
    lyrics: navidromeLyrics(s.lyrics),
    rgAlbumGain: -6.4,
    rgAlbumPeak: 0.810242,
    rgTrackGain: -6.4,
    rgTrackPeak: 0.810242,
    createdAt: nowStr,
    updatedAt: nowStr,
  };
}

// ==================== 歌单 ====================

async function handlePlaylistRoot(
  req: Request,
  env: Env,
  url: URL,
  user: string,
): Promise<Response> {
  if (req.method === "GET") return await getPlaylists(env, url, user);

  if (req.method === "POST") {
    const body = await readJsonObject(req);
    if (!body) return json({ error: "bad request" }, 400);
    const name = typeof body.name === "string" ? body.name : "";
    const comment = typeof body.comment === "string" ? body.comment : "";
    const isPublic = body.public === true;
    const id = shortId("pl");
    try {
      await createPlaylist(env, name, comment, user, isPublic, id);
    } catch (e) {
      return json({ error: String((e as Error)?.message ?? e) }, 500);
    }
    return json({ id });
  }

  return new Response(null, { status: 405 });
}

async function handlePlaylistSub(
  req: Request,
  env: Env,
  url: URL,
  sub: string,
  user: string,
): Promise<Response> {
  const parts = sub.split("/");
  if (parts.length < 2) return json({});
  const id = parts[1];

  if (parts.length === 2) {
    if (req.method === "GET") return await getPlaylistDetail(env, id);
    if (req.method === "DELETE") {
      const pl = await getPlaylist(env, id);
      if (!pl) return json({ error: "not found" }, 404);
      const role = await getUserRole(env, user);
      if (role !== "admin" && pl.owner !== user) return json({ error: "forbidden" }, 403);
      await deletePlaylist(env, id);
      return json({});
    }
    if (req.method === "PUT") {
      const body = await readJsonObject(req);
      if (!body) return json({ error: "bad request" }, 400);
      const name = typeof body.name === "string" ? body.name : "";
      const comment = typeof body.comment === "string" ? body.comment : "";
      const isPublic = body.public === true;
      // 逐条 UPDATE 而不是一条动态 SQL：字段缺省时 Go 也会把 comment/public 写成零值
      if (name !== "") {
        await env.DB.prepare("UPDATE playlists SET name=? WHERE id=?").bind(name, id).run();
      }
      await env.DB.prepare("UPDATE playlists SET comment=? WHERE id=?").bind(comment, id).run();
      await env.DB.prepare("UPDATE playlists SET public=? WHERE id=?").bind(isPublic ? 1 : 0, id).run();
      return json({});
    }
    return new Response(null, { status: 405 });
  }

  if (parts.length === 3 && parts[2] === "tracks") {
    if (req.method === "GET") return await getPlaylistTracks(env, url, id);

    if (req.method === "POST") {
      const body = await readJsonObject(req);
      if (!body) return json({ error: "bad request" }, 400);
      let songIDs: string[] = [];
      if (Array.isArray(body.ids)) songIDs = strArray(body.ids);
      else if (typeof body.ids === "string") songIDs = body.ids.split(",");
      if (songIDs.length > 0) {
        try {
          await addSongsToPlaylist(env, id, songIDs);
        } catch {
          return json({ error: "add failed" }, 500);
        }
      }
      return json({});
    }

    if (req.method === "DELETE") {
      // Navidrome 传的是歌单内的 1-based 序号，?id=1&id=2
      const songs = await getPlaylistSongs(env, id);
      const toRemove: string[] = [];
      for (const raw of url.searchParams.getAll("id")) {
        const idx = atoiOrNaN(raw);
        if (!Number.isNaN(idx) && idx > 0 && idx <= songs.length) toRemove.push(songs[idx - 1].id);
      }
      if (toRemove.length > 0) await removeSongsFromPlaylist(env, id, toRemove);
      return json({});
    }
    return new Response(null, { status: 405 });
  }

  return json({});
}

async function getPlaylists(env: Env, url: URL, user: string): Promise<Response> {
  const role = await getUserRole(env, user);
  // listPlaylists 内部已经按 admin / 自己的 / public 过滤，等价于 Go 里的那段判断
  const pls = await listPlaylists(env, user, role);
  const nowStr = nowRFC3339();

  const out: Record<string, unknown>[] = [];
  for (const p of pls) {
    const songs = await getPlaylistSongs(env, p.id);
    let size = 0;
    let dur = 0;
    for (const s of songs) {
      size += s.file_size;
      dur += s.dur;
    }
    out.push(playlistObj(p, size, dur, songs.length, nowStr));
  }
  const total = out.length;
  return json(paginate(out, url), 200, { "x-total-count": String(total) });
}

async function getPlaylistDetail(env: Env, id: string): Promise<Response> {
  const p = await getPlaylist(env, id);
  if (!p) return json({});
  const songs = await getPlaylistSongs(env, id);
  let size = 0;
  let dur = 0;
  for (const s of songs) {
    size += s.file_size;
    dur += s.dur;
  }
  return json(playlistObj(p, size, dur, songs.length, nowRFC3339()));
}

function playlistObj(
  p: { id: string; name: string; owner: string; public: number },
  size: number,
  dur: number,
  songCount: number,
  nowStr: string,
): Record<string, unknown> {
  return {
    id: p.id,
    name: p.name,
    comment: "",
    duration: dur + 0.001,
    size,
    songCount,
    ownerName: p.owner,
    ownerId: genID(p.owner),
    public: p.public === 1,
    path: "",
    sync: false,
    createdAt: nowStr,
    updatedAt: nowStr,
    rules: [],
    evaluatedAt: ZERO_TIME,
  };
}

async function getPlaylistTracks(env: Env, url: URL, id: string): Promise<Response> {
  const songs = await getPlaylistSongs(env, id);
  const nowStr = nowRFC3339();
  const starredMap = await starredSongIDs(env);

  const out: Record<string, unknown>[] = [];
  songs.forEach((s, idx) => {
    const meta = cleanSongMeta(s);
    const obj = songObj(s, genID(`${meta.album}|${meta.artist}`), genID(primaryArtist(meta.artist)), starredMap.has(s.id), nowStr);
    // 歌单条目要带行内 id，客户端靠 playlistEntryId 做拖拽排序 / 删除
    obj.id = s.id;
    obj.mediaFileId = s.id;
    obj.playlistEntryId = String(idx + 1);
    obj.playlistId = id;
    out.push(obj);
  });

  const total = out.length;
  return json(paginate(out, url), 200, { "x-total-count": String(total) });
}

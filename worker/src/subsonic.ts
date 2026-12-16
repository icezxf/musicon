/**
 * Subsonic / OpenSubsonic API —— 端口自 internal/subsonic/subsonic.go（唯一的移植源）。
 *
 * 与 Go 版的对应关系：
 *  - route()                 → handleSubsonic()（去掉 /rest 前缀和 .view 后缀、POST 表单并入参数）
 *  - writeResp/stripAt/toXML → writeResp/stripAt/writeXML（JSON 与 XML 双格式，@ 前缀即 XML 属性）
 *  - auth.VerifySubsonic     → verifySubsonic()
 *  - albumID/artistID        → 依赖自实现的 MD5（Workers 的 WebCrypto 不支持 MD5）
 *  - serveThumb/serveLocalCover → r2Cover()（封面已在 R2 里预生成 96/、500/、原图，不再实时缩放）
 *
 * 只读消费 db.ts / lx.ts / alist.ts 的既有 helper，不引入任何依赖。
 */

import { alistClient } from "./alist";
import { storageFor } from "./storage";
import * as DB from "./db";
import { lxGetSongURL, lxSingerDetail, ncmClient } from "./lx";
import { ncmArtistDetailByName } from "./ncm-direct";
import type { Settings } from "./settings";
import type { Env, PlaylistRow, SongRow } from "./types";
import { fetchT, num, shortId } from "./util";

type Obj = Record<string, unknown>;

/** Go 版里到处硬编码的固定时间戳，保持字面一致 */
const CREATED = "2024-01-01T00:00:00.000Z";
const STARRED_AT = "2024-01-01T00:00:00Z";

// ==================== MD5（Workers 的 crypto.subtle 不支持 MD5） ====================

// RFC 1321 的轮转表与常量表
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5,
  9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6,
  10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function md5Bytes(s: string): Uint8Array {
  const msg = new TextEncoder().encode(s);
  // 补位：0x80 + 若干 0 + 64 位小端长度，总长对齐 64 字节
  const total = Math.ceil((msg.length + 9) / 64) * 64;
  const buf = new ArrayBuffer(total);
  const bytes = new Uint8Array(buf);
  bytes.set(msg);
  bytes[msg.length] = 0x80;
  const dv = new DataView(buf);
  const bitLen = msg.length * 8;
  dv.setUint32(total - 8, bitLen >>> 0, true);
  dv.setUint32(total - 4, Math.floor(bitLen / 4294967296), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const m = new Uint32Array(16);

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) m[i] = dv.getUint32(off + i * 4, true);
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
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
      b = (b + rotl32((a + f + MD5_K[i] + m[g]) >>> 0, MD5_S[i])) >>> 0;
      a = tmp;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true);
  odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true);
  odv.setUint32(12, d0, true);
  return out;
}

function bytesToHex(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

/** = Go 的 fmt.Sprintf("%x", md5.Sum(...)) */
function md5Hex(s: string): string {
  return bytesToHex(md5Bytes(s));
}

/** = Go 的 hex.EncodeToString(h[:8])，用于 al-/ar- 前缀 ID */
function md5Hex8(s: string): string {
  return bytesToHex(md5Bytes(s).subarray(0, 8));
}

function hexToBytes(h: string): Uint8Array | null {
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) return null;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** 常量时间比较，语义同 Go 的 subtle.ConstantTimeCompare（长度不同必然 false） */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

// ==================== 请求上下文 ====================

interface Ctx {
  req: Request;
  env: Env;
  S: Settings;
  waitUntil?: (p: Promise<unknown>) => void;
  /** 等价 Go 的 r.FormValue：POST 表单值优先，其次 query */
  q1: (k: string) => string;
  /** 等价 Go 的 r.Form[k]：表单多值 + query 多值 */
  qAll: (k: string) => string[];
}

/**
 * 把 POST body 解析成 key → 多值。Go 版在 route() 开头 ParseForm 并把 PostForm 覆盖进 query，
 * 这里保留"表单优先"的语义；解析失败视作没传参数（Go 版同样忽略 ParseForm 的错误）。
 */
async function readForm(req: Request): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const add = (k: string, v: string) => {
    (out[k] ||= []).push(v);
  };
  const ct = (req.headers.get("content-type") || "").toLowerCase();
  try {
    if (ct.includes("multipart/form-data")) {
      const fd = await req.formData();
      fd.forEach((v, k) => {
        if (typeof v === "string") add(k, v);
      });
    } else if (ct.includes("json")) {
      const j = (await req.json()) as Record<string, unknown> | null;
      for (const [k, v] of Object.entries(j ?? {})) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") add(k, String(v));
        else if (Array.isArray(v)) for (const x of v) if (typeof x === "string") add(k, x);
      }
    } else {
      const text = await req.text();
      if (text) new URLSearchParams(text).forEach((v, k) => add(k, v));
    }
  } catch {
    /* 体不可读/格式不对：当没传参 */
  }
  return out;
}

function cmpStr(a: string, b: string): number {
  // Go 的字符串比较是字节（等价码点）序，localeCompare 在中文上不同，别用
  return a < b ? -1 : a > b ? 1 : 0;
}

function shuffle<T>(a: T[]): void {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
}

// ==================== 序列化（JSON / XML 双格式） ====================

function wantsJSON(ctx: Ctx): boolean {
  const f = ctx.q1("f").toLowerCase();
  if (f === "json") return true;
  if (f === "xml") return false;
  const accept = (ctx.req.headers.get("accept") || "").toLowerCase();
  return accept.includes("json") && !accept.includes("xml");
}

/** JSON 里 @ 前缀的键是 XML 属性，去掉前缀；#text 变成 value */
function stripAt(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripAt);
  if (v && typeof v === "object") {
    const out: Obj = {};
    for (const [k, val] of Object.entries(v as Obj)) {
      if (k === "#text") out["value"] = stripAt(val);
      else out[k.startsWith("@") ? k.slice(1) : k] = stripAt(val);
    }
    return out;
  }
  return v;
}

function isPrimitive(v: unknown): boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function writeXML(parts: string[], name: string, v: unknown): void {
  if (Array.isArray(v)) {
    // Go 版：空数组写成自闭合单标签，否则同名重复
    if (v.length === 0) parts.push(`<${name}/>`);
    else for (const item of v) writeXML(parts, name, item);
    return;
  }
  if (v && typeof v === "object") {
    const m = v as Obj;
    const keys = Object.keys(m);
    if (keys.length === 1 && "#text" in m) {
      parts.push(`<${name}>${esc(String(m["#text"] ?? ""))}</${name}>`);
      return;
    }
    let open = `<${name}`;
    const childKeys: string[] = [];
    for (const k of keys) {
      if (k.startsWith("@") && isPrimitive(m[k])) open += ` ${k.slice(1)}="${esc(String(m[k]))}"`;
      else if (k !== "#text") childKeys.push(k);
    }
    const text = "#text" in m ? esc(String(m["#text"] ?? "")) : "";
    if (childKeys.length === 0 && text === "") {
      parts.push(`${open}/>`);
      return;
    }
    parts.push(`${open}>`);
    if (text) parts.push(text);
    for (const k of childKeys) writeXML(parts, k, m[k]);
    parts.push(`</${name}>`);
    return;
  }
  if (v === null || v === undefined) {
    parts.push(`<${name}/>`);
    return;
  }
  parts.push(`<${name}>${esc(String(v))}</${name}>`);
}

function toXML(name: string, v: unknown): string {
  const parts = [`<?xml version="1.0" encoding="UTF-8"?>\n`];
  writeXML(parts, name, v);
  return parts.join("");
}

function render(ctx: Ctx, resp: Obj): Response {
  const headers: Record<string, string> = { "access-control-allow-origin": "*" };
  if (wantsJSON(ctx)) {
    return new Response(JSON.stringify({ "subsonic-response": stripAt(resp) }), {
      headers: { ...headers, "content-type": "application/json; charset=utf-8" },
    });
  }
  return new Response(toXML("subsonic-response", resp), {
    headers: { ...headers, "content-type": "application/xml; charset=utf-8" },
  });
}

function writeResp(ctx: Ctx, status: string, code: number, msg: string, body: Obj = {}): Response {
  const resp: Obj = {
    "@xmlns": "http://subsonic.org/restapi",
    "@status": status,
    "@version": "1.16.1",
    // 客户端(音流等)会按 type/serverVersion 判断服务器类型，显示成未知类型会直接"连不上"。
    // 我们实现的接口兼容 Navidrome，这里按 Navidrome 上报（与 Go 版故意的差异）。
    "@type": "navidrome",
    "@serverVersion": "0.58.0",
    "@openSubsonic": true,
  };
  if (msg) resp["error"] = { "@code": code, "@message": msg };
  Object.assign(resp, body);
  return render(ctx, resp);
}

function writeOK(ctx: Ctx, body: Obj = {}): Response {
  return writeResp(ctx, "ok", 0, "", body);
}

function writeErr(ctx: Ctx, code: number, msg: string): Response {
  return writeResp(ctx, "failed", code, msg);
}

// ==================== 鉴权 ====================

const passCache = new Map<string, { pass: string; at: number }>();

async function verifySubsonic(env: Env, u: string, p: string, t: string, s: string): Promise<boolean> {
  if (!u) return false;
  let stored: string | null = null;
  const c = passCache.get(u);
  if (c && Date.now() - c.at < 20_000) stored = c.pass;
  if (stored === null) {
    const row = await env.DB.prepare("SELECT password FROM subsonic_users WHERE username=? AND enabled=1")
      .bind(u)
      .first<{ password: string }>();
    if (!row) return false;
    stored = row.password ?? "";
    passCache.set(u, { pass: stored, at: Date.now() });
  }

  // 方式 1：明文 p=（支持 enc: 十六进制）
  if (p) {
    let plain: Uint8Array = new TextEncoder().encode(p);
    if (p.startsWith("enc:")) {
      const dec = hexToBytes(p.slice(4));
      if (dec) plain = dec;
    }
    return sameBytes(plain, new TextEncoder().encode(stored));
  }
  // 方式 2：t = md5(password + salt)
  if (t && s) return sameBytes(new TextEncoder().encode(md5Hex(stored + s)), new TextEncoder().encode(t));
  return false;
}

// ==================== 通用数据访问 ====================

/** 对齐 Go 的 visibleSongs：admin 全量，其余按 user_sources 过滤 */
async function visibleSongs(env: Env, user: string): Promise<SongRow[]> {
  const role = await DB.getUserRole(env, user);
  return await DB.listSongs(env, user, role);
}

async function favIDs(env: Env, user: string, kind: string): Promise<Set<string>> {
  const r = await env.DB.prepare("SELECT item_id FROM user_favorites WHERE username=? AND kind=?")
    .bind(user, kind)
    .all<{ item_id: string }>();
  return new Set((r.results || []).map((x) => x.item_id));
}

async function starredSongIDs(env: Env): Promise<Set<string>> {
  const r = await env.DB.prepare("SELECT id FROM songs WHERE starred = 1").all<{ id: string }>();
  return new Set((r.results || []).map((x) => x.id));
}

// ==================== splitArtists / ID ====================

// 与 Go 版 splitArtistRe 同样的分隔符集合
const SPLIT_ARTIST_RE = /[、,，&＆;；]|\s+feat\.?\s+|\s+ft\.?\s+|\s+vs\.?\s+|\s*\/\s*/;

function splitArtists(s: string): string[] {
  if (!s) return [];
  const parts = s.split(SPLIT_ARTIST_RE);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of parts) {
    const p = raw.trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out.length ? out : [s];
}

function artistID(name: string): string {
  if (!name) return "";
  return "ar-" + md5Hex8(name);
}

function albumID(name: string, artist: string): string {
  if (!name) return "";
  return "al-" + md5Hex8(name + "|" + artist);
}

/** 专辑收藏的键：既有 al-xxx 形态，也有全量 md5（Navidrome 用过 8 位/32 位 md5） */
function albumFavKeys(album: string, artist: string): string[] {
  const id = albumID(album, artist);
  const full = md5Hex(album + "|" + artist);
  const clean = id.replace(/^al-/, "");
  return [id, clean, full].filter((x) => x !== "");
}

function artistFavKeys(name: string): string[] {
  const id = artistID(name);
  const full = md5Hex(name);
  const clean = id.replace(/^ar-/, "");
  return [id, clean, full].filter((x) => x !== "");
}

// ==================== 对象映射 ====================

function contentTypeForFmt(fmtName: string): string {
  switch ((fmtName || "").toLowerCase()) {
    case "flac":
      return "audio/flac";
    case "m4a":
    case "aac":
      return "audio/mp4";
    case "ogg":
      return "audio/ogg";
    case "opus":
      return "audio/opus";
    case "wav":
      return "audio/wav";
    default:
      return "audio/mpeg";
  }
}

function albumToMap(name: string, artist: string, songCount: number, duration: number): Obj {
  const id = albumID(name, artist);
  return {
    "@id": id,
    "@name": name,
    "@artist": artist,
    "@artistId": artistID(artist),
    "@albumArtist": artist,
    "@coverArt": id,
    "@songCount": songCount,
    "@duration": duration,
    "@created": CREATED,
  };
}

function songToMap(s: SongRow): Obj {
  let suffix = (s.fmt || "").toLowerCase();
  if (suffix === "virtual") suffix = "mp3";
  const aID = albumID(s.album, s.artist);
  const arID = artistID(s.artist);
  const coverArt = s.cover_path ? s.id : aID;
  const track = s.track_number > 0 ? s.track_number : 1;
  const disc = s.disc_number > 0 ? s.disc_number : 1;
  return {
    "@id": s.id,
    "@parent": aID,
    "@isDir": false,
    "@title": s.title,
    "@album": s.album,
    "@artist": s.artist,
    "@albumArtist": s.album_artist,
    "@displayArtist": s.artist,
    "@displayAlbumArtist": s.album_artist,
    "@track": track,
    "@discNumber": disc,
    "@year": s.year,
    "@genre": s.genre,
    "@coverArt": coverArt,
    "@size": s.file_size,
    "@contentType": contentTypeForFmt(s.fmt),
    "@suffix": suffix,
    "@duration": s.dur,
    "@bitRate": s.bitrate,
    "@path": s.path,
    "@albumId": aID,
    "@artistId": arID,
    "@type": "music",
    "@created": CREATED,
    "@isVideo": false,
    "@samplingRate": s.sample_rate,
    "@channelCount": s.channels,
    "@composer": s.composer,
    "@isrc": s.isrc,
  };
}

function playlistObj(p: PlaylistRow, songCount: number, duration: number, coverArt: string): Obj {
  return {
    "@id": p.id,
    "@name": p.name,
    "@owner": p.owner,
    "@public": p.public === 1,
    "@songCount": songCount,
    "@duration": duration,
    "@coverArt": coverArt,
    "@created": CREATED,
    "@changed": CREATED,
  };
}

// ==================== 封面（R2） ====================

function coverSize(v: string): number {
  const n = num(v);
  return n > 0 && n <= 2000 ? n : 0;
}

function coverTypeOf(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "png") return "image/png";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  return "image/jpeg";
}

/** 音频 stream/download 走这里：只 302 到直链，Worker 不碰音频字节流 */
function redirect(url: string, cache = "no-store"): Response {
  return new Response(null, { status: 302, headers: { location: url, "cache-control": cache } });
}

function notFound(what = "not found"): Response {
  return new Response(what, { status: 404, headers: { "access-control-allow-origin": "*" } });
}

/**
 * R2 里存的是 <sha1>.jpg / 96/<sha1>.jpg / 500/<sha1>.jpg，
 * key 只取 cover_path 的文件名部分（Go 版是读本地文件 + 实时缩放，Workers 里改为预生成尺寸）。
 */
async function r2Cover(env: Env, coverPath: string, size: number): Promise<Response | null> {
  const base = (coverPath.split("/").pop() ?? "").trim();
  if (!base) return null;
  const order =
    size > 0
      ? size <= 96
        ? ["96", "", "500"]
        : size <= 500
          ? ["500", "", "96"]
          : ["", "500", "96"]
      : ["", "500", "96"];
  for (const prefix of order) {
    const key = prefix ? `${prefix}/${base}` : base;
    const obj = await env.COVERS.get(key);
    if (!obj) continue;
    return new Response(obj.body, {
      headers: {
        "content-type": obj.httpMetadata?.contentType || coverTypeOf(base),
        "cache-control": "public, max-age=2592000",
        etag: obj.httpEtag,
      },
    });
  }
  return null;
}

/** 单首歌的封面：本地封面优先，退而用 cover_art 里的外链（虚拟歌） */
async function coverOf(ctx: Ctx, s: SongRow, size: number): Promise<Response | null> {
  if (s.cover_path) {
    const r = await r2Cover(ctx.env, s.cover_path, size);
    if (r) return r;
  }
  if (s.cover_art && /^https?:\/\//i.test(s.cover_art)) return redirect(s.cover_art, "public, max-age=86400");
  return null;
}

/** 同 Go 的 proxyImage：带网易云 referer 取歌手上传的头像 */
async function proxyImage(raw: string): Promise<Response | null> {
  // SSRF 防护：只允许网易云图片 CDN
  let u: URL;
  try {
    u = new URL(raw);
    if (u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase();
    if (!/(^|\.)music\.126\.net$/.test(host)) return null;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
  } catch {
    return null;
  }
  try {
    const resp = await fetchT(
      u.toString(),
      { headers: { referer: "https://music.163.com/", "user-agent": "Mozilla/5.0" } },
      15000,
    );
    if (!resp.ok) return null;
    const ct = resp.headers.get("content-type") || "";
    if (!ct.startsWith("image/")) return null;
    const body = await resp.arrayBuffer();
    if (body.byteLength > 10 * 1024 * 1024) return null;
    return new Response(body, { headers: { "content-type": ct, "cache-control": "public, max-age=86400" } });
  } catch {
    return null;
  }
}

/** 兼容 8 位 ar-、32 位 md5 和原始中文名（同 Go 的 resolveArtistName） */
async function resolveArtistName(ctx: Ctx, id: string, user: string): Promise<string> {
  if (!id) return "";
  const cleanID = id.replace(/^ar-/, "");
  const songs = await visibleSongs(ctx.env, user);
  for (const s of songs) {
    for (const name of splitArtists(s.artist)) {
      if (artistID(name) === id || md5Hex(name) === cleanID || name === id || name === cleanID) return name;
    }
  }
  return id;
}

/** 歌手头像：NCM → 洛雪 → 该歌手第一首有封面的歌 → 404（Go 版兜底是 1x1 默认图） */
async function artistCover(ctx: Ctx, user: string, idRaw: string, size: number): Promise<Response> {
  const wantName = ctx.q1("artist_name");
  const name = wantName || (await resolveArtistName(ctx, idRaw, user));

  if (name && name !== idRaw) {
    // 1) 刮削缓存里的头像（最快、最可靠）
    try {
      const cached = await DB.loadArtist(ctx.env, name);
      if (cached?.pic) {
        const r = await proxyImage(cached.pic);
        if (r) return r;
      }
    } catch { /* 缓存不可用 */ }
    // 2) 按需 weapi 取网易云头像并写缓存
    try {
      const d = await ncmArtistDetailByName(name);
      if (d.pic || d.bio) await DB.saveArtist(ctx.env, name, d.pic, d.bio, "wy-weapi");
      if (d.pic) {
        const r = await proxyImage(d.pic);
        if (r) return r;
      }
    } catch { /* 继续回落 */ }
    try {
      const d = await ncmClient(ctx.env, ctx.S).getArtistDetail(name);
      if (d.pic) {
        const r = await proxyImage(d.pic);
        if (r) return r;
      }
    } catch {
      /* NCM 不可用就换洛雪 */
    }
    try {
      const d = await lxSingerDetail(ctx.env, ctx.S, name);
      if (d.pic) {
        const r = await proxyImage(d.pic);
        if (r) return r;
      }
    } catch {
      /* 都拿不到就回落到歌曲封面 */
    }
  }

  const cleanID = idRaw.replace(/^ar-/, "");
  const songs = await visibleSongs(ctx.env, user);
  for (const s of songs) {
    const matched = splitArtists(s.artist).some(
      (n) => artistID(n) === idRaw || md5Hex(n) === cleanID || n === idRaw || n === cleanID,
    );
    if (!matched) continue;
    const r = await coverOf(ctx, s, size);
    if (r) return r;
  }
  return notFound("cover not found");
}

async function getCoverArt(ctx: Ctx): Promise<Response> {
  const rawID = ctx.q1("id");
  let id = rawID;
  let typ = ctx.q1("type");
  // 客户端前缀
  if (id.startsWith("mf-")) {
    id = id.slice(3);
    typ = "song";
  } else if (id.startsWith("al-")) {
    id = id.slice(3);
    typ = "album";
  } else if (id.startsWith("ar-")) {
    id = id.slice(3);
    typ = "artist";
  }
  const size = coverSize(ctx.q1("size"));
  // 图片接口免鉴权：不采信 u 参数冒充任意用户。封面缩略图与网页 /api/covers 一样
  // 是公开资源，这里直接用全量歌曲列表按 id 找封面，避免借 u=admin 扩大可见范围。
  const songs = await DB.listSongs(ctx.env, "", "admin");

  if (typ === "song") {
    for (const s of songs) {
      if (s.id !== id) continue;
      const r = await coverOf(ctx, s, size);
      if (r) return r;
      // 自身没封面就找同专辑的
      const aID = albumID(s.album, s.artist);
      for (const s2 of songs) {
        if (albumID(s2.album, s2.artist) !== aID) continue;
        const r2 = await coverOf(ctx, s2, size);
        if (r2) return r2;
      }
    }
  }

  if (typ === "album") {
    for (const s of songs) {
      const album = (s.album || "").trim() || "未知专辑";
      const artist = (s.artist || "").trim() || "未知歌手";
      if (albumID(album, artist) === "al-" + id || md5Hex(album + "|" + artist) === id) {
        const r = await coverOf(ctx, s, size);
        if (r) return r;
      }
    }
  }

  if (typ === "artist") return await artistCover(ctx, "admin", id, size);

  // 兼容旧逻辑：id 可能是歌曲 id / al- / 专辑 md5
  for (const s of songs) {
    if (
      s.id === rawID ||
      albumID(s.album, s.artist) === rawID ||
      md5Hex(s.album + "|" + s.artist) === rawID
    ) {
      const r = await coverOf(ctx, s, size);
      if (r) return r;
    }
  }

  // 歌手头像：客户端可能拿 artist 的 coverArt（32位 md5）来调 getCoverArt
  if (/^[0-9a-f]{32}$/i.test(id)) {
    const r = await artistCover(ctx, "admin", "ar-" + id, size);
    if (r.status !== 404) return r;
  }
  return notFound("cover not found");
}

async function getArtistImage(ctx: Ctx): Promise<Response> {
  const id = ctx.q1("id");
  const size = coverSize(ctx.q1("size"));
  return await artistCover(ctx, ctx.q1("u"), id, size);
}

// ==================== 音乐库 ====================

function firstLetterOf(artist: string): string {
  const ch = Array.from(artist)[0];
  if (!ch) return "#";
  const up = ch.toUpperCase();
  return up.length === 1 && up >= "A" && up <= "Z" ? up : "#";
}

function buildArtistGroups(songs: SongRow[], favArtists: Set<string>): Obj[] {
  const artistAlbums = new Map<string, Set<string>>();
  const artistSongCount = new Map<string, number>();

  for (const s of songs) {
    for (const name of splitArtists(s.artist)) {
      let albums = artistAlbums.get(name);
      if (!albums) {
        albums = new Set<string>();
        artistAlbums.set(name, albums);
      }
      if (s.album) albums.add(s.album);
      artistSongCount.set(name, (artistSongCount.get(name) ?? 0) + 1);
    }
  }

  const groups = new Map<string, Obj[]>();
  for (const [artist, albums] of artistAlbums) {
    const first = firstLetterOf(artist);
    const id = artistID(artist);
    const isFav = artistFavKeys(artist).some((k) => favArtists.has(k));
    const item: Obj = {
      "@id": id,
      "@name": artist,
      "@albumCount": albums.size,
      "@songCount": artistSongCount.get(artist) ?? 0,
      "@coverArt": id,
    };
    if (isFav) item["@starred"] = STARRED_AT;
    const g = groups.get(first);
    if (g) g.push(item);
    else groups.set(first, [item]);
  }

  const out: Obj[] = [];
  for (const k of [...groups.keys()].sort(cmpStr)) {
    const list = groups.get(k) ?? [];
    list.sort((a, b) => cmpStr(String(a["@name"]), String(b["@name"])));
    out.push({ "@name": k, artist: list });
  }
  return out;
}

async function getArtists(ctx: Ctx, user: string): Promise<Response> {
  const favArtists = await favIDs(ctx.env, user, "artist");
  const indexes = buildArtistGroups(await visibleSongs(ctx.env, user), favArtists);
  return writeOK(ctx, {
    artists: { "@ignoredArticles": "The El La Los Las Le Les", index: indexes },
  });
}

async function getIndexes(ctx: Ctx, user: string): Promise<Response> {
  const favArtists = await favIDs(ctx.env, user, "artist");
  const indexes = buildArtistGroups(await visibleSongs(ctx.env, user), favArtists);
  return writeOK(ctx, {
    indexes: {
      "@ignoredArticles": "The El La Los Las Le Les",
      "@lastModified": String(Date.now()),
      index: indexes,
    },
  });
}

async function getMusicFolders(ctx: Ctx): Promise<Response> {
  return writeOK(ctx, {
    musicFolders: { musicFolder: [{ "@id": "1", "@name": "Music" }] },
  });
}

async function getArtist(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("id");
  const songs = await visibleSongs(ctx.env, user);
  const albums = new Map<string, { name: string; artist: string; count: number; dur: number }>();
  let artistName = "";
  for (const s of songs) {
    const hit = splitArtists(s.artist).find((n) => artistID(n) === id);
    if (!hit) continue;
    artistName = hit;
    const k = s.album + "|" + s.artist;
    let a = albums.get(k);
    if (!a) {
      a = { name: s.album, artist: s.artist, count: 0, dur: 0 };
      albums.set(k, a);
    }
    a.count++;
    a.dur += s.dur;
  }
  if (!artistName) return writeErr(ctx, 70, "Artist not found");

  const albumList: Obj[] = [];
  for (const a of albums.values()) {
    const aid = albumID(a.name, a.artist);
    albumList.push({
      "@id": aid,
      "@name": a.name,
      "@coverArt": aid,
      "@songCount": a.count,
      "@created": CREATED,
      "@duration": a.dur,
      "@artist": a.artist,
      "@artistId": id,
    });
  }
  return writeOK(ctx, {
    artist: {
      "@id": id,
      "@name": artistName,
      "@coverArt": id,
      "@albumCount": albumList.length,
      album: albumList,
    },
  });
}

async function getMusicDirectory(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("id");
  const songs = await visibleSongs(ctx.env, user);
  let dirName = "";
  let parent = "1";
  const children: Obj[] = [];

  if (id === "" || id === "1") {
    const seen = new Set<string>();
    for (const s of songs) {
      for (const n of splitArtists(s.artist)) {
        const aid = artistID(n);
        if (seen.has(aid)) continue;
        seen.add(aid);
        children.push({
          "@id": aid,
          "@parent": "1",
          "@isDir": true,
          "@title": n,
          "@name": n,
          "@artist": n,
          "@coverArt": aid,
          "@created": CREATED,
        });
      }
    }
    dirName = "Music";
    parent = "";
    children.sort((a, b) => cmpStr(String(a["@title"]), String(b["@title"])));
  } else if (id.startsWith("ar-")) {
    const albumMap = new Map<string, Obj>();
    let artistName = "";
    for (const s of songs) {
      const hit = splitArtists(s.artist).find((n) => artistID(n) === id);
      if (!hit) continue;
      artistName = hit;
      const aID = albumID(s.album, s.artist);
      if (!albumMap.has(aID)) {
        albumMap.set(aID, {
          "@id": aID,
          "@parent": id,
          "@isDir": true,
          "@title": s.album,
          "@artist": s.artist,
          "@coverArt": aID,
          "@created": CREATED,
        });
      }
    }
    if (!artistName) return writeErr(ctx, 70, "Artist not found");
    dirName = artistName;
    for (const a of albumMap.values()) children.push(a);
    children.sort((a, b) => cmpStr(String(a["@title"]), String(b["@title"])));
  } else if (id.startsWith("al-")) {
    for (const s of songs) {
      if (albumID(s.album, s.artist) !== id) continue;
      if (!dirName) {
        dirName = s.album;
        parent = artistID(s.artist);
      }
      children.push(songToMap(s));
    }
    if (!dirName) return writeErr(ctx, 70, "Album not found");
    children.sort((a, b) => {
      const ti = num(String(a["@track"] ?? 0));
      const tj = num(String(b["@track"] ?? 0));
      if (ti !== tj) return ti - tj;
      return cmpStr(String(a["@title"]), String(b["@title"]));
    });
  } else {
    return writeErr(ctx, 70, "Directory not found");
  }

  const dir: Obj = { "@id": id, "@name": dirName, "@isDir": true, child: children };
  if (parent) dir["@parent"] = parent;
  return writeOK(ctx, { directory: dir });
}

interface AlbumAgg {
  name: string;
  artist: string;
  count: number;
  dur: number;
}

function aggregateAlbums(songs: SongRow[], skipEmpty: boolean): AlbumAgg[] {
  const m = new Map<string, AlbumAgg>();
  for (const s of songs) {
    if (skipEmpty && !s.album) continue;
    const k = s.album + "|" + s.artist;
    let a = m.get(k);
    if (!a) {
      a = { name: s.album, artist: s.artist, count: 0, dur: 0 };
      m.set(k, a);
    }
    a.count++;
    a.dur += s.dur;
  }
  return [...m.values()];
}

/** Go 版的 offset/size 切片逻辑，size<=0 时默认 500 */
function paginate<T>(list: T[], offsetRaw: string, sizeRaw: string): T[] {
  let offset = num(offsetRaw);
  let size = num(sizeRaw);
  if (size <= 0) size = 500;
  if (offset < 0) offset = 0;
  if (offset > list.length) offset = list.length;
  const end = Math.min(offset + size, list.length);
  return list.slice(offset, end);
}

async function getAlbumList(ctx: Ctx, user: string): Promise<Response> {
  const songs = await visibleSongs(ctx.env, user);
  const out: Obj[] = [];
  for (const a of aggregateAlbums(songs, true)) {
    const id = albumID(a.name, a.artist);
    out.push({
      "@id": id,
      "@parent": "1",
      "@isDir": true,
      "@title": a.name,
      "@album": a.name,
      "@artist": a.artist,
      "@coverArt": id,
      "@created": CREATED,
    });
  }
  out.sort((x, y) => cmpStr(String(x["@title"]), String(y["@title"])));
  return writeOK(ctx, {
    albumList: { album: paginate(out, ctx.q1("offset"), ctx.q1("size")) },
  });
}

async function getAlbumList2(ctx: Ctx, user: string): Promise<Response> {
  const songs = await visibleSongs(ctx.env, user);
  const out: Obj[] = aggregateAlbums(songs, true).map((a) => albumToMap(a.name, a.artist, a.count, a.dur));

  switch (ctx.q1("type").toLowerCase()) {
    case "random":
      shuffle(out);
      break;
    case "alphabeticalbyartist":
      out.sort((x, y) => {
        const ai = String(x["@artist"]);
        const aj = String(y["@artist"]);
        if (ai !== aj) return cmpStr(ai, aj);
        return cmpStr(String(x["@name"]), String(y["@name"]));
      });
      break;
    default:
      out.sort((x, y) => cmpStr(String(x["@name"]), String(y["@name"])));
  }
  return writeOK(ctx, {
    albumList2: { album: paginate(out, ctx.q1("offset"), ctx.q1("size")) },
  });
}

async function getAlbum(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("id");
  const songs = await visibleSongs(ctx.env, user);
  const albumSongs: SongRow[] = [];
  let albumName = "";
  let artistName = "";
  let totalDur = 0;
  for (const s of songs) {
    if (albumID(s.album, s.artist) !== id) continue;
    albumSongs.push(s);
    albumName = s.album;
    artistName = s.artist;
    totalDur += s.dur;
  }
  if (!albumName) return writeErr(ctx, 70, "Album not found");
  const out = albumSongs.map(songToMap);
  return writeOK(ctx, {
    album: {
      "@id": id,
      "@name": albumName,
      "@artist": artistName,
      "@artistId": artistID(artistName),
      "@albumArtist": artistName,
      "@coverArt": id,
      "@songCount": out.length,
      "@duration": totalDur,
      "@created": CREATED,
      song: out,
    },
  });
}

async function getSong(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("id");
  const s = await DB.getSong(ctx.env, stripMf(id));
  if (!s) return writeErr(ctx, 70, "Song not found");
  if (!(await DB.userCanSeeSong(ctx.env, user, s.id))) return writeErr(ctx, 50, "无权访问");
  return writeOK(ctx, { song: songToMap(s) });
}

async function getRandomSongs(ctx: Ctx, user: string): Promise<Response> {
  let songs = await visibleSongs(ctx.env, user);
  const genre = ctx.q1("genre");
  if (genre) {
    const g = genre.toLowerCase();
    songs = songs.filter((s) => (s.genre || "").toLowerCase() === g);
  }
  shuffle(songs);
  let size = 10;
  const n = num(ctx.q1("size"));
  if (n > 0) size = n;
  if (songs.length > size) songs = songs.slice(0, size);
  return writeOK(ctx, { randomSongs: { song: songs.map(songToMap) } });
}

async function getTopSongs(ctx: Ctx, user: string): Promise<Response> {
  const artist = ctx.q1("artist");
  let count = 50;
  const n = num(ctx.q1("count"));
  if (n > 0) count = n;

  let filtered = await visibleSongs(ctx.env, user);
  if (artist) {
    const want = artist.toLowerCase();
    filtered = filtered.filter((s) => splitArtists(s.artist).some((x) => x.toLowerCase() === want));
  }
  filtered.sort((a, b) => (b.plays ?? 0) - (a.plays ?? 0));
  if (filtered.length > count) filtered = filtered.slice(0, count);
  return writeOK(ctx, { topSongs: { song: filtered.map(songToMap) } });
}

async function getSongs(ctx: Ctx, user: string): Promise<Response> {
  const genre = ctx.q1("genre");
  const artist = ctx.q1("artist");
  const album = ctx.q1("album");
  const songs = await visibleSongs(ctx.env, user);
  const filtered = songs.filter((s) => {
    if (genre && (s.genre || "").toLowerCase() !== genre.toLowerCase()) return false;
    if (artist) {
      const want = artist.toLowerCase();
      if (!splitArtists(s.artist).some((x) => x.toLowerCase() === want)) return false;
    }
    if (album && (s.album || "").toLowerCase() !== album.toLowerCase()) return false;
    return true;
  });
  return writeOK(ctx, { songs: { song: filtered.map(songToMap) } });
}

async function getSimilarSongs(ctx: Ctx, user: string, key: string): Promise<Response> {
  const id = ctx.q1("id");
  const songs = await visibleSongs(ctx.env, user);
  const base = songs.find((s) => s.id === id);
  const seen = new Set<string>([id]);
  const out: Obj[] = [];

  if (base) {
    for (const s of songs) {
      if (seen.has(s.id)) continue;
      const sameAlbum = !!s.album && s.album === base.album;
      const sameArtist = !!s.artist && s.artist === base.artist;
      if (sameAlbum || sameArtist) {
        seen.add(s.id);
        out.push(songToMap(s));
        if (out.length >= 20) break;
      }
    }
  }
  if (out.length < 20) {
    shuffle(songs);
    for (const s of songs) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      out.push(songToMap(s));
      if (out.length >= 20) break;
    }
  }
  return writeOK(ctx, { [key]: { song: out } });
}

async function getGenres(ctx: Ctx, user: string): Promise<Response> {
  const songs = await visibleSongs(ctx.env, user);
  const counts = new Map<string, number>();
  for (const s of songs) {
    if (!s.genre) continue;
    counts.set(s.genre, (counts.get(s.genre) ?? 0) + 1);
  }
  const out: Obj[] = [...counts.entries()]
    .sort((a, b) => cmpStr(a[0], b[0]))
    .map(([g, n]) => ({ "@songCount": n, "@albumCount": 0, "#text": g }));
  return writeOK(ctx, { genres: { genre: out } });
}

// ==================== 播放（302 到网盘 raw_url / 在线音源） ====================

async function lxPlayURL(S: Settings, s: SongRow): Promise<string> {
  // 虚拟歌 id 形如 lxv-<source>-<songmid>
  const rest = s.id.replace(/^lxv-/, "");
  const i = rest.indexOf("-");
  if (i < 0) throw new Error(`invalid virtual id: ${s.id}`);
  const source = rest.slice(0, i);
  const midStr = rest.slice(i + 1);
  // Go 版能解析成 int64 就发数字；JS 只有 <=2^53 才安全，超长（如 19 位 mid）保持字符串免得丢精度
  const asNum = Number(midStr);
  const mid = /^-?\d+$/.test(midStr) && Number.isSafeInteger(asNum) ? asNum : midStr;
  const songInfo = { source, songmid: mid, name: s.title, singer: s.artist, albumName: s.album };
  return await lxGetSongURL(S, songInfo, "320k");
}

async function stream(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("id");
  const s = await DB.getSongForStream(ctx.env, stripMf(id));
  if (!s) return writeErr(ctx, 70, "Song not found");
  // 省掉 userCanSeeSong 里的第二次 songs 查询
  const role = await DB.getUserRole(ctx.env, user);
  if (role !== "admin" && s.source_id && !(await DB.userCanSeeSource(ctx.env, user, s.source_id))) {
    return writeErr(ctx, 50, "无权访问");
  }

  if (s.fmt === "VIRTUAL" || s.id.startsWith("lxv-")) {
    try {
      const u = await lxPlayURL(ctx.S, s as SongRow);
      return redirect(u, "no-store");
    } catch (e) {
      return writeErr(ctx, 0, "在线歌曲播放需要 lxserver 配置自定义音源：" + String((e as Error).message));
    }
  }

  try {
    // 走统一存储门面：AList / 移动云盘 139 等驱动都能播放
    const storage = storageFor(ctx.env, ctx.S, s.provider_id || "alist-1");
    const u = await storage.url(s.path);
    // 切歌预取：139 的 getDownloadUrl 每首首次要 3~4s（URL按path独立缓存），
    // 播放当前歌时在后台把队列里相邻的几首直链签好，切歌时命中缓存秒开。
    if (ctx.waitUntil && s.provider_id && StorageKindIs139(ctx.S, s.provider_id)) {
      ctx.waitUntil(prefetchNeighbors(ctx, s, user));
    }
    return redirect(u, "no-store");
  } catch (e) {
    return writeErr(ctx, 0, String((e as Error).message));
  }
}

/** 判断 provider 是否为 139（预取只对 139 有意义，AList 取链很快） */
function StorageKindIs139(S: Settings, providerID: string): boolean {
  const t = S.providerType(providerID);
  return t === "139" || t === "mcloud";
}

/** 后台预取：把同 source 的邻近歌曲直链提前签好进缓存（切歌提速） */
async function prefetchNeighbors(ctx: Ctx, cur: { id?: string; provider_id?: string; source_id?: string }, user: string): Promise<void> {
  try {
    const role = await DB.getUserRole(ctx.env, user);
    const all = await DB.listSongs(ctx.env, user, role);
    // 取同 source 内、按文件顺序相邻的 3 首（跳过当前和无路径的）
    const pool = all.filter((x) => x.id !== cur.id && x.path && x.provider_id === cur.provider_id);
    const idx = pool.findIndex((x) => x.source_id === cur.source_id);
    const start = idx >= 0 ? idx : 0;
    const targets = pool.slice(start, start + 3);
    const storage = storageFor(ctx.env, ctx.S, cur.provider_id || "alist-1");
    await Promise.all(targets.map((t) => storage.url(t.path).catch(() => "")));
  } catch { /* 预取失败不影响播放 */ }
}

// ==================== 歌单 ====================

async function getPlaylists(ctx: Ctx, user: string): Promise<Response> {
  const role = await DB.getUserRole(ctx.env, user);
  const pls = await DB.listPlaylists(ctx.env, user, role);

  // 用窗口函数一次取出每个歌单的第一首歌，做封面（Go 版是 songs[0].CoverPath 判断）
  const first = await ctx.env.DB.prepare(
    `SELECT playlist_id, song_id, cover_path FROM (
       SELECT pt.playlist_id AS playlist_id, s.id AS song_id, s.cover_path AS cover_path,
              ROW_NUMBER() OVER (PARTITION BY pt.playlist_id ORDER BY pt.sort_order, pt.id) AS rn
       FROM playlist_tracks pt JOIN songs s ON s.id = pt.song_id
     ) WHERE rn = 1`,
  ).all<{ playlist_id: string; song_id: string; cover_path: string }>();
  const firstOf = new Map<string, { id: string; cover_path: string }>();
  for (const r of first.results || []) firstOf.set(r.playlist_id, { id: r.song_id, cover_path: r.cover_path });

  const out: Obj[] = pls.map((p) => {
    const f = firstOf.get(p.id);
    const coverArt = f && f.cover_path ? f.id : p.id;
    return playlistObj(p, p.song_count, p.duration, coverArt);
  });
  return writeOK(ctx, { playlists: { playlist: out } });
}

async function getPlaylist(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("id");
  const p = await DB.getPlaylist(ctx.env, id);
  if (!p) return writeErr(ctx, 70, "Playlist not found");
  const role = await DB.getUserRole(ctx.env, user);
  if (role !== "admin" && p.owner !== user && p.public !== 1) return writeErr(ctx, 50, "无权访问");

  const songs = await DB.getPlaylistSongs(ctx.env, id);
  let totalDur = 0;
  const entries: Obj[] = [];
  for (const s of songs) {
    entries.push(songToMap(s));
    totalDur += s.dur;
  }
  const coverArt = songs.length > 0 && songs[0].cover_path ? songs[0].id : p.id;
  return writeOK(ctx, {
    playlist: { ...playlistObj(p, entries.length, totalDur, coverArt), entry: entries },
  });
}

async function createPlaylist(ctx: Ctx, user: string): Promise<Response> {
  const plID = ctx.q1("playlistId");
  const name = ctx.q1("name");
  const songIDs = ctx.qAll("songId");

  if (plID) {
    const p = await DB.getPlaylist(ctx.env, plID);
    if (!p) return writeErr(ctx, 70, "Playlist not found");
    const role = await DB.getUserRole(ctx.env, user);
    if (role !== "admin" && p.owner !== user) return writeErr(ctx, 50, "只能修改自己的歌单");
    if (songIDs.length) await DB.addSongsToPlaylist(ctx.env, plID, songIDs);
    const songs = await DB.getPlaylistSongs(ctx.env, plID);
    let totalDur = 0;
    for (const s of songs) totalDur += s.dur;
    return writeOK(ctx, { playlist: playlistObj(p, songs.length, totalDur, p.id) });
  }

  if (!name) return writeErr(ctx, 10, "Required parameter is missing: name");
  const id = shortId("pl");
  try {
    await DB.createPlaylist(ctx.env, name, "", user, false, id);
  } catch (e) {
    return writeErr(ctx, 0, String((e as Error).message));
  }
  if (songIDs.length) await DB.addSongsToPlaylist(ctx.env, id, songIDs);
  const p = await DB.getPlaylist(ctx.env, id);
  if (!p) return writeErr(ctx, 0, "playlist not found after create");
  const songs = await DB.getPlaylistSongs(ctx.env, id);
  let totalDur = 0;
  for (const s of songs) totalDur += s.dur;
  return writeOK(ctx, { playlist: playlistObj(p, songs.length, totalDur, p.id) });
}

async function updatePlaylist(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("playlistId");
  const p = await DB.getPlaylist(ctx.env, id);
  if (!p) return writeErr(ctx, 70, "Playlist not found");
  const role = await DB.getUserRole(ctx.env, user);
  if (role !== "admin" && p.owner !== user) return writeErr(ctx, 50, "只能修改自己的歌单");

  if (ctx.q1("name")) {
    await ctx.env.DB.prepare("UPDATE playlists SET name=? WHERE id=?").bind(ctx.q1("name"), id).run();
  }
  if (ctx.q1("comment")) {
    await ctx.env.DB.prepare("UPDATE playlists SET comment=? WHERE id=?").bind(ctx.q1("comment"), id).run();
  }
  if (ctx.q1("public") !== "") {
    const b = ctx.q1("public") === "true" ? 1 : 0;
    await ctx.env.DB.prepare("UPDATE playlists SET public=? WHERE id=?").bind(b, id).run();
  }

  const add = ctx.qAll("songIdToAdd");
  if (add.length) await DB.addSongsToPlaylist(ctx.env, id, add);

  const remove = ctx.qAll("songIdToRemove");
  if (remove.length) await DB.removeSongsFromPlaylist(ctx.env, id, remove);

  const idxs = ctx.qAll("songIndexToRemove");
  if (idxs.length) {
    const songs = await DB.getPlaylistSongs(ctx.env, id);
    const ids: string[] = [];
    for (const raw of idxs) {
      const n = Number.parseInt(raw, 10);
      if (!Number.isNaN(n) && n >= 0 && n < songs.length) ids.push(songs[n].id);
    }
    if (ids.length) await DB.removeSongsFromPlaylist(ctx.env, id, ids);
  }
  return writeOK(ctx, {});
}

async function deletePlaylist(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("id");
  if (!id) return writeErr(ctx, 10, "Required parameter is missing: id");
  const p = await DB.getPlaylist(ctx.env, id);
  if (!p) return writeErr(ctx, 70, "Playlist not found");
  const role = await DB.getUserRole(ctx.env, user);
  if (role !== "admin" && p.owner !== user) return writeErr(ctx, 50, "只能删除自己的歌单");
  try {
    await DB.deletePlaylist(ctx.env, id);
  } catch (e) {
    return writeErr(ctx, 0, String((e as Error).message));
  }
  return writeOK(ctx, {});
}

// ==================== 歌词 ====================

async function getLyricsLegacy(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("id");
  const artist = ctx.q1("artist");
  const title = ctx.q1("title");

  let song: SongRow | null = null;
  if (id) {
    const s = await DB.getSong(ctx.env, stripMf(id));
    if (s && (await DB.userCanSeeSong(ctx.env, user, s.id))) song = s;
  }
  if (!song && (artist || title)) {
    const songs = await visibleSongs(ctx.env, user);
    const wantArtist = artist.trim().toLowerCase();
    const wantTitle = title.trim().toLowerCase();
    for (const s of songs) {
      const a = (s.artist || "").trim().toLowerCase();
      const t = (s.title || "").trim().toLowerCase();
      if ((wantArtist === "" || a === wantArtist) && (wantTitle === "" || t === wantTitle)) {
        song = s;
        break;
      }
    }
  }
  if (!song || !song.lyrics) {
    return writeOK(ctx, { lyrics: { "@artist": artist, "@title": title } });
  }
  return writeOK(ctx, {
    lyrics: { "@artist": song.artist, "@title": song.title, "#text": song.lyrics },
  });
}

interface LrcLine {
  start: number;
  value: string;
}

/** 端口自 meta.ParseLRC，start<0 表示这行没有时间戳 */
function parseLRC(s: string): LrcLine[] {
  const re = () => /\[(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?\]/g;
  const out: LrcLine[] = [];
  for (const rawLine of s.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const stamps: number[] = [];
    const r1 = re();
    let m: RegExpExecArray | null;
    while ((m = r1.exec(line)) !== null) {
      let frac = m[3] ?? "0";
      while (frac.length < 3) frac += "0";
      stamps.push((Number(m[1]) * 60 + Number(m[2])) * 1000 + Number(frac.slice(0, 3)));
    }
    if (stamps.length === 0) {
      out.push({ start: -1, value: line });
      continue;
    }
    const text = line.replace(re(), "").trim();
    if (!text) continue;
    for (const start of stamps) out.push({ start, value: text });
  }
  return out;
}

async function getLyricsBySongId(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("id");
  if (!(await DB.userCanSeeSong(ctx.env, user, id))) {
    return writeOK(ctx, { lyricsList: { structuredLyrics: [] } });
  }
  const s = await DB.getSong(ctx.env, stripMf(id));
  if (!s || !s.lyrics) return writeOK(ctx, { lyricsList: { structuredLyrics: [] } });

  const lines = parseLRC(s.lyrics);
  const hasTimestamp = lines.some((ln) => ln.start >= 0);
  const jsonLines: Obj[] = lines.map((ln) => {
    const m: Obj = { "@value": ln.value };
    if (hasTimestamp && ln.start >= 0) m["@start"] = ln.start;
    return m;
  });
  return writeOK(ctx, {
    lyricsList: {
      structuredLyrics: [
        {
          "@displayArtist": s.artist,
          "@displayTitle": s.title,
          "@lang": "zho",
          "@synced": hasTimestamp,
          "@offset": 0,
          line: jsonLines,
        },
      ],
    },
  });
}

// ==================== 艺术家信息 ====================

function requestBase(req: Request): string {
  const u = new URL(req.url);
  const scheme = req.headers.get("x-forwarded-proto") || u.protocol.replace(/:$/, "") || "https";
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || u.host;
  return `${scheme}://${host}`;
}

async function getArtistInfo(ctx: Ctx, user: string, key: string): Promise<Response> {
  const id = ctx.q1("id");
  const base = requestBase(ctx.req);
  let imgURL = `${base}/rest/getArtistImage?id=${encodeURIComponent(id)}`;

  const name = await resolveArtistName(ctx, id, user);
  let bio = "";
  let hasPic = false;

  if (name && name !== id) {
    // 优先读扫描器刮削缓存（含简介/头像），客户端详情不该是空的
    try {
      const cached = await DB.loadArtist(ctx.env, name);
      if (cached) { bio = cached.bio || ""; hasPic = !!cached.pic; }
    } catch { /* 缓存不可用 */ }
    if (!bio || !hasPic) {
      try {
        const d = await ncmClient(ctx.env, ctx.S).getArtistDetail(name);
        if (!bio) bio = d.bio;
        if (!hasPic) hasPic = !!d.pic;
      } catch { /* NCM 不可用 */ }
    }
    if (!bio && !hasPic) {
      try {
        const d = await lxSingerDetail(ctx.env, ctx.S, name);
        bio = d.bio;
        hasPic = !!d.pic;
      } catch { /* 洛雪也拿不到 */ }
    }
    // 兜底：按需走网易云 weapi 取简介+头像（扫描器没刮到的歌手也能显示）
    if (!bio || !hasPic) {
      try {
        const d = await ncmArtistDetailByName(name);
        if (d.bio) bio = d.bio;
        if (d.pic) hasPic = true;
        if (d.bio || d.pic) await DB.saveArtist(ctx.env, name, d.pic, d.bio, "wy-weapi");
      } catch { /* 网易云取不到就算了 */ }
    }
  }
  if (hasPic) imgURL = `${base}/rest/getArtistImage?id=${encodeURIComponent(id)}`;

  return writeOK(ctx, {
    [key]: {
      biography: bio,
      smallImageUrl: imgURL,
      mediumImageUrl: imgURL,
      largeImageUrl: imgURL,
      similarArtist: [],
    },
  });
}

// ==================== 上报 / 搜索 / 收藏 ====================

async function scrobble(ctx: Ctx, user: string): Promise<Response> {
  const id = ctx.q1("id");
  const sub = ctx.q1("submission") !== "false";
  if (sub && id && (await DB.userCanSeeSong(ctx.env, user, id))) {
    await DB.recordPlay(ctx.env, id, "subsonic", ctx.q1("c"));
  }
  return writeOK(ctx, {});
}

async function search(ctx: Ctx, user: string, key: string): Promise<Response> {
  let q = ctx.q1("query");
  if (!q) q = ctx.q1("any");
  const ql = q.toLowerCase();
  const all =
    ql === "" ||
    ql === "*" ||
    ql === "'" ||
    ql === "''" ||
    ql === '"' ||
    ql === '""' ||
    ql === "%27" ||
    ql === "%27%27";

  const songCount = num(ctx.q1("songCount"));
  const songOffset = num(ctx.q1("songOffset"));
  const artistCount = num(ctx.q1("artistCount"));
  const albumCount = num(ctx.q1("albumCount"));

  const songs = await visibleSongs(ctx.env, user);
  const artistSongCount = new Map<string, number>();
  for (const s of songs) {
    for (const name of splitArtists(s.artist)) {
      artistSongCount.set(name, (artistSongCount.get(name) ?? 0) + 1);
    }
  }

  let matchedSongs: Obj[] = [];
  const artistSet = new Set<string>();
  const albumSet = new Set<string>();
  const matchedArtists: Obj[] = [];
  const matchedAlbums: Obj[] = [];

  for (const s of songs) {
    if (!all) {
      const hay = `${s.title} ${s.artist} ${s.album}`.toLowerCase();
      if (!hay.includes(ql)) continue;
    }
    matchedSongs.push(songToMap(s));
    for (const name of splitArtists(s.artist)) {
      if (artistSet.has(name)) continue;
      artistSet.add(name);
      matchedArtists.push({
        "@id": artistID(name),
        "@name": name,
        "@albumCount": 1,
        "@songCount": artistSongCount.get(name) ?? 0,
      });
    }
    const ak = s.album + "|" + s.artist;
    if (!albumSet.has(ak) && s.album) {
      albumSet.add(ak);
      matchedAlbums.push(albumToMap(s.album, s.artist, 1, s.dur));
    }
  }

  if (songOffset > 0 && songOffset < matchedSongs.length) matchedSongs = matchedSongs.slice(songOffset);
  else if (songOffset >= matchedSongs.length) matchedSongs = [];
  if (songCount > 0 && matchedSongs.length > songCount) matchedSongs = matchedSongs.slice(0, songCount);

  return writeOK(ctx, {
    [key]: {
      artist: artistCount > 0 ? matchedArtists.slice(0, artistCount) : matchedArtists,
      album: albumCount > 0 ? matchedAlbums.slice(0, albumCount) : matchedAlbums,
      song: matchedSongs,
    },
  });
}

async function starSongs(ctx: Ctx, ids: string[], isStar: boolean): Promise<void> {
  const val = isStar ? 1 : 0;
  for (const id of ids) {
    const cleanID = id.replace(/^mf-/, "");
    if (!cleanID) continue;
    await ctx.env.DB.prepare("UPDATE songs SET starred = ? WHERE id = ?").bind(val, cleanID).run();
  }
}

async function starAlbum(ctx: Ctx, user: string, albumId: string, isStar: boolean): Promise<void> {
  const songs = await visibleSongs(ctx.env, user);
  let cleanID = albumId.replace(/^al-/, "");
  let fullMD5 = "";
  for (const s of songs) {
    const album = (s.album || "").trim() || "未知专辑";
    const artist = (s.artist || "").trim() || "未知歌手";
    const full = md5Hex(album + "|" + artist);
    if (albumID(album, artist) === albumId || full === cleanID) {
      fullMD5 = full;
      break;
    }
  }
  // 写两种形态，读取端（getStarred2 / getArtists）认哪个都能命中
  const keys = fullMD5 && fullMD5 !== cleanID ? [cleanID, fullMD5] : [cleanID];
  for (const k of keys) {
    if (isStar) {
      await ctx.env.DB.prepare("INSERT OR IGNORE INTO user_favorites (username, kind, item_id) VALUES (?, 'album', ?)")
        .bind(user, k)
        .run();
    } else {
      await ctx.env.DB.prepare("DELETE FROM user_favorites WHERE username = ? AND kind = 'album' AND item_id = ?")
        .bind(user, k)
        .run();
    }
  }
}

async function starArtist(ctx: Ctx, user: string, artistId: string, isStar: boolean): Promise<void> {
  const songs = await visibleSongs(ctx.env, user);
  let cleanID = artistId.replace(/^ar-/, "");
  let name = "";
  outer: for (const s of songs) {
    for (const n of splitArtists(s.artist)) {
      if (artistID(n) === artistId || md5Hex(n) === cleanID) {
        name = n;
        break outer;
      }
    }
  }
  const keys = name ? artistFavKeys(name) : [cleanID];
  for (const k of keys) {
    if (isStar) {
      await ctx.env.DB.prepare("INSERT OR IGNORE INTO user_favorites (username, kind, item_id) VALUES (?, 'artist', ?)")
        .bind(user, k)
        .run();
    } else {
      await ctx.env.DB.prepare("DELETE FROM user_favorites WHERE username = ? AND kind = 'artist' AND item_id = ?")
        .bind(user, k)
        .run();
    }
  }
}

async function handleStar(ctx: Ctx, user: string, isStar: boolean): Promise<Response> {
  let albumId = ctx.q1("albumId");
  let artistId = ctx.q1("artistId");
  let ids = ctx.qAll("id");

  for (const id of ids) {
    if (id.startsWith("al-")) {
      albumId = id;
      ids = [];
      break;
    }
    if (id.startsWith("ar-")) {
      artistId = id;
      ids = [];
      break;
    }
  }

  if (!albumId && !artistId && ids.length) {
    // 纯歌曲收藏：只动 songs.starred
    if (isStar) await starSongs(ctx, ids, true);
    else await starSongs(ctx, ids, false);
  }
  if (albumId) await starAlbum(ctx, user, albumId, isStar);
  if (artistId) await starArtist(ctx, user, artistId, isStar);
  return writeOK(ctx, {});
}

async function getStarred(ctx: Ctx, user: string, isStarred2: boolean): Promise<Response> {
  const songs = await visibleSongs(ctx.env, user);
  const starredIDs = await starredSongIDs(ctx.env);
  const starredSongs = songs.filter((s) => starredIDs.has(s.id)).map(songToMap);

  const favAlbums = await favIDs(ctx.env, user, "album");
  const starredAlbums: Obj[] = [];
  const seenAlbums = new Set<string>();
  for (const s of songs) {
    const album = (s.album || "").trim() || "未知专辑";
    const artist = (s.artist || "").trim() || "未知歌手";
    const aMD5 = md5Hex(album + "|" + artist);
    const keys = albumFavKeys(album, artist);
    if (seenAlbums.has(aMD5) || !keys.some((k) => favAlbums.has(k))) continue;
    seenAlbums.add(aMD5);
    starredAlbums.push(albumToMap(album, artist, 1, s.dur));
  }

  const favArtists = await favIDs(ctx.env, user, "artist");
  const starredArtists: Obj[] = [];
  const seenArtists = new Set<string>();
  for (const s of songs) {
    for (const name of splitArtists(s.artist)) {
      const arMD5 = md5Hex(name);
      if (seenArtists.has(arMD5)) continue;
      if (!artistFavKeys(name).some((k) => favArtists.has(k))) continue;
      seenArtists.add(arMD5);
      starredArtists.push({
        "@id": artistID(name),
        "@name": name,
        "@albumCount": 1,
        "@songCount": 1,
      });
    }
  }

  const key = isStarred2 ? "starred2" : "starred";
  return writeOK(ctx, {
    [key]: { artist: starredArtists, album: starredAlbums, song: starredSongs },
  });
}

// ==================== 用户 / 扫描状态 ====================

async function getUserRow(ctx: Ctx, user: string): Promise<Response> {
  const row = await ctx.env.DB.prepare("SELECT role FROM subsonic_users WHERE username=?")
    .bind(user)
    .first<{ role: string }>();
  const role = row?.role ?? "";
  return writeOK(ctx, {
    user: { "@username": user, "@adminRole": role === "admin", "@scrobblingEnabled": true },
  });
}

async function getScanStatus(ctx: Ctx): Promise<Response> {
  const tasks = await DB.listScanTasks(ctx.env, 1);
  if (!tasks.length) return writeOK(ctx, { scanStatus: { "@scanning": false, "@count": 0 } });
  const t = tasks[0];
  const st = String(t["status"] ?? "");
  const scanning = st === "running" || st === "pending";
  const count = typeof t["processed"] === "number" ? t["processed"] : 0;
  return writeOK(ctx, { scanStatus: { "@scanning": scanning, "@count": count } });
}

/** Subsonic 客户端常给 id 加 mf-（musicFolder）前缀，查库前统一去掉 */
function stripMf(id: string): string { return id.startsWith("mf-") ? id.slice(3) : id; }

// ==================== 入口 ====================

export async function handleSubsonic(req: Request, env: Env, S: Settings, p: string, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
  const url = new URL(req.url);
  const form: Record<string, string[]> = req.method === "POST" ? await readForm(req) : {};
  const q1 = (k: string): string => form[k]?.[0] ?? url.searchParams.get(k) ?? "";
  const qAll = (k: string): string[] => [...(form[k] ?? []), ...url.searchParams.getAll(k)];
  const ctx: Ctx = { req, env, S, q1, qAll, waitUntil };

  // /rest/xxx.view → xxx
  const method = p.replace(/^\/rest\/?/, "").replace(/\.view$/, "");

  const u = q1("u");
  const pw = q1("p");
  const t = q1("t");
  const s = q1("s");

  // 图片接口免鉴权（和 Go 版一致）
  if (method === "getCoverArt") return await getCoverArt(ctx);
  if (method === "getArtistImage") return await getArtistImage(ctx);
  // 歌手简介是公开元数据：部分客户端在 Navidrome 模式下调 Subsonic getArtistInfo
  // 时不带 u/p/t/s，鉴权会返回 code40（客户端显示「没权限」、简介空白）。
  // 简介与封面同级，放开鉴权；用空用户即可（简介对所有歌曲可见，无越权风险）。
  if (method === "getArtistInfo" || method === "getArtistInfo2") {
    // 简介是公开元数据；用 admin 视角解析歌手名，避免空用户 visibleSongs 为空导致 bio 空
    return await getArtistInfo(ctx, "admin", method === "getArtistInfo2" ? "artistInfo2" : "artistInfo");
  }

  // 兼容 Navidrome 协议客户端：它可能带 x-nd-authorization 而非 Subsonic 的 u/p/t/s
  // （音流用 Navidrome 连接时，取简介走 /rest/getArtistInfo，只带 nd token）
  let ndUser = "";
  const ndHeader = ctx.req.headers.get("x-nd-authorization") || "";
  if (!u && ndHeader.startsWith("Bearer ")) {
    const tok = ndHeader.slice("Bearer ".length);
    const row = await env.DB.prepare("SELECT username, expires_at FROM nd_sessions WHERE token=?")
      .bind(tok).first<{ username: string; expires_at: string }>();
    if (row && !(Number.isNaN(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= Date.now())) {
      ndUser = row.username;
    }
  }

  if (method === "ping") {
    // ping 没传 u 时放行，方便客户端探测服务
    if (u && !(await verifySubsonic(env, u, pw, t, s)) && !ndUser) return writeErr(ctx, 40, "Wrong username or password");
  } else if (!ndUser && !(await verifySubsonic(env, u, pw, t, s))) {
    return writeErr(ctx, 40, "Wrong username or password");
  }
  const user = u || ndUser;

  switch (method) {
    case "ping":
      return writeOK(ctx, {});
    case "getLicense":
      return writeOK(ctx, { license: { "@valid": true } });
    case "getOpenSubsonicExtensions":
      return writeOK(ctx, {
        openSubsonicExtensions: [
          { name: "formPost", versions: [1] },
          { name: "transcodeOffset", versions: [1] },
          { name: "songLyrics", versions: [1] },
        ],
      });
    case "getMusicFolders":
      return await getMusicFolders(ctx);
    case "getIndexes":
      return await getIndexes(ctx, user);
    case "getArtists":
      return await getArtists(ctx, user);
    case "getArtist":
      return await getArtist(ctx, user);
    case "getMusicDirectory":
      return await getMusicDirectory(ctx, user);
    case "getAlbumList":
      return await getAlbumList(ctx, user);
    case "getAlbumList2":
      return await getAlbumList2(ctx, user);
    case "getAlbum":
      return await getAlbum(ctx, user);
    case "getSong":
      return await getSong(ctx, user);
    case "getRandomSongs":
    case "getSongsByGenre": // Go 版把 getSongsByGenre 直接交给 getRandomSongs
      return await getRandomSongs(ctx, user);
    case "getGenres":
      return await getGenres(ctx, user);
    case "getTopSongs":
      return await getTopSongs(ctx, user);
    case "getSongs":
      return await getSongs(ctx, user);
    case "getSimilarSongs":
      return await getSimilarSongs(ctx, user, "similarSongs");
    case "getSimilarSongs2":
      return await getSimilarSongs(ctx, user, "similarSongs2");
    case "stream":
    case "download": // Go 版是同一个 handler
      return await stream(ctx, user);
    case "getPlaylists":
      return await getPlaylists(ctx, user);
    case "getPlaylist":
      return await getPlaylist(ctx, user);
    case "createPlaylist":
      return await createPlaylist(ctx, user);
    case "updatePlaylist":
      return await updatePlaylist(ctx, user);
    case "deletePlaylist":
      return await deletePlaylist(ctx, user);
    case "getLyrics":
      return await getLyricsLegacy(ctx, user);
    case "getLyricsBySongId":
      return await getLyricsBySongId(ctx, user);
    case "getArtistInfo":
      return await getArtistInfo(ctx, user, "artistInfo");
    case "getArtistInfo2":
      return await getArtistInfo(ctx, user, "artistInfo2");
    case "scrobble":
      return await scrobble(ctx, user);
    case "search2":
      return await search(ctx, user, "searchResult2");
    case "search3":
      return await search(ctx, user, "searchResult3");
    case "star":
      return await handleStar(ctx, user, true);
    case "unstar":
      return await handleStar(ctx, user, false);
    case "getStarred":
      return await getStarred(ctx, user, false);
    case "getStarred2":
      return await getStarred(ctx, user, true);
    case "getUser":
      return await getUserRow(ctx, user);
    case "getScanStatus":
      return await getScanStatus(ctx);
    default:
      console.log("[subsonic] unimplemented:", method);
      return writeErr(ctx, 0, "not implemented: " + method);
  }
}

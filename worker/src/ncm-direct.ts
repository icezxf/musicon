/**
 * 网易云公开 API 直连 —— 不依赖 lxserver、不依赖 ncm-server。
 *
 * 为什么直连：这两个中间服务都需要额外部署，而音乐.163.com 的老接口
 * （/api/search/get 等）带个 Referer 就能用，刮削器（cmd/scanner）也已验证过。
 * 端点口径与 ncm-api-rs（NeteaseCloudMusicApi 的 Rust 1:1 移植）一致。
 */
import { weapi, weapiSongUrlRaw } from "./ncm-weapi";
import { fetchT, num, parseDur, strOf, truncate } from "./util";

const NCM = "https://music.163.com";
const HDRS = {
  referer: "https://music.163.com/",
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
};

async function get(path: string, params: Record<string, string>): Promise<unknown> {
  const q = new URLSearchParams(params).toString();
  const resp = await fetchT(`${NCM}${path}?${q}`, { headers: HDRS }, 20000);
  const text = await resp.text();
  if (resp.status !== 200) throw new Error(`网易云 http ${resp.status}: ${truncate(text, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`网易云返回非 JSON: ${truncate(text, 120)}`);
  }
}

function picURL(picId: unknown): string {
  const id = typeof picId === "number" ? String(picId) : String(picId ?? "");
  return id && id !== "0" ? `https://p2.music.126.net/${id}.jpg` : "";
}

function artistNames(v: unknown): string {
  if (!Array.isArray(v)) return "";
  return v
    .map((a) => (a && typeof a === "object" ? strOf(a as Record<string, unknown>, "name") : ""))
    .filter(Boolean)
    .join("/");
}

export interface DirectSong {
  id: string;
  name: string;
  singer: string;
  album: string;
  source: string;
  duration: number;
  cover: string;
  raw: Record<string, unknown>;
}

/** 搜索歌曲。source/page 保留签名兼容调用方，但统一走网易云。 */
export async function ncmSearch(keyword: string, source: string, page: number, limit: number): Promise<DirectSong[]> {
  if (!keyword) throw new Error("empty keyword");
  const j = (await get("/api/search/get", {
    s: keyword,
    type: "1",
    offset: String(Math.max(0, (page > 0 ? page - 1 : 0) * Math.max(1, limit))),
    limit: String(limit > 0 ? limit : 30),
  })) as { result?: { songs?: Record<string, unknown>[] } };

  const songs = j?.result?.songs ?? [];
  return songs.map((m) => {
    const album = (m.album && typeof m.album === "object" ? m.album : {}) as Record<string, unknown>;
    return {
      id: String(m.id ?? ""),
      name: strOf(m, "name"),
      singer: artistNames(m.artists),
      album: strOf(album, "name"),
      source: "wy",
      duration: Math.floor(num(String(m.duration ?? "")) / 1000),
      cover: picURL(album.picId),
      raw: m,
    };
  });
}

/** 歌词（LRC 原文） */
export async function ncmLyric(songId: string): Promise<string> {
  if (!songId) throw new Error("empty songId");
  const j = (await get("/api/song/lyric", { id: songId, lv: "1", kv: "1", tv: "-1" })) as {
    lrc?: { lyric?: string };
    lyric?: string;
  };
  return j?.lrc?.lyric || j?.lyric || "";
}

/** 歌手详情（weapi）：老接口没有简介字段，按需走 /weapi/artist/head/info/get 拿 briefDesc + 头像 */
export async function ncmArtistDetailByName(name: string): Promise<{ name: string; pic: string; bio: string }> {
  if (!name) throw new Error("empty name");
  const j = (await get("/api/search/get", { s: name, type: "100", limit: "5" })) as {
    result?: { artists?: Record<string, unknown>[] };
  };
  const list = j?.result?.artists ?? [];
  const hit = list.find((a) => strOf(a, "name") === name) ?? list[0];
  if (!hit) throw new Error(`未找到歌手: ${name}`);
  const id = strOf(hit, "id");
  const searchPic = strOf(hit, "picUrl");
  const body = await weapi({ id });
  const resp = await fetchT("https://music.163.com/weapi/artist/head/info/get?csrf_token=", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      referer: "https://music.163.com/",
      origin: "https://music.163.com",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
    },
    body: body.toString(),
  }, 20000);
  let data: { data?: { artist?: Record<string, unknown> } } = {};
  try {
    data = JSON.parse(await resp.text()) as typeof data;
  } catch { /* ignore */ }
  const a = data?.data?.artist ?? {};
  const bio = String(a.briefDesc || "");
  const pic = String(a.avatar || a.img1v1Url || searchPic || "");
  return { name: String(a.name || name), pic, bio };
}

/** 歌手头像 + 简介（老接口没有简介字段，bio 留空） */
export async function ncmArtist(name: string): Promise<{ name: string; pic: string; bio: string; source: string }> {
  if (!name) throw new Error("empty name");
  const j = (await get("/api/search/get", { s: name, type: "100", limit: "5" })) as {
    result?: { artists?: Record<string, unknown>[] };
  };
  const list = j?.result?.artists ?? [];
  let hit = list.find((a) => strOf(a, "name") === name) ?? list[0];
  if (!hit) throw new Error(`未找到歌手: ${name}`);
  return { name: strOf(hit, "name") || name, pic: strOf(hit, "picUrl"), bio: "", source: "wy" };
}

/** 网易云歌曲直链。legacy 明文接口已失效，走 weapi 加密（算法同 ncm-api-rs）。 */
export async function ncmSongUrl(songId: string): Promise<string> {
  if (!songId) throw new Error("empty songId");
  const r = await weapiSongUrlRaw(songId);
  if (!r.url) throw new Error(`该歌曲无可用直链（code=${r.code ?? "?"}, br=${r.br ?? 0}）`);
  return r.url;
}

/** 峰值码率解析：搜索结果里的 duration 单位是毫秒（兼容旧 lx 字段） */
export { parseDur };

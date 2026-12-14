import type { Env } from "./types";
import type { Settings } from "./settings";
import { loadArtist, saveArtist } from "./db";
import { fetchT, num, parseDur, strOf, truncate } from "./util";

const ARTIST_TTL = 7 * 24 * 3600 * 1000;

export interface LxSong {
  id: string;
  name: string;
  singer: string;
  album: string;
  source: string;
  duration: number;
  cover: string;
  raw?: Record<string, unknown>;
}

export interface SingerDetail {
  name: string;
  pic: string;
  bio: string;
  mid?: string;
  source: string;
}

// ============ LX server（端口自 internal/lx） ============

async function lxGet(S: Settings, path: string, params?: Record<string, string>): Promise<string> {
  let u = S.lxURL() + path;
  if (params) {
    const q = new URLSearchParams(params).toString();
    if (q) u += "?" + q;
  }
  const resp = await fetchT(u, { headers: { "user-agent": "musicon-go/1.0" } }, 20000);
  const text = await resp.text();
  if (resp.status !== 200) throw new Error(`lx http ${resp.status}: ${truncate(text, 300)}`);
  return text.slice(0, 5 << 20);
}

async function lxPost(
  S: Settings,
  path: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<string> {
  const resp = await fetchT(
    S.lxURL() + path,
    {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "musicon-go/1.0", ...headers },
      body: JSON.stringify(payload),
    },
    20000,
  );
  const text = await resp.text();
  if (resp.status !== 200) throw new Error(`lx http ${resp.status}: ${truncate(text, 300)}`);
  return text.slice(0, 5 << 20);
}

function tryJSON<T = unknown>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** 兼容多种响应结构，提取对象数组 */
export function extractList(text: string): Record<string, unknown>[] {
  const r1 = tryJSON<{ data?: { list?: Record<string, unknown>[] } }>(text);
  if (r1?.data?.list?.length) return r1.data.list;
  const r2 = tryJSON<{ list?: Record<string, unknown>[] }>(text);
  if (r2?.list?.length) return r2.list;
  const r3 = tryJSON<{ data?: Record<string, unknown>[] }>(text);
  if (Array.isArray(r3?.data) && r3.data.length) return r3.data;
  const r4 = tryJSON<Record<string, unknown>[]>(text);
  if (Array.isArray(r4)) return r4;
  return [];
}

function parseSong(m: Record<string, unknown>): LxSong {
  const s: LxSong = {
    id: strOf(m, "songmid", "id", "songId", "mid", "hash"),
    name: strOf(m, "name", "title", "songName", "songname"),
    singer: strOf(m, "singer", "artist", "singerName", "singername"),
    album: strOf(m, "albumName", "album"),
    source: strOf(m, "source", "platform"),
    duration: 0,
    cover: strOf(m, "img", "cover", "pic", "albumPic"),
    raw: m,
  };
  const d = strOf(m, "interval", "duration", "dt");
  if (d) s.duration = parseDur(d);
  return s;
}

export async function lxSearch(S: Settings, query: string, source: string, pageIn: number, limitIn: number): Promise<LxSong[]> {
  if (!query) throw new Error("empty query");
  const src = source || "wy";
  const page = pageIn > 0 ? pageIn : 1;
  const limit = limitIn > 0 ? limitIn : 30;
  const text = await lxGet(S, "/api/music/search", {
    source: src,
    name: query,
    type: "song",
    page: String(page),
    limit: String(limit),
  });
  return extractList(text).map(parseSong);
}

export function extractURL(text: string): string {
  const r1 = tryJSON<{ data?: string }>(text);
  if (typeof r1?.data === "string" && r1.data.startsWith("http")) return r1.data;
  const r2 = tryJSON<{ data?: { url?: string } }>(text);
  if (r2?.data?.url) return r2.data.url;
  const r3 = tryJSON<{ url?: string }>(text);
  if (r3?.url) return r3.url;
  return "";
}

export async function lxGetSongURL(S: Settings, songInfo: Record<string, unknown>, quality: string): Promise<string> {
  const src = strOf(songInfo, "source");
  if (!src) throw new Error("songInfo.source is empty");
  const q = quality || "320k";
  const text = await lxPost(S, "/api/music/url", { songInfo, quality: q }, { "x-user-name": "open" });
  const u = extractURL(text);
  if (u) return u;
  throw new Error(`cannot parse url from lx response: ${truncate(text, 300)}`);
}

export function extractLyric(text: string): string {
  const r1 = tryJSON<{ data?: { lyric?: string; tlyric?: string } }>(text);
  if (r1?.data?.lyric) {
    return r1.data.tlyric ? `${r1.data.lyric}\n${r1.data.tlyric}` : r1.data.lyric;
  }
  const r2 = tryJSON<{ lyric?: string }>(text);
  if (r2?.lyric) return r2.lyric;
  const r3 = tryJSON<{ data?: string }>(text);
  if (typeof r3?.data === "string" && r3.data) return r3.data;
  return "";
}

export async function lxGetLyric(S: Settings, songID: string, source: string): Promise<string> {
  if (!songID) throw new Error("empty songID");
  const text = await lxGet(S, "/api/music/lyric", { source: source || "wy", songId: songID });
  return extractLyric(text);
}

function bioFromMap(m: Record<string, unknown> | null | undefined): string {
  if (!m) return "";
  for (const k of ["desc", "briefDesc", "biography"]) {
    const v = m[k];
    if (typeof v === "string" && v.trim()) return cleanBio(v);
  }
  const intro = m["introduction"];
  if (Array.isArray(intro) && intro.length) {
    const first = intro[0] as Record<string, unknown>;
    const txt = first?.["txt"];
    if (typeof txt === "string" && txt.trim()) return cleanBio(txt);
  }
  return "";
}

function cleanBio(s: string): string {
  return s
    .replace(/<[^>]+>/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n\n\n/g, "\n\n")
    .trim();
}

function picFromMap(m: Record<string, unknown> | null | undefined): string {
  if (!m) return "";
  for (const k of ["pic", "avatar", "img", "cover", "picUrl", "singerPic"]) {
    const v = m[k];
    if (typeof v === "string" && v) return v;
  }
  return "";
}

function normalizePic(pic: string): string {
  if (!pic) return "";
  let p = pic.replace("R300x300M000", "R500x500M000").replace("R800x800M000", "R500x500M000");
  if (p.startsWith("http://")) p = "https://" + p.slice("http://".length);
  return p;
}

async function lxSingerTwoStep(S: Settings, name: string, source: string): Promise<SingerDetail> {
  const text = await lxGet(S, "/api/music/search", {
    source,
    name,
    type: "singer",
    limit: "5",
  });
  const raws = extractList(text);
  if (!raws.length) throw new Error(`no singer result for "${name}"`);
  let hit = raws.find((m) => m["name"] === name) ?? raws[0];

  const mid = strOf(hit, "mid", "singerMid", "singer_mid", "id");
  let pic = normalizePic(strOf(hit, "picUrl", "pic", "img", "avatar"));
  const matchedName = strOf(hit, "name") || name;

  if (!mid) return { name: matchedName, pic, bio: "", source };

  let bio = "";
  const body2 = tryJSON<Record<string, unknown>>(
    await lxGet(S, "/api/music/artistDetail", { id: mid, source }).catch(() => ""),
  );
  if (body2) {
    const data = body2["data"] as Record<string, unknown> | undefined;
    bio = bioFromMap(body2) || bioFromMap(data);
    const p2 = picFromMap(body2) || picFromMap(data);
    if (p2) pic = normalizePic(p2);
  }
  return { name: matchedName, pic, bio, mid, source };
}

export async function lxSingerDetail(env: Env, S: Settings, name: string, fresh = false): Promise<SingerDetail> {
  if (!name) throw new Error("empty name");
  if (!fresh) {
    const c = await loadArtist(env, name);
    if (c && c.pic && Date.now() - c.updatedAt < ARTIST_TTL) {
      return { name, pic: c.pic, bio: c.bio, source: c.source };
    }
  }
  let lastErr: Error | null = null;
  for (const src of ["tx", "wy"]) {
    try {
      const d = await lxSingerTwoStep(S, name, src);
      if (d.pic || d.bio) {
        await saveArtist(env, name, d.pic, d.bio, src);
        return d;
      }
    } catch (e) {
      lastErr = e as Error;
    }
  }
  if (lastErr) throw lastErr;
  return { name, pic: "", bio: "", source: "none" };
}

// ============ NCM（网易云 node 服务，端口自 internal/ncm） ============

export class NcmClient {
  constructor(
    private env: Env,
    private S: Settings,
  ) {}

  private async get(path: string, params: Record<string, string>): Promise<unknown> {
    const u = `${this.S.ncmURL()}${path}?${new URLSearchParams(params).toString()}`;
    const resp = await fetchT(u, { headers: { "user-agent": "musicon-go/1.0" } }, 15000);
    const text = (await resp.text()).slice(0, 8 << 20);
    if (resp.status !== 200) throw new Error(`ncm http ${resp.status}: ${truncate(text, 200)}`);
    const j = tryJSON(text);
    if (j === null) throw new Error(`ncm: invalid json: ${truncate(text, 200)}`);
    return j;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const resp = await fetchT(`${this.S.ncmURL()}/cloudsearch?keywords=test&type=1&limit=1`, {}, 8000);
      await resp.text();
      return resp.status === 200;
    } catch {
      return false;
    }
  }

  async getSongURL(songID: string): Promise<string> {
    if (!songID) throw new Error("empty songID");
    const j = (await this.get("/song/url", { id: songID })) as {
      data?: Array<{ url?: string }>;
    };
    const u = j?.data?.[0]?.url ?? "";
    if (!u) throw new Error("ncm: no url returned");
    return u;
  }

  private async searchArtistID(name: string): Promise<string> {
    const j = (await this.get("/cloudsearch", { keywords: name, type: "100", limit: "5" })) as {
      result?: { artists?: Record<string, unknown>[] };
    };
    const artists = j?.result?.artists ?? [];
    if (!artists.length) throw new Error(`ncm: artist "${name}" not found`);
    const exact = artists.find((a) => strOf(a, "name") === name);
    return strOf(exact ?? artists[0], "id");
  }

  private async fetchArtistDetail(
    id: string,
  ): Promise<{ name: string; pic: string; bio: string; alias: string }> {
    if (!id) throw new Error("empty artist id");
    const j = (await this.get("/artist/detail", { id })) as {
      data?: {
        artist?: {
          name?: string;
          avatar?: string;
          cover?: string;
          briefDesc?: string;
          alias?: string[];
        };
      };
    };
    const a = j?.data?.artist;
    let pic = a?.avatar || a?.cover || "";
    let bio = a?.briefDesc || "";
    if (!bio) {
      try {
        const d = (await this.get("/artist/desc", { id })) as { briefDesc?: string };
        bio = d?.briefDesc || "";
      } catch {
        /* 忽略 */
      }
    }
    return { name: a?.name || "", pic, bio, alias: (a?.alias || []).join("、") };
  }

  async getArtistDetail(name: string): Promise<{ name: string; pic: string; bio: string }> {
    if (!name) throw new Error("empty name");
    const c = await loadArtist(this.env, name);
    if (c && c.pic && Date.now() - c.updatedAt < ARTIST_TTL) {
      return { name, pic: c.pic, bio: c.bio };
    }
    const id = await this.searchArtistID(name);
    const d = await this.fetchArtistDetail(id);
    const out = { name: d.name || name, pic: d.pic, bio: d.bio };
    if (d.pic || d.bio) await saveArtist(this.env, name, d.pic, d.bio, "ncm");
    return out;
  }
}

export function ncmClient(env: Env, S: Settings): NcmClient {
  return new NcmClient(env, S);
}

export { num };

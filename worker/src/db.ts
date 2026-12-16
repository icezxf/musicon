import type { Env, PlaylistRow, SongRow } from "./types";

export const SONG_COLUMNS =
  "id,title,artist,album,album_artist,genre,fmt,dur,path,provider_id,cover_path,cover_art,plays,track_number,disc_number,year,composer,bitrate,sample_rate,channels,file_size,isrc,bpm,source_id,company,album_description";

/** 列表不返回 lyrics（前端只用 /api/songs/{id}/lyric），省 D1 读取和带宽 */
const SONG_COLUMNS_NO_LYRIC = `${SONG_COLUMNS}, '' AS lyrics`;

// ============ 歌曲 ============

export async function listSongs(
  env: Env,
  username: string,
  role: string,
  withLyrics = false,
): Promise<SongRow[]> {
  const cols = withLyrics ? `${SONG_COLUMNS}, lyrics` : SONG_COLUMNS_NO_LYRIC;
  if (role === "admin") {
    const r = await env.DB.prepare(
      `SELECT ${cols} FROM songs ORDER BY updated_at DESC`,
    ).all<SongRow>();
    return r.results || [];
  }
  const allowed = await getUserSources(env, username);
  if (allowed.length === 0) {
    const r = await env.DB.prepare(
      `SELECT ${cols} FROM songs WHERE source_id='' ORDER BY updated_at DESC`,
    ).all<SongRow>();
    return r.results || [];
  }
  const ph = allowed.map(() => "?").join(",");
  const r = await env.DB.prepare(
    `SELECT ${cols} FROM songs WHERE source_id='' OR source_id IN (${ph}) ORDER BY updated_at DESC`,
  )
    .bind(...allowed)
    .all<SongRow>();
  return r.results || [];
}

/** 播放路径只要少数几列，避免把整段歌词一起读出来 */
type StreamSong = Pick<SongRow, "id" | "path" | "provider_id" | "fmt" | "source_id" | "title" | "artist" | "album">;
const streamSongCache = new Map<string, { s: StreamSong; at: number }>();

export async function getSongForStream(env: Env, id: string): Promise<StreamSong | null> {
  const c = streamSongCache.get(id);
  if (c && Date.now() - c.at < 15_000) return c.s;
  const s = await env.DB.prepare("SELECT id,path,provider_id,fmt,source_id,title,artist,album FROM songs WHERE id=?")
    .bind(id)
    .first<StreamSong>();
  if (s) streamSongCache.set(id, { s, at: Date.now() });
  return s;
}

export async function getSong(env: Env, id: string): Promise<SongRow | null> {
  return await env.DB.prepare(`SELECT ${SONG_COLUMNS}, lyrics FROM songs WHERE id=?`)
    .bind(id)
    .first<SongRow>();
}

export async function countSongs(env: Env): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM songs").first<{ n: number }>();
  return r?.n ?? 0;
}

const UPSERT_SONG_SQL = `
  INSERT INTO songs (
    id,title,artist,album,album_artist,genre,fmt,dur,path,provider_id,
    cover_path,cover_art,lyrics,track_number,disc_number,year,composer,
    bitrate,sample_rate,channels,file_size,isrc,bpm,source_id,mtime,company,album_description
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET
    title=excluded.title, artist=excluded.artist, album=excluded.album,
    album_artist=excluded.album_artist, genre=excluded.genre, fmt=excluded.fmt,
    dur=excluded.dur, path=excluded.path, provider_id=excluded.provider_id,
    cover_path=CASE WHEN excluded.cover_path!='' THEN excluded.cover_path ELSE songs.cover_path END,
    cover_art=CASE WHEN excluded.cover_art!='' THEN excluded.cover_art ELSE songs.cover_art END,
    lyrics=CASE WHEN excluded.lyrics!='' THEN excluded.lyrics ELSE songs.lyrics END,
    track_number=excluded.track_number, disc_number=excluded.disc_number,
    year=excluded.year, composer=excluded.composer,
    bitrate=excluded.bitrate, sample_rate=excluded.sample_rate,
    channels=excluded.channels, file_size=excluded.file_size,
    isrc=excluded.isrc, bpm=excluded.bpm,
    source_id=CASE WHEN excluded.source_id!='' THEN excluded.source_id ELSE songs.source_id END,
    mtime=CASE WHEN excluded.mtime!='' THEN excluded.mtime ELSE songs.mtime END,
    company=CASE WHEN excluded.company!='' THEN excluded.company ELSE songs.company END,
    album_description=CASE WHEN excluded.album_description!='' THEN excluded.album_description ELSE songs.album_description END,
    updated_at=CURRENT_TIMESTAMP`;

function songStmt(env: Env, s: Partial<SongRow>): D1PreparedStatement {
  return env.DB.prepare(UPSERT_SONG_SQL).bind(
    s.id ?? "",
    s.title ?? "",
    s.artist ?? "",
    s.album ?? "",
    s.album_artist ?? "",
    s.genre ?? "",
    s.fmt ?? "",
    s.dur ?? 0,
    s.path ?? "",
    s.provider_id ?? "",
    s.cover_path ?? "",
    s.cover_art ?? "",
    s.lyrics ?? "",
    s.track_number ?? 0,
    s.disc_number ?? 0,
    s.year ?? 0,
    s.composer ?? "",
    s.bitrate ?? 0,
    s.sample_rate ?? 0,
    s.channels ?? 0,
    s.file_size ?? 0,
    s.isrc ?? "",
    s.bpm ?? 0,
    s.source_id ?? "",
    s.mtime ?? "",
    s.company ?? "",
    s.album_description ?? "",
  );
}

export async function upsertSongs(env: Env, songs: Partial<SongRow>[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < songs.length; i += 40) {
    const chunk = songs.slice(i, i + 40);
    await env.DB.batch(chunk.map((s) => songStmt(env, s)));
    n += chunk.length;
  }
  return n;
}

export async function updateSong(env: Env, id: string, fields: Record<string, string>): Promise<void> {
  const allowed = ["title", "artist", "album", "album_artist", "genre", "lyrics", "cover_art", "composer"];
  const sets: string[] = [];
  const args: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!allowed.includes(k)) continue;
    sets.push(`${k}=?`);
    args.push(v);
  }
  if (!sets.length) return;
  await env.DB.prepare(`UPDATE songs SET ${sets.join(", ")}, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .bind(...args, id)
    .run();
}

export async function deleteSongs(env: Env, ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const ph = chunk.map(() => "?").join(",");
    const affected = await env.DB.prepare(
      `SELECT DISTINCT playlist_id FROM playlist_tracks WHERE song_id IN (${ph})`,
    )
      .bind(...chunk)
      .all<{ playlist_id: string }>();
    const stmts = [
      env.DB.prepare(`DELETE FROM playlist_tracks WHERE song_id IN (${ph})`).bind(...chunk),
      env.DB.prepare(`DELETE FROM play_history WHERE song_id IN (${ph})`).bind(...chunk),
      env.DB.prepare(`DELETE FROM songs WHERE id IN (${ph})`).bind(...chunk),
      ...(affected.results || []).map((a) =>
        env.DB.prepare(
          `UPDATE playlists SET
             song_count=(SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id=?),
             duration=(SELECT COALESCE(SUM(s.dur),0) FROM playlist_tracks pt JOIN songs s ON s.id=pt.song_id WHERE pt.playlist_id=?),
             updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        ).bind(a.playlist_id, a.playlist_id, a.playlist_id),
      ),
    ];
    await env.DB.batch(stmts);
  }
}

/** 给 Actions 做增量用：只回 id/path/file_size/mtime */
export async function songIndex(env: Env): Promise<Array<{ id: string; path: string; file_size: number; mtime: string }>> {
  const r = await env.DB.prepare("SELECT id, path, file_size, mtime FROM songs").all<{
    id: string;
    path: string;
    file_size: number;
    mtime: string;
  }>();
  return r.results || [];
}

// ============ 歌单 ============

export async function listPlaylists(env: Env, username: string, role: string): Promise<PlaylistRow[]> {
  const r = await env.DB.prepare(
    "SELECT id,name,comment,owner,public,is_readonly,song_count,duration FROM playlists ORDER BY updated_at DESC",
  ).all<PlaylistRow>();
  const all = r.results || [];
  if (role === "admin") return all;
  return all.filter((p) => p.owner === username || p.public === 1);
}

export function playlistJSON(p: PlaylistRow) {
  return {
    id: p.id,
    name: p.name,
    comment: p.comment,
    owner: p.owner,
    public: p.public === 1,
    is_readonly: p.is_readonly === 1,
    song_count: p.song_count,
    duration: p.duration,
  };
}

export async function getPlaylist(env: Env, id: string): Promise<PlaylistRow | null> {
  return await env.DB.prepare(
    "SELECT id,name,comment,owner,public,is_readonly,song_count,duration FROM playlists WHERE id=?",
  )
    .bind(id)
    .first<PlaylistRow>();
}

export async function getPlaylistSongs(
  env: Env,
  id: string,
  user?: string,
  role?: string,
): Promise<SongRow[]> {
  const r = await env.DB.prepare(
    `SELECT s.id,s.title,s.artist,s.album,s.album_artist,s.genre,s.fmt,s.dur,s.path,s.provider_id,
            s.cover_path,s.cover_art,s.plays,s.track_number,s.disc_number,s.year,s.composer,s.bitrate,
            s.sample_rate,s.channels,s.file_size,s.isrc,s.bpm,s.source_id,'' AS lyrics
     FROM playlist_tracks pt JOIN songs s ON s.id = pt.song_id
     WHERE pt.playlist_id=? ORDER BY pt.sort_order, pt.id`,
  )
    .bind(id)
    .all<SongRow>();
  let rows = r.results || [];
  // 非管理员：歌单里不能泄露他没有授权访问的音源歌曲
  if (user && role !== "admin") {
    const allowed = new Set(await getUserSources(env, user));
    rows = rows.filter((x) => !x.source_id || allowed.has(x.source_id));
  }
  return rows;
}

export async function createPlaylist(
  env: Env,
  name: string,
  comment: string,
  owner: string,
  isPublic: boolean,
  id: string,
): Promise<void> {
  await env.DB.prepare("INSERT INTO playlists(id,name,comment,owner,public) VALUES(?,?,?,?,?)")
    .bind(id, name, comment, owner, isPublic ? 1 : 0)
    .run();
}

export async function deletePlaylist(env: Env, id: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM playlist_tracks WHERE playlist_id=?").bind(id),
    env.DB.prepare("DELETE FROM playlists WHERE id=?").bind(id),
  ]);
}

export async function addSongsToPlaylist(env: Env, plId: string, songIDs: string[]): Promise<void> {
  const pl = await getPlaylist(env, plId);
  if (!pl) throw new Error("playlist not found");
  const maxRow = await env.DB.prepare(
    "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM playlist_tracks WHERE playlist_id=?",
  )
    .bind(plId)
    .first<{ next: number }>();
  let next = maxRow?.next ?? 0;
  const stmts: D1PreparedStatement[] = [];
  for (const sid of songIDs) {
    stmts.push(
      env.DB.prepare("INSERT OR IGNORE INTO playlist_tracks(playlist_id,song_id,sort_order) VALUES(?,?,?)").bind(
        plId,
        sid,
        next++,
      ),
    );
  }
  stmts.push(
    env.DB.prepare(
      `UPDATE playlists SET
         song_count=(SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id=?),
         duration=(SELECT COALESCE(SUM(s.dur),0) FROM playlist_tracks pt JOIN songs s ON s.id=pt.song_id WHERE pt.playlist_id=?),
         updated_at=CURRENT_TIMESTAMP WHERE id=?`,
    ).bind(plId, plId, plId),
  );
  for (let i = 0; i < stmts.length; i += 40) {
    await env.DB.batch(stmts.slice(i, i + 40));
  }
}

export async function removeSongsFromPlaylist(env: Env, plId: string, songIDs: string[]): Promise<void> {
  if (!songIDs.length) return;
  const ph = songIDs.map(() => "?").join(",");
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM playlist_tracks WHERE playlist_id=? AND song_id IN (${ph})`).bind(plId, ...songIDs),
    env.DB.prepare(
      `UPDATE playlists SET
         song_count=(SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id=?),
         duration=(SELECT COALESCE(SUM(s.dur),0) FROM playlist_tracks pt JOIN songs s ON s.id=pt.song_id WHERE pt.playlist_id=?),
         updated_at=CURRENT_TIMESTAMP WHERE id=?`,
    ).bind(plId, plId, plId),
  ]);
}

// ============ 播放历史 ============

export async function recordPlay(env: Env, songID: string, source: string, client: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO play_history(song_id,source,client) VALUES(?,?,?)").bind(songID, source, client),
    env.DB.prepare("UPDATE songs SET plays=plays+1 WHERE id=?").bind(songID),
  ]);
  // 旧历史只保留最近 2000 条，防止表无限增长
  await env.DB.prepare(
    "DELETE FROM play_history WHERE id NOT IN (SELECT id FROM play_history ORDER BY id DESC LIMIT 2000)",
  ).run();
}

export async function recentPlays(env: Env, limit: number): Promise<Record<string, unknown>[]> {
  const r = await env.DB.prepare(
    `SELECT ph.id, ph.song_id, ph.played_at, s.title, s.artist
     FROM play_history ph JOIN songs s ON s.id=ph.song_id
     ORDER BY ph.played_at DESC LIMIT ?`,
  )
    .bind(limit)
    .all<{ id: number; song_id: string; played_at: string; title: string; artist: string }>();
  return (r.results || []).map((x) => ({
    id: x.id,
    song_id: x.song_id,
    played_at: x.played_at,
    title: x.title,
    artist: x.artist,
  }));
}

// ============ 扫描任务 ============

export async function createScanTask(
  env: Env,
  id: string,
  path: string,
  mode: string,
  source: string,
  sourceID = "",
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO scan_tasks(id,path,mode,source,source_id,status) VALUES(?,?,?,?,?,'running')",
  )
    .bind(id, path, mode, source, sourceID)
    .run();
  await env.DB.prepare(
    "DELETE FROM scan_tasks WHERE rowid NOT IN (SELECT rowid FROM scan_tasks ORDER BY created_at DESC, rowid DESC LIMIT 100)",
  ).run();
}

export async function setTaskProgress(env: Env, id: string, total: number, processed: number): Promise<void> {
  if (!id) return;
  await env.DB.prepare("UPDATE scan_tasks SET total=?, processed=? WHERE id=?").bind(total, processed, id).run();
}

export async function setTaskStatus(
  env: Env,
  id: string,
  status: string,
  count?: number,
): Promise<void> {
  if (count === undefined) {
    await env.DB.prepare("UPDATE scan_tasks SET status=? WHERE id=?").bind(status, id).run();
  } else {
    await env.DB.prepare("UPDATE scan_tasks SET status=?, count=? WHERE id=?").bind(status, count, id).run();
  }
}

export async function listScanTasks(env: Env, limit: number): Promise<Record<string, unknown>[]> {
  const r = await env.DB.prepare(
    "SELECT id,path,mode,count,total,processed,status,source,created_at FROM scan_tasks ORDER BY created_at DESC LIMIT ?",
  )
    .bind(limit)
    .all<{
      id: string;
      path: string;
      mode: string;
      count: number;
      total: number;
      processed: number;
      status: string;
      source: string;
      created_at: string;
    }>();
  return (r.results || []).map((t) => ({
    id: t.id,
    path: t.path,
    mode: t.mode,
    count: t.count,
    total: t.total,
    processed: t.processed,
    status: t.status,
    source: t.source,
    created_at: t.created_at,
  }));
}

// ============ 歌手缓存 ============

export interface ArtistCacheEntry {
  pic: string;
  bio: string;
  source: string;
  updatedAt: number;
}

export async function loadArtist(env: Env, name: string): Promise<ArtistCacheEntry | null> {
  const row = await env.DB.prepare("SELECT pic, bio, source, updated_at FROM artist_cache WHERE name=?")
    .bind(name)
    .first<{ pic: string; bio: string; source: string; updated_at: string }>();
  if (!row) return null;
  let t = Date.parse(row.updated_at.replace(" ", "T") + "Z");
  if (Number.isNaN(t)) t = Date.parse(row.updated_at);
  if (Number.isNaN(t)) return null;
  return { pic: row.pic, bio: row.bio, source: row.source, updatedAt: t };
}

export async function saveArtist(env: Env, name: string, pic: string, bio: string, source: string): Promise<void> {
  if (!name) return;
  await env.DB.prepare(
    `INSERT INTO artist_cache(name, pic, bio, source) VALUES(?,?,?,?)
     ON CONFLICT(name) DO UPDATE SET pic=excluded.pic, bio=excluded.bio, source=excluded.source, updated_at=CURRENT_TIMESTAMP`,
  )
    .bind(name, pic, bio, source)
    .run();
}

export async function clearArtistCache(env: Env, name: string): Promise<void> {
  await env.DB.prepare("DELETE FROM artist_cache WHERE name=?").bind(name).run();
}

// ============ 音源 ============

export interface SourceRow {
  id: string;
  name: string;
  provider_id: string;
  path: string;
  created_at: string;
}
export interface SourcePathRow {
  id: string;
  source_id: string;
  provider_id: string;
  path: string;
  sort_order: number;
}

async function loadSourcePaths(env: Env, sourceID: string): Promise<SourcePathRow[]> {
  const r = await env.DB.prepare(
    "SELECT id, source_id, provider_id, path, COALESCE(sort_order,0) AS sort_order FROM source_paths WHERE source_id=? ORDER BY sort_order, id",
  )
    .bind(sourceID)
    .all<SourcePathRow>();
  return r.results || [];
}

function sourceJSON(s: SourceRow, paths: SourcePathRow[]) {
  const out: Record<string, unknown> = { id: s.id, name: s.name, paths, created_at: s.created_at };
  if (s.provider_id) out.provider_id = s.provider_id;
  if (s.path) out.path = s.path;
  return out;
}

export async function listSources(env: Env): Promise<Record<string, unknown>[]> {
  const r = await env.DB.prepare(
    "SELECT id, name, provider_id, path, COALESCE(created_at,'') AS created_at FROM sources ORDER BY created_at DESC",
  ).all<SourceRow>();
  const out: Record<string, unknown>[] = [];
  for (const s of r.results || []) {
    out.push(sourceJSON(s, await loadSourcePaths(env, s.id)));
  }
  return out;
}

export async function getSource(env: Env, id: string): Promise<Record<string, unknown> | null> {
  const s = await env.DB.prepare(
    "SELECT id, name, provider_id, path, COALESCE(created_at,'') AS created_at FROM sources WHERE id=?",
  )
    .bind(id)
    .first<SourceRow>();
  if (!s) return null;
  return sourceJSON(s, await loadSourcePaths(env, s.id));
}

export async function createSource(
  env: Env,
  id: string,
  pathIDs: string[],
  name: string,
  paths: { provider_id: string; path: string }[],
): Promise<void> {
  const first = paths[0] || { provider_id: "", path: "" };
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare("INSERT INTO sources(id,name,provider_id,path) VALUES(?,?,?,?)").bind(
      id,
      name,
      first.provider_id,
      first.path,
    ),
  ];
  paths.forEach((p, i) => {
    stmts.push(
      env.DB.prepare("INSERT INTO source_paths(id,source_id,provider_id,path,sort_order) VALUES(?,?,?,?,?)").bind(
        pathIDs[i],
        id,
        p.provider_id,
        p.path,
        i,
      ),
    );
  });
  await env.DB.batch(stmts);
}

export async function updateSource(
  env: Env,
  id: string,
  pathIDs: string[],
  name: string,
  paths: { provider_id: string; path: string }[],
): Promise<void> {
  const first = paths[0] || { provider_id: "", path: "" };
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare("UPDATE sources SET name=?, provider_id=?, path=? WHERE id=?").bind(
      name,
      first.provider_id,
      first.path,
      id,
    ),
    env.DB.prepare("DELETE FROM source_paths WHERE source_id=?").bind(id),
  ];
  paths.forEach((p, i) => {
    stmts.push(
      env.DB.prepare("INSERT INTO source_paths(id,source_id,provider_id,path,sort_order) VALUES(?,?,?,?,?)").bind(
        pathIDs[i],
        id,
        p.provider_id,
        p.path,
        i,
      ),
    );
  });
  await env.DB.batch(stmts);
}

export async function deleteSource(env: Env, id: string): Promise<void> {
  // 先按歌曲 ID 走 deleteSongs：清歌单曲目、播放历史、重算歌单计数/时长
  const rows = await env.DB.prepare("SELECT id FROM songs WHERE source_id=?").bind(id).all<{ id: string }>();
  const ids = (rows.results || []).map((r) => r.id);
  if (ids.length) await deleteSongs(env, ids);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM source_paths WHERE source_id=?").bind(id),
    env.DB.prepare("DELETE FROM sources WHERE id=?").bind(id),
    env.DB.prepare("DELETE FROM user_sources WHERE source_id=?").bind(id),
    env.DB.prepare("DELETE FROM scan_tasks WHERE source_id=?").bind(id),
  ]);
}

// ============ 用户 ============

const roleCache = new Map<string, { role: string; at: number }>();

export async function getUserRole(env: Env, username: string): Promise<string> {
  if (!username) return "";
  const c = roleCache.get(username);
  if (c && Date.now() - c.at < 10_000) return c.role;
  const r = await env.DB.prepare("SELECT role FROM subsonic_users WHERE username=? AND enabled=1")
    .bind(username)
    .first<{ role: string }>();
  const role = r?.role ?? "";
  roleCache.set(username, { role, at: Date.now() });
  return role;
}

export async function listUsersWithSources(env: Env): Promise<Record<string, unknown>[]> {
  const r = await env.DB.prepare(
    "SELECT username, role, enabled, created_at FROM subsonic_users ORDER BY username",
  ).all<{ username: string; role: string; enabled: number; created_at: string }>();
  const out: Record<string, unknown>[] = [];
  for (const u of r.results || []) {
    out.push({
      username: u.username,
      role: u.role,
      enabled: u.enabled === 1,
      sources: await getUserSources(env, u.username),
      created_at: u.created_at,
    });
  }
  return out;
}

export async function getUserSources(env: Env, username: string): Promise<string[]> {
  if (!username) return [];
  const r = await env.DB.prepare("SELECT source_id FROM user_sources WHERE username=?")
    .bind(username)
    .all<{ source_id: string }>();
  return (r.results || []).map((x) => x.source_id);
}

export async function setUserSources(env: Env, username: string, sourceIDs: string[]): Promise<void> {
  const stmts: D1PreparedStatement[] = [env.DB.prepare("DELETE FROM user_sources WHERE username=?").bind(username)];
  for (const sid of sourceIDs) {
    if (!sid) continue;
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO user_sources(username, source_id) VALUES(?,?)").bind(username, sid));
  }
  await env.DB.batch(stmts);
}

export async function userCanSeeSource(env: Env, username: string, sourceID: string): Promise<boolean> {
  if (!sourceID) return false;
  const role = await getUserRole(env, username);
  if (role === "admin") return true;
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM user_sources WHERE username=? AND source_id=?")
    .bind(username, sourceID)
    .first<{ n: number }>();
  return (r?.n ?? 0) > 0;
}

export async function listSourcesByUser(env: Env, username: string): Promise<Record<string, unknown>[]> {
  const role = await getUserRole(env, username);
  if (role === "admin") return await listSources(env);
  const ids = await getUserSources(env, username);
  if (!ids.length) return [];
  const ph = ids.map(() => "?").join(",");
  const r = await env.DB.prepare(
    `SELECT id, name, provider_id, path, COALESCE(created_at,'') AS created_at FROM sources WHERE id IN (${ph}) ORDER BY created_at DESC`,
  )
    .bind(...ids)
    .all<SourceRow>();
  const out: Record<string, unknown>[] = [];
  for (const s of r.results || []) out.push(sourceJSON(s, await loadSourcePaths(env, s.id)));
  return out;
}

export async function userCanSeeSong(env: Env, username: string, songID: string): Promise<boolean> {
  const role = await getUserRole(env, username);
  if (role === "admin") return true;
  const s = await env.DB.prepare("SELECT source_id FROM songs WHERE id=?").bind(songID).first<{ source_id: string }>();
  if (!s) return false;
  if (!s.source_id) return true;
  return await userCanSeeSource(env, username, s.source_id);
}

export async function getUserPassword(
  env: Env,
  username: string,
): Promise<{ password: string; role: string; enabled: boolean } | null> {
  const r = await env.DB.prepare("SELECT password, role, enabled FROM subsonic_users WHERE username=?")
    .bind(username)
    .first<{ password: string; role: string; enabled: number }>();
  if (!r) return null;
  return { password: r.password, role: r.role, enabled: r.enabled === 1 };
}

// ============ 旧数据清理（扫描后 / 手动 GC） ============

export interface PruneScope {
  provider_id?: string;
  path?: string;
  source_id?: string;
}

/**
 * 按扫描范围清理已不存在的歌曲：scope 内（按 source_id 或 provider+路径前缀）的旧歌，
 * 凡是不在 keepIDs（本次扫描见到的）里的都删掉；走 deleteSongs，连带清歌单曲目/历史/计数。
 */
export async function pruneSongs(
  env: Env,
  scopes: PruneScope[],
  keepIDs: string[],
): Promise<{ deleted: number; scoped: number }> {
  if (!Array.isArray(scopes) || scopes.length === 0) return { deleted: 0, scoped: 0 };
  const keep = new Set(keepIDs || []);
  const rows = await env.DB.prepare("SELECT id, path, provider_id, source_id FROM songs").all<{
    id: string;
    path: string;
    provider_id: string;
    source_id: string;
  }>();
  const scoped: string[] = [];
  for (const r of rows.results || []) {
    let hit = false;
    for (const sc of scopes) {
      if (sc.source_id && r.source_id && r.source_id === sc.source_id) {
        hit = true;
        break;
      }
      if (sc.provider_id && r.provider_id === sc.provider_id) {
        const base = (sc.path || "/").replace(/\/+$/, "") || "/";
        const p = r.path || "";
        if (base === "/" || p === base || p.startsWith(base + "/")) {
          hit = true;
          break;
        }
      }
    }
    if (hit) scoped.push(r.id);
  }
  const toDelete = scoped.filter((id) => !keep.has(id));
  if (toDelete.length) await deleteSongs(env, toDelete);
  return { deleted: toDelete.length, scoped: scoped.length };
}

export interface GcResult {
  orphanPlaylistTracks: number;
  scanTasksDeleted: number;
  playHistoryDeleted: number;
  sessionsDeleted: number;
  artistCacheDeleted: number;
  coversDeleted: number;
}

/** 全面 GC：孤儿歌单曲目、旧任务、旧播放历史、过期会话、无引用歌手缓存、R2 孤儿封面 */
export async function gcAll(env: Env): Promise<GcResult> {
  const changes = (r: unknown) => {
    const meta = (r as { meta?: { changes?: number } })?.meta;
    return typeof meta?.changes === "number" ? meta.changes : 0;
  };

  // 1) 歌单里指向不存在歌曲的行 + 重算全部歌单的计数/时长
  const delTracks = await env.DB.prepare(
    "DELETE FROM playlist_tracks WHERE song_id NOT IN (SELECT id FROM songs)",
  ).run();
  await env.DB.prepare(
    `UPDATE playlists SET
       song_count=(SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id=playlists.id),
       duration=(SELECT COALESCE(SUM(s.dur),0) FROM playlist_tracks pt JOIN songs s ON s.id=pt.song_id WHERE pt.playlist_id=playlists.id)`,
  ).run();

  // 2) 扫描任务只留最近 100 条
  const delTasks = await env.DB.prepare(
    "DELETE FROM scan_tasks WHERE rowid NOT IN (SELECT rowid FROM scan_tasks ORDER BY created_at DESC, rowid DESC LIMIT 100)",
  ).run();

  // 3) 播放历史只留最近 2000 条
  const delPlays = await env.DB.prepare(
    "DELETE FROM play_history WHERE id NOT IN (SELECT id FROM play_history ORDER BY id DESC LIMIT 2000)",
  ).run();

  // 4) 过期登录会话
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const delSess = await env.DB.prepare("DELETE FROM web_sessions WHERE expires_at < ?").bind(now).run();

  // 5) artist_cache 里不再被任何歌曲艺术家引用的条目
  const ac = await env.DB.prepare("SELECT name FROM artist_cache").all<{ name: string }>();
  const sa = await env.DB.prepare("SELECT DISTINCT artist, album_artist FROM songs").all<{
    artist: string;
    album_artist: string;
  }>();
  const artistsText: string[] = [];
  for (const r of sa.results || []) {
    if (r.artist) artistsText.push(r.artist.toLowerCase());
    if (r.album_artist) artistsText.push(r.album_artist.toLowerCase());
  }
  const deadArtists = (ac.results || [])
    .map((r) => r.name)
    .filter((n) => {
      const l = (n || "").toLowerCase();
      return l && !artistsText.some((h) => h.includes(l));
    });
  for (const n of deadArtists) {
    await env.DB.prepare("DELETE FROM artist_cache WHERE name=?").bind(n).run();
  }

  // 6) R2 里不再被任何歌曲引用的封面/缩略图
  const covers = await env.DB.prepare(
    "SELECT DISTINCT cover_path FROM songs WHERE cover_path != ''",
  ).all<{ cover_path: string }>();
  const used = new Set(
    (covers.results || []).map((r) => (r.cover_path || "").split("/").pop() || "").filter(Boolean),
  );
  let coversDeleted = 0;
  let cursor: string | undefined;
  for (;;) {
    const list = cursor ? await env.COVERS.list({ cursor }) : await env.COVERS.list();
    for (const obj of list.objects) {
      const i = obj.key.indexOf("/");
      const name = i >= 0 ? obj.key.slice(i + 1) : obj.key;
      if (!used.has(name)) {
        await env.COVERS.delete(obj.key);
        coversDeleted++;
      }
    }
    if (!list.truncated || !list.cursor) break;
    cursor = list.cursor;
  }

  return {
    orphanPlaylistTracks: changes(delTracks),
    scanTasksDeleted: changes(delTasks),
    playHistoryDeleted: changes(delPlays),
    sessionsDeleted: changes(delSess),
    artistCacheDeleted: deadArtists.length,
    coversDeleted,
  };
}

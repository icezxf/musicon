// D1 schema —— 与 Go 版 internal/db/db.go 的建表语句保持一致，
// 只做了三处调整：1) 新库直接建全列（不再靠 ALTER 兜底）2) 去掉 WAL/busy_timeout pragma
// 3) songs 增加 mtime 列，供 GitHub Actions 增量扫描判断文件是否变化。
// 由 POST /admin/migrate（Bearer INGEST_TOKEN）执行，幂等。

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS songs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  artist TEXT NOT NULL DEFAULT '',
  album TEXT NOT NULL DEFAULT '',
  album_artist TEXT NOT NULL DEFAULT '',
  genre TEXT NOT NULL DEFAULT '',
  fmt TEXT NOT NULL DEFAULT '',
  dur INTEGER NOT NULL DEFAULT 0,
  path TEXT NOT NULL DEFAULT '',
  provider_id TEXT NOT NULL DEFAULT '',
  cover_path TEXT NOT NULL DEFAULT '',
  cover_art TEXT NOT NULL DEFAULT '',
  lyrics TEXT NOT NULL DEFAULT '',
  plays INTEGER NOT NULL DEFAULT 0,
  track_number INTEGER NOT NULL DEFAULT 0,
  disc_number INTEGER NOT NULL DEFAULT 0,
  year INTEGER NOT NULL DEFAULT 0,
  composer TEXT NOT NULL DEFAULT '',
  bitrate INTEGER NOT NULL DEFAULT 0,
  sample_rate INTEGER NOT NULL DEFAULT 0,
  channels INTEGER NOT NULL DEFAULT 0,
  file_size INTEGER NOT NULL DEFAULT 0,
  isrc TEXT NOT NULL DEFAULT '',
  bpm INTEGER NOT NULL DEFAULT 0,
  source_id TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  album_description TEXT NOT NULL DEFAULT '',
  starred INTEGER NOT NULL DEFAULT 0,
  mtime TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_songs_source ON songs(source_id);
CREATE INDEX IF NOT EXISTS idx_songs_updated ON songs(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_songs_path ON songs(path);

CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT '',
  public INTEGER NOT NULL DEFAULT 0,
  is_readonly INTEGER NOT NULL DEFAULT 0,
  song_count INTEGER NOT NULL DEFAULT 0,
  duration INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS playlist_tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  playlist_id TEXT NOT NULL,
  song_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(playlist_id, song_id)
);
CREATE INDEX IF NOT EXISTS idx_pt_playlist ON playlist_tracks(playlist_id);

CREATE TABLE IF NOT EXISTS scan_tasks (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  source_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  count INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  processed INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_scan_created ON scan_tasks(created_at DESC);

CREATE TABLE IF NOT EXISTS subsonic_users (
  username TEXT PRIMARY KEY,
  password TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS web_sessions (
  token TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS artist_cache (
  name TEXT PRIMARY KEY,
  pic TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS play_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  song_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  client TEXT NOT NULL DEFAULT '',
  played_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ph_played ON play_history(played_at DESC);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider_id TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS source_paths (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  path TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_sp_source ON source_paths(source_id);

CREATE TABLE IF NOT EXISTS user_sources (
  username TEXT NOT NULL,
  source_id TEXT NOT NULL,
  PRIMARY KEY (username, source_id)
);

-- Subsonic/Navidrome：专辑与歌手的收藏（歌曲收藏走 songs.starred）
CREATE TABLE IF NOT EXISTS user_favorites (
  username TEXT NOT NULL,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (username, kind, item_id)
);

-- Navidrome 原生接口的登录 token（Workers 无进程内状态，必须落库）
CREATE TABLE IF NOT EXISTS nd_sessions (
  token TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- 139 个人云 host 缓存（路由发现 qryRoutePolicy 一次 0.6~1.7 秒）
CREATE TABLE IF NOT EXISTS drive139_host (
  account TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 139 直链与路径→fileId 缓存：避免每次播放都逐级列目录（实测 5~19 秒）
CREATE TABLE IF NOT EXISTS drive139_cache (
  provider TEXT NOT NULL,
  path TEXT NOT NULL,
  file_id TEXT NOT NULL DEFAULT '',
  file_at INTEGER NOT NULL DEFAULT 0,
  url TEXT NOT NULL DEFAULT '',
  url_expires INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, path)
);

-- 客户端协议诊断日志（最近 500 条滚动）：定位音流等客户端取艺术家/歌词等问题
CREATE TABLE IF NOT EXISTS client_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  protocol TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL DEFAULT '',
  has_subsonic_auth INTEGER NOT NULL DEFAULT 0,
  has_nd_auth INTEGER NOT NULL DEFAULT 0,
  status INTEGER NOT NULL DEFAULT 0,
  bio_len INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT ''
);
`;

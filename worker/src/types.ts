export interface Env {
  DB: D1Database;
  COVERS: R2Bucket;
  ASSETS: Fetcher;

  /** 首次启动时用来创建管理员账号（同 Go 版 WEB_USER/WEB_PASS） */
  WEB_USER?: string;
  WEB_PASS?: string;

  /** GitHub Actions 回写库/扫封面的共享密钥，必填 */
  INGEST_TOKEN?: string;

  /** 可选：让 /api/scan 直接触发扫描 workflow */
  GH_TOKEN?: string;
  GH_REPO?: string;
  GH_WORKFLOW?: string;
  GH_REF?: string;
}

export interface SongRow {
  id: string;
  title: string;
  artist: string;
  album: string;
  album_artist: string;
  genre: string;
  fmt: string;
  dur: number;
  path: string;
  provider_id: string;
  cover_path: string;
  cover_art: string;
  lyrics?: string;
  plays: number;
  track_number: number;
  disc_number: number;
  year: number;
  composer: string;
  bitrate: number;
  sample_rate: number;
  channels: number;
  file_size: number;
  isrc: string;
  bpm: number;
  source_id: string;
  mtime?: string;
  company?: string;
  album_description?: string;
  updated_at?: string;
}

export interface PlaylistRow {
  id: string;
  name: string;
  comment: string;
  owner: string;
  public: number;
  is_readonly: number;
  song_count: number;
  duration: number;
}

export interface AListProviderConfig {
  id: string;
  type: string;
  name?: string;
  config: {
    base_url?: string;
    refresh_username?: string;
    refresh_password?: string;
    token?: string;
    /** 移动云盘（139）的授权串：base64("pc:账号:token|...") */
    authorization?: string;
  };
}

/**
 * 存储驱动的统一门面：调用方只关心「列出目录」「拿直链」，
 * 不关心底下是 AList/OpenList 还是移动云盘（139）。
 */
import { alistClient } from "./alist";
import { Drive139 } from "./drive139";
import type { Settings } from "./settings";
import type { Env } from "./types";

export interface StorageEntry {
  name: string;
  isDir: boolean;
  size: number;
  modified: string;
}

export interface Storage {
  /** 驱动标识，写进日志和 /admin/providers */
  kind: string;
  list(path: string): Promise<StorageEntry[]>;
  /** 返回可播放/可 Range 读取的直链 */
  url(path: string): Promise<string>;
}

class AListStorage implements Storage {
  kind = "alist";
  private client: ReturnType<typeof alistClient>;

  constructor(env: Env, S: Settings, providerId: string) {
    this.client = alistClient(env, S, providerId);
  }

  async list(path: string): Promise<StorageEntry[]> {
    const entries = await this.client.list(path);
    return entries.map((e) => ({
      name: e.name,
      isDir: e.is_dir,
      size: Number(e.size || 0),
      modified: e.modified || "",
    }));
  }

  async url(path: string): Promise<string> {
    return await this.client.getRawURL(path);
  }
}

class Drive139Storage implements Storage {
  kind = "139";
  private drive: Drive139;

  constructor(env: Env, S: Settings, providerId: string) {
    this.drive = new Drive139(env, S, providerId);
  }

  async list(path: string): Promise<StorageEntry[]> {
    const entries = await this.drive.list(path);
    return entries.map((e) => ({ name: e.name, isDir: e.isDir, size: e.size, modified: e.modified }));
  }

  async url(path: string): Promise<string> {
    return await this.drive.url(path);
  }
}

export function storageFor(env: Env, S: Settings, providerId: string): Storage {
  const kind = S.providerType(providerId);
  if (kind === "139" || kind === "mcloud") return new Drive139Storage(env, S, providerId);
  return new AListStorage(env, S, providerId);
}

/** 给扫描器用：哪些 provider 需要走 Worker 代理（非 AList 的没法用 Go 的 AList 客户端） */
export function storageKindOf(S: Settings, providerId: string): string {
  return S.providerType(providerId);
}

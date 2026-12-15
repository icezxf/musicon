import { clearArtistCache, createScanTask, gcAll, listSources, pruneSongs, saveArtist, setTaskProgress, setTaskStatus, songIndex, upsertSongs } from "./db";
import { Drive139 } from "./drive139";
import { checkIngestToken } from "./auth";
import { SCHEMA } from "./schema";
import { Settings } from "./settings";
import { storageFor } from "./storage";
import type { Env } from "./types";
import { fail, json, shortId } from "./util";

/** 按顶层分号拆分 DDL，并去掉整行注释 */
function splitStatements(sql: string): string[] {
  const cleaned = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  return cleaned
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// 只在老库上需要（新库 schema.ts 里已经建好）
const ALTERS = [
  "ALTER TABLE songs ADD COLUMN starred INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE songs ADD COLUMN company TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE songs ADD COLUMN album_description TEXT NOT NULL DEFAULT ''",
];

const COVER_KEY_RE = /^(\d{1,4}\/)?[A-Za-z0-9._-]+\.(jpg|jpeg|png|gif|webp)$/;

/**
 * 只给 GitHub Actions（扫描器）用的接口，用 Bearer INGEST_TOKEN 鉴权。
 * 返回 null 表示不是 /admin/* 路径。
 */
export async function handleAdmin(req: Request, env: Env, url: URL, p: string): Promise<Response | null> {
  if (p !== "/admin" && !p.startsWith("/admin/")) return null;

  if (!env.INGEST_TOKEN) {
    return fail(503, "INGEST_TOKEN 未配置：请 wrangler secret put INGEST_TOKEN");
  }
  if (!checkIngestToken(env, req)) {
    return fail(401, "Unauthorized");
  }

  // 建表（幂等）。D1 没有 ADD COLUMN IF NOT EXISTS，老库补列要单独跑并吞掉"重复列"错误
  if (p === "/admin/migrate" && req.method === "POST") {
    try {
      // 注意：D1 的 exec() 是按行切分语句的，多行 CREATE TABLE 会被截断，
      // 所以这里自己按分号拆开，逐条 prepare().run()。
      for (const stmt of splitStatements(SCHEMA)) {
        await env.DB.prepare(stmt).run();
      }
    } catch (e) {
      // 建表失败时把真实原因带出去，方便定位是哪条 DDL
      return fail(500, { stage: "schema", message: String((e as Error)?.message ?? e) });
    }
    for (const alter of ALTERS) {
      try {
        await env.DB.prepare(alter).run();
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        if (!msg.includes("duplicate column")) {
          return fail(500, { stage: "alter", statement: alter, message: msg });
        }
      }
    }
    return json({ ok: true, migrated: true });
  }

  if (p === "/admin/health") {
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM songs").first<{ n: number }>();
    return json({ ok: true, songs: n?.n ?? 0 });
  }

  // 批量写歌（扫描器主入口）
  if (p === "/admin/ingest" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { songs?: Record<string, unknown>[] } | null;
    const songs = body?.songs;
    if (!Array.isArray(songs) || songs.length === 0) {
      return fail(400, "songs required");
    }
    const count = await upsertSongs(env, songs as never);
    return json({ ok: true, count });
  }

  // 增量索引：扫描器先拿这个判断哪些文件不用重读
  if (p === "/admin/index" && req.method === "GET") {
    const rows = await songIndex(env);
    return json({ songs: rows });
  }

  // 上传封面 / 缩略图。key 形如 abc.jpg 或 96/abc.jpg
  if (p.startsWith("/admin/cover/") && (req.method === "PUT" || req.method === "POST")) {
    const key = decodeURIComponent(p.slice("/admin/cover/".length));
    if (!COVER_KEY_RE.test(key)) return fail(400, "bad cover key");
    const buf = await req.arrayBuffer();
    if (!buf || buf.byteLength === 0) return fail(400, "empty body");
    if (buf.byteLength > 8 * 1024 * 1024) return fail(413, "cover too large");
    const ext = (key.split(".").pop() || "jpg").toLowerCase();
    const type = ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/jpeg";
    await env.COVERS.put(key, buf, { httpMetadata: { contentType: type, cacheControl: "public, max-age=2592000" } });
    return json({ ok: true, key, size: buf.byteLength });
  }

  // 扫描任务：创建 / 回写进度
  if (p === "/admin/tasks" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as {
      path?: string;
      mode?: string;
      source?: string;
      source_id?: string;
    };
    const taskId = shortId("scan");
    await createScanTask(env, taskId, body.path || "", body.mode || "", body.source || "alist-1", body.source_id || "");
    return json({ ok: true, task_id: taskId });
  }
  if (p.startsWith("/admin/tasks/") && (req.method === "PATCH" || req.method === "POST")) {
    const id = decodeURIComponent(p.slice("/admin/tasks/".length));
    const body = (await req.json().catch(() => ({}))) as {
      status?: string;
      total?: number;
      processed?: number;
      count?: number;
    };
    if (typeof body.total === "number" || typeof body.processed === "number") {
      await setTaskProgress(env, id, body.total ?? 0, body.processed ?? 0);
    }
    if (body.status) await setTaskStatus(env, id, body.status, body.count);
    return json({ ok: true });
  }

  // 刮削结果回写（歌手头像/简介缓存）
  if (p === "/admin/artist" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as {
      name?: string;
      pic?: string;
      bio?: string;
      source?: string;
      refresh?: boolean;
    };
    if (!body.name) return fail(400, "name required");
    if (body.refresh) await clearArtistCache(env, body.name);
    await saveArtist(env, body.name, body.pic || "", body.bio || "", body.source || "scanner");
    return json({ ok: true });
  }

  if (p === "/admin/sources" && req.method === "GET") {
    const { listSources } = await import("./db");
    return json({ sources: await listSources(env) });
  }

  // ---------- 扫描器专用：非 AList 的驱动（如移动云盘 139）由 Worker 代为访问 ----------
  if (p === "/admin/providers" && req.method === "GET") {
    const S = await Settings.load(env);
    return json({
      providers: S.providerList().map((x) => ({ id: x.id, type: x.type || "alist", name: x.name || x.id })),
    });
  }

  if (p === "/admin/storage/list" && req.method === "GET") {
    const S = await Settings.load(env);
    const provider = url.searchParams.get("provider") || "alist-1";
    const path = url.searchParams.get("path") || "/";
    try {
      return json({ entries: await storageFor(env, S, provider).list(path) });
    } catch (e) {
      return fail(502, String((e as Error)?.message ?? e));
    }
  }

  if (p === "/admin/storage/url" && req.method === "GET") {
    const S = await Settings.load(env);
    const provider = url.searchParams.get("provider") || "alist-1";
    const path = url.searchParams.get("path") || "";
    if (!path) return fail(400, "path required");
    try {
      return json({ url: await storageFor(env, S, provider).url(path) });
    } catch (e) {
      return fail(502, String((e as Error)?.message ?? e));
    }
  }

  // 扫描结束后：按扫描范围清理已删除的歌曲（keep_ids 是本次见到的）
  if (p === "/admin/prune" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as {
      scopes?: { provider_id?: string; path?: string; source_id?: string }[];
      keep_ids?: string[];
    } | null;
    if (!body || !Array.isArray(body.scopes) || body.scopes.length === 0) {
      return fail(400, "scopes required");
    }
    try {
      return json(await pruneSongs(env, body.scopes, body.keep_ids || []));
    } catch (e) {
      return fail(500, String((e as Error)?.message ?? e));
    }
  }

  // 全面 GC：孤儿歌单曲目、旧任务、旧播放历史、过期会话、无引用歌手缓存、R2 孤儿封面
  if (p === "/admin/warm139" && req.method === "POST") {
    const S = await Settings.load(env);
    const body = (await req.json().catch(() => ({}))) as { paths?: { provider?: string; path?: string }[] };
    const targets: { provider: string; path: string }[] = [];
    if (Array.isArray(body.paths) && body.paths.length) {
      for (const x of body.paths) if (x?.provider && x?.path) targets.push({ provider: x.provider, path: x.path });
    } else {
      for (const src of await listSources(env)) {
        for (const x of ((src.paths as Array<Record<string, unknown>>) || [])) {
          const pid = String(x.provider_id || "");
          const pth = String(x.path || "");
          if (pid && pth && S.providerType(pid) === "139") targets.push({ provider: pid, path: pth });
        }
      }
    }
    const results: Record<string, unknown>[] = [];
    for (const t of targets) {
      try {
        const count = await new Drive139(env, S, t.provider).warmFolder(t.path);
        results.push({ ...t, count });
      } catch (e) {
        results.push({ ...t, error: String((e as Error)?.message ?? e) });
      }
    }
    return json({ results });
  }

  if (p === "/admin/logs" && req.method === "GET") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 100), 1), 500);
    const rows = await env.DB.prepare(
      "SELECT id,created_at,protocol,method,path,query,has_subsonic_auth AS sub_auth,has_nd_auth AS nd_auth,status,bio_len,note FROM client_log ORDER BY id DESC LIMIT ?",
    ).bind(limit).all();
    return json({ logs: rows.results || [] });
  }
  if (p === "/admin/logs" && req.method === "DELETE") {
    await env.DB.prepare("DELETE FROM client_log").run();
    return json({ ok: true });
  }

  if (p === "/admin/gc" && (req.method === "POST" || req.method === "GET")) {
    try {
      return json({ ok: true, ...(await gcAll(env)) });
    } catch (e) {
      return fail(500, String((e as Error)?.message ?? e));
    }
  }

  if (p === "/admin/settings" && req.method === "GET") {
    const rows = await env.DB.prepare("SELECT key, value FROM app_settings").all<{ key: string; value: string }>();
    const m: Record<string, string> = {};
    for (const r of rows.results || []) m[r.key] = r.value;
    return json({ settings: m });
  }

  return fail(404, "Not Found");
}

# MusicOn on Cloudflare Workers

前端（`static/index.html`）**一个字没改**，后端从 Go 换成 Worker，扫描+刮削搬到 GitHub Actions。

```
浏览器 ──> Worker (TS) ──> D1        歌曲/歌单/用户/任务/设置
                    └───> R2        封面原图 + 96/500 缩略图
                    └───> 302 跳转  网盘 raw_url（音频不经过 Worker，不花流量费）

GitHub Actions ──> AList/OpenList 遍历 + Range 读文件头 + 解析标签
              ──> Worker /admin/ingest  （批量写 D1）
              ──> R2  /admin/cover/*    （封面 + 缩略图）
              ──> Worker /admin/tasks/* （回写扫描进度）
```

## 架构红线：音频只做 302

音频 stream/download **只返回 302 + Location**，让浏览器/客户端直接从网盘 CDN 拉流。
Worker **不中转任何音频字节、不做任何转码**（这样不花 egress、不撞 CPU 限制）。
封面、头像、元数据不受此约束：封面存 R2、歌手头像可代理、刮削与元数据正常读写。

## 目录

| 路径 | 说明 |
| --- | --- |
| `worker/src/index.ts` | 路由 + 所有 `/api/*` 处理器（对齐 Go 版语义） |
| `worker/src/db.ts` | D1 查询层（移植自 `internal/db/queries.go`） |
| `worker/src/admin.ts` | 只给 Actions 用的 `/admin/*`（Bearer `INGEST_TOKEN`） |
| `worker/src/alist.ts` `lx.ts` | 网盘 / lxserver / NCM 的 HTTP 客户端（薄代理） |
| `worker/src/schema.ts` | 建表语句，`POST /admin/migrate` 幂等执行 |
| `cmd/scanner/main.go` | Actions 里跑的扫描器（复用 `internal/meta` + `internal/alist`） |
| `.github/workflows/scan.yml` | 手动/定时触发扫描 |

## 部署

```bash
cd worker
npm i
npx wrangler d1 create musicon          # 把 database_id 填进 wrangler.toml
npx wrangler r2 bucket create musicon-covers
npx wrangler secret put INGEST_TOKEN    # Actions 回写密钥
npx wrangler secret put WEB_PASS        # 管理员密码
npm run deploy
```

首次部署后建表：

```bash
INGEST_TOKEN=xxx node scripts/migrate.mjs https://<你的域名>
```

## 运行时行为差异（有意为之）

1. **没有常驻协程**：Go 版 `go h.Scan.Run()` 改成——`POST /api/scan` 建任务 + 调 GitHub
   `workflow_dispatch`（配了 `GH_TOKEN`/`GH_REPO` 才会触发），扫描器再回写进度，
   前端照旧轮询 `/api/tasks`。
2. **列表不返回歌词**：`GET /api/songs` 里 `lyrics` 恒为 `""`，前端只用
   `/api/songs/{id}/lyric`，这样可以少读很多 D1 行、少传几百 KB。
3. **缩略图不现算**：Go 版用 `imaging` 现缩；这里由扫描器上传 96/500 两档到 R2，
   Worker 只做对象读取（零 CPU）。
4. **封面地址**：`cover_path` 存 `covers/<sha1>.jpg`，前端 `split('/').pop()` 仍能取到
   文件名，因此 `/api/covers/thumb/96/<file>` 契约不变。
5. **Subsonic / Navidrome 原生接口已移植**：`worker/src/subsonic.ts`（`/rest/*`，JSON+XML 双格式，
   token/`enc:`/明文三种密码方式）和 `worker/src/navidrome.ts`（`/auth/login` + `/api/*` 那套原生 JSON）。
   与 Go 版的差异只有三处：MD5 自己实现（Workers 没有）、封面不再实时缩放（直接用 R2 里预生成的 96/500）、
   Navidrome 的登录 token 落 D1（Go 版是进程内 map，Workers 每个 isolate 独立必须落库）。

## 移动云盘（139）驱动

`worker/src/drive139.ts` 从 `icezxf/rust-em-cf` 的 `src/drives/drive139.ts` 移植（那份来自 LitePan 的 139Cloud）：
自造 `mcloud-sign` 签名、`qryRoutePolicy` 路由发现、`/file/list` 游标分页、`/file/getDownloadUrl` 取直链。
`worker/src/storage.ts` 是对外的统一门面，浏览/播放/存储测试都走它，不再直接依赖 AList。

配置（`storage_providers` JSON 里加一条）：

```json
{ "id": "d139-<账号名>", "type": "139", "name": "移动云盘 <账号名>",
  "config": { "authorization": "<base64 授权串>" } }
```

注意：`static/index.html` 的设置页把类型写死成 `alist/115/quark/quark_tv`，
所以 139 目前只能改 settings JSON 配（前端不改的前提下）。令牌过期前 5 分钟会自动用
`aas.caiyun.feixin.10086.cn` 刷新并写回同一条配置。

扫描器侧：非 AList 驱动由 Go 通过 `/admin/storage/{list,url}` 交给 Worker 执行，
Go 只负责 Range 读文件头 + 解析标签，所以签名逻辑只有 TS 一份。

## 刮削（扫描器侧）

`cmd/scanner` 直接调网易云公开 API（`/api/search/get`、`/api/song/detail`、
`/api/song/lyric`），**不需要 ncm-server、不需要 lxserver、不需要 Worker 参与**。
端点口径参考 [ncm-api-rs](https://github.com/SPlayer-Dev/ncm-api-rs)
（NeteaseCloudMusicApi 的 Rust 1:1 移植），GitHub Actions 里 Go 直接发 HTTPS 请求。

刮削只填空白字段、不覆盖本地标签；置信度门槛：标题归一化相等 + 艺术家有交集 +
时长差 ≤3s，三条不过就放弃（宁缺毋滥，避免把「晴天 (Live)」写成录音室版）。
测试过：假 AList + 真实网易云 → 命中翻唱版「晴天 → RyaVocal」，歌词 1471 字节入库。

## GitHub Secrets

| 名称 | 值 |
| --- | --- |
| `MUSICON_URL` | `https://<worker 域名>` |
| `INGEST_TOKEN` | 与 Worker 上的 secret 一致 |

配了 `GH_TOKEN`（repo + workflow 权限）和 `GH_REPO`（`owner/repo`）之后，网页上点
「扫描」会直接触发 Actions；否则只建任务，需要手动跑 workflow。

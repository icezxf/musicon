// 用法：INGEST_TOKEN=xxx node scripts/migrate.mjs http://127.0.0.1:8787
// 远程：INGEST_TOKEN=xxx node scripts/migrate.mjs https://musicon.<你的子域>.workers.dev
const base = (process.argv[2] || "http://127.0.0.1:8787").replace(/\/+$/, "");
const token = process.env.INGEST_TOKEN || "";
if (!token) {
  console.error("缺少 INGEST_TOKEN 环境变量");
  process.exit(1);
}
const resp = await fetch(`${base}/admin/migrate`, {
  method: "POST",
  headers: { authorization: `Bearer ${token}` },
});
const text = await resp.text();
console.log(resp.status, text);
process.exit(resp.ok ? 0 : 1);

// 把仓库根目录的 static/ 原样搬到 worker/public/，前端文件不做任何改动。
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "..", "static");
const dst = join(here, "..", "public");

if (!existsSync(src)) {
  console.error(`[sync-static] 找不到前端目录: ${src}`);
  process.exit(1);
}

mkdirSync(dst, { recursive: true });
// 只覆盖本脚本负责的两个文件，避免误删手工放置在 public/ 的其它资源
for (const name of ["index.html", "qrcode.min.js"]) {
  const from = join(src, name);
  if (!existsSync(from)) continue;
  const target = join(dst, name);
  if (existsSync(target)) rmSync(target);
  cpSync(from, target);
  console.log(`[sync-static] static/${name} -> worker/public/${name}`);
}

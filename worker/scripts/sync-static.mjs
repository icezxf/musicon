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
// 只清空 index.html，避免误删手工放置的静态资源
const target = join(dst, "index.html");
if (existsSync(target)) rmSync(target);
cpSync(join(src, "index.html"), target);
console.log(`[sync-static] static/index.html -> worker/public/index.html`);

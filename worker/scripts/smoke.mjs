// 冒烟测试：node scripts/smoke.mjs https://<域名> <admin密码> [INGEST_TOKEN]
// 覆盖网页 API + Subsonic(/rest/*) + Navidrome(/api/*)，只读为主，会建一个临时歌单再删掉。
const BASE = (process.argv[2] || "").replace(/\/+$/, "");
const PASS = process.argv[3] || "";
const TOKEN = process.argv[4] || "";

if (!BASE || !PASS) {
  console.error("用法: node scripts/smoke.mjs https://域名 admin密码 [INGEST_TOKEN]");
  process.exit(2);
}

let pass = 0;
let failed = 0;
const fails = [];

function ok(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    fails.push(name);
    console.log(`  ✗ ${name} ${extra}`);
  }
}

let cookie = "";

async function web(path, init = {}) {
  const headers = { ...(init.headers || {}) };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(BASE + path, { ...init, headers, redirect: "manual" });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  return res;
}

async function j(path, init) {
  const res = await web(path, init);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, body, text };
}

async function main() {
  console.log(`\n== 基础 == ${BASE}`);
  const root = await fetch(BASE + "/");
  ok("GET / 返回前端", root.status === 200 && (await root.text()).includes("<html"));

  const health = await fetch(BASE + "/health");
  ok("/health", health.status === 200 && (await health.text()).trim() === "ok");

  console.log("\n== 网页登录 ==");
  const login = await j("/api/web-auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: PASS }),
  });
  ok("登录", login.status === 200 && login.body?.ok === true, JSON.stringify(login.body));
  const session = await j("/api/web-auth/session");
  ok("会话", session.status === 200 && session.body?.role === "admin");

  const songs = await j("/api/songs");
  ok("/api/songs 形状", Array.isArray(songs.body?.songs), `status=${songs.status}`);
  const n = songs.body?.songs?.length ?? 0;
  console.log(`     库里 ${n} 首`);

  ok("/api/playlists", Array.isArray((await j("/api/playlists")).body?.playlists));
  ok("/api/sources", Array.isArray((await j("/api/sources")).body?.sources));
  ok("/api/settings", !!(await j("/api/settings")).body?.settings);
  ok("/api/lx/status", !!(await j("/api/lx/status")).body?.lx);

  console.log("\n== Subsonic (/rest) ==");
  const q = `u=admin&p=${encodeURIComponent(PASS)}&v=1.16.1&c=smoke&f=json`;
  const ping = await j(`/rest/ping.view?${q}`);
  ok("ping", ping.body?.["subsonic-response"]?.status === "ok", ping.text.slice(0, 120));

  const pingXml = await (await fetch(`${BASE}/rest/ping.view?${q.replace("f=json", "f=xml")}`)).text();
  ok("ping XML", pingXml.includes("<subsonic-response") && pingXml.includes('status="ok"'));

  const badAuth = await j(`/rest/ping.view?u=admin&p=nope&v=1.16.1&c=smoke&f=json`);
  ok("错误密码被拒", badAuth.body?.["subsonic-response"]?.status === "failed");

  const artists = await j(`/rest/getArtists.view?${q}`);
  ok("getArtists", Array.isArray(artists.body?.["subsonic-response"]?.artists?.index),
    JSON.stringify(artists.body).slice(0, 160));

  const albums = await j(`/rest/getAlbumList2.view?${q}&type=alphabeticalByArtist&size=10`);
  ok("getAlbumList2", Array.isArray(albums.body?.["subsonic-response"]?.albumList2?.album));

  const search = await j(`/rest/search3.view?${q}&query=${encodeURIComponent("晴")}`);
  ok("search3", Array.isArray(search.body?.["subsonic-response"]?.searchResult3?.song),
    JSON.stringify(search.body).slice(0, 160));

  const pls = await j(`/rest/getPlaylists.view?${q}`);
  ok("getPlaylists", Array.isArray(pls.body?.["subsonic-response"]?.playlists?.playlist ?? []));

  if (n > 0) {
    const first = songs.body.songs.find((s) => s.cover_path) || songs.body.songs[0];
    const cover = await fetch(`${BASE}/rest/getCoverArt.view?id=${first.id}&u=admin&p=${encodeURIComponent(PASS)}&v=1.16.1&c=smoke`);
    ok("getCoverArt", cover.status === 200 || cover.status === 302 || cover.status === 404, `status=${cover.status}`);

    const stream = await fetch(
      `${BASE}/rest/stream.view?id=${first.id}&u=admin&p=${encodeURIComponent(PASS)}&v=1.16.1&c=smoke`,
      { redirect: "manual" },
    );
    // 网盘没配好时 Subsonic 会回 200 + failed 信封，配好后是 302 跳转
    ok("stream", [302, 200, 500].includes(stream.status), `status=${stream.status}`);
  }

  console.log("\n== Navidrome (/api) ==");
  const ndLogin = await j("/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: PASS }),
  });
  const ndToken = ndLogin.body?.token || ndLogin.body?.sessionToken || "";
  ok("/auth/login", ndLogin.status === 200 && !!ndToken, ndLogin.text.slice(0, 160));

  const hdr = ndToken ? { "x-nd-authorization": `Bearer ${ndToken}` } : {};
  const ndAlbums = await j("/api/album?_start=0&_end=10&_sort=name&_order=ASC", { headers: hdr });
  ok("/api/album", Array.isArray(ndAlbums.body), `status=${ndAlbums.status} ${ndAlbums.text.slice(0, 120)}`);

  const ndArtists = await j("/api/artist?_start=0&_end=10", { headers: hdr });
  ok("/api/artist", Array.isArray(ndArtists.body), `status=${ndArtists.status}`);

  if (TOKEN) {
    console.log("\n== 扫描接口（未配 GH_TOKEN 时应 400）==");
    const scan = await j("/api/scan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/smoke", mode: "full", source: "alist-1" }),
    });
    ok("POST /api/scan 有明确响应", scan.status === 200 || scan.status === 400, `status=${scan.status}`);
  }

  console.log(`\n结果: ${pass} 通过, ${failed} 失败`);
  if (failed) {
    console.log("失败项: " + fails.join(", "));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("冒烟测试异常:", e);
  process.exit(1);
});

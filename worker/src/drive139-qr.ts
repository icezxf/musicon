/**
 * 中国移动云盘（139）扫码登录 —— 代码移植自 icezxf/rust-em-cf 的 drive139.ts
 * （那份又来自 LitePan/Ponphil 的 139Cloud）。
 *
 * 独立部署说明：这是**代码移植**，运行时不调用 rust-em-cf、不读它的库、不引用它的文件。
 * musicon 自己发 HTTPS 请求到 139 官方接口，授权结果写进自己的 storage_providers。
 *
 * 流程：qrStart() 生成深链 → 前端画二维码 → 用户用移动云盘 App 扫码确认 →
 *       qrPoll() 轮询拿到 authorization → 写入 musicon 的 provider 配置。
 */
import { md5 } from "./md5";
import type { Settings } from "./settings";
import type { Env } from "./types";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const QR_THIRD_LOGIN = "https://user-njs.yun.139.com/user/thirdlogin";
const QR_PAGE_PREFIX = "https://yun.139.com/w/#/qrcLogin";
const QR_CLIENT_TYPE = 670;
const QR_CPID = 292;
const QR_PIN_TYPE = 21;
const QR_APP_VERSION = "mCloud_4.3.0_536";
const QR_WEB_VERSION = "7.17.9";
const QR_TRANSPORT_KEY = "UqEZkrjCKfa02pP6jntzFmkzOz86zHUC"; // AES-256-CBC（32 字节）
const QR_DATA_KEY = "qPqDw263XgFgL3u8"; // AES-128-ECB（16 字节）
const QR_TIMEOUT = 300;

type QRSession = { ts: number; sid: string; vid: string };

export interface QRStart {
  token: string;
  qrUrl: string;
  expiresIn: number;
}

export interface QRResult {
  status: "waiting" | "success" | "expired" | "failed";
  message: string;
  authorization?: string;
  account?: string;
  providerId?: string;
}

function qrRandom(n: number): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => chars[b % chars.length]).join("");
}

function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str: string): Uint8Array {
  let s = str.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

function pkcs7Pad(data: Uint8Array, block = 16): Uint8Array {
  const n = block - (data.length % block);
  const out = new Uint8Array(data.length + n);
  out.set(data);
  out.fill(n, data.length);
  return out;
}

function pkcs7Unpad(data: Uint8Array): Uint8Array {
  if (!data.length) return data;
  const n = data[data.length - 1];
  if (n <= 0 || n > 16 || n > data.length) return data;
  return data.slice(0, data.length - n);
}

async function aesKey(key: Uint8Array): Promise<CryptoKey> {
  return await crypto.subtle.importKey("raw", key as BufferSource, { name: "AES-CBC" }, false, ["encrypt", "decrypt"]);
}

/**
 * AES-ECB 解密（WebCrypto 无 ECB，用 CBC + 链式 XOR 模拟）。
 * 末尾补一个伪造块，让 WebCrypto 的 PKCS#7 校验通过，再还原每个块的 XOR。
 */
async function aesEcbDecrypt(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await aesKey(key);
  const zero = new Uint8Array(16);
  const n = Math.floor(data.length / 16);
  if (!n) return data;
  const last = data.slice((n - 1) * 16, n * 16);
  const xored = new Uint8Array(16);
  for (let i = 0; i < 16; i++) xored[i] = 0x10 ^ last[i];
  const fake = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: zero }, k, xored)).slice(0, 16);
  const combined = new Uint8Array(data.length + 16);
  combined.set(data);
  combined.set(fake, data.length);
  const dec = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: zero }, k, combined));
  const out = new Uint8Array(data.length);
  for (let i = 0; i < n; i++) {
    const prev = i === 0 ? zero : data.slice((i - 1) * 16, i * 16);
    for (let j = 0; j < 16; j++) out[i * 16 + j] = dec[i * 16 + j] ^ prev[j];
  }
  return out;
}

function scalarToString(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return v ? "true" : "false";
  return "";
}

/** 深度递归查找字段名（支持嵌套 map/数组） */
function findDeep(obj: unknown, keys: string[]): string {
  const want = new Set(keys.map((k) => k.toLowerCase()));
  let found = "";
  const walk = (v: unknown) => {
    if (found) return;
    if (Array.isArray(v)) {
      for (const x of v) {
        walk(x);
        if (found) return;
      }
    } else if (v && typeof v === "object") {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (want.has(k.toLowerCase())) {
          const s = scalarToString(child);
          if (s) {
            found = s;
            return;
          }
        }
      }
      for (const child of Object.values(v as Record<string, unknown>)) {
        walk(child);
        if (found) return;
      }
    }
  };
  walk(obj);
  return found;
}

async function parseQRData(raw: unknown): Promise<Record<string, unknown>> {
  if (raw == null) return {};
  if (typeof raw === "object") return raw as Record<string, unknown>;
  let str = String(raw).trim();
  if (!str) return {};
  if (str.startsWith('"')) {
    try {
      str = JSON.parse(str);
    } catch {
      /* ignore */
    }
  }
  if (str.startsWith("{")) {
    try {
      return JSON.parse(str);
    } catch {
      return {};
    }
  }
  // hex → AES-128-ECB 解密
  try {
    const hex = str.replace(/^0x/i, "");
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    const dec = pkcs7Unpad(await aesEcbDecrypt(new TextEncoder().encode(QR_DATA_KEY), bytes));
    return JSON.parse(new TextDecoder().decode(dec));
  } catch {
    return {};
  }
}

/** 响应体：base64(IV + AES-256-CBC(data))，解出 JSON 信封 */
async function qrDecryptTransport(text: string): Promise<string | null> {
  try {
    let s = text.trim();
    if (s.startsWith('"')) {
      try {
        s = JSON.parse(s);
      } catch {
        /* ignore */
      }
    }
    const raw = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    if (raw.length < 16 || raw.length % 16 !== 0) return null;
    const iv = raw.slice(0, 16);
    const k = await aesKey(new TextEncoder().encode(QR_TRANSPORT_KEY));
    const dec = pkcs7Unpad(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, k, raw.slice(16))));
    return new TextDecoder().decode(dec);
  } catch {
    return null;
  }
}

/** mcloud-sign：排序 JSON → escape → 逐字符排序 → base64 → 两次 md5 */
function goSorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(goSorted);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) out[k] = goSorted((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

function goQueryEscape(s: string): string {
  return encodeURIComponent(s)
    .replace(/!/g, "%21")
    .replace(/\*/g, "%2A")
    .replace(/'/g, "%27")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
}

function calcSign(body: string, ts: string, rand: string): string {
  const sorted = goQueryEscape(body).split("").sort().join("");
  return md5(md5(btoa(sorted)) + md5(`${ts}:${rand}`)).toUpperCase();
}

function randomStr(n: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => chars[b % chars.length]).join("");
}

function beijingTs(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
}

/** 生成二维码深链；token 里带 sid/vid/时间戳（base64url，不加密也不含凭据） */
export function qrStart(): QRStart {
  const sid = qrRandom(16);
  const vid = qrRandom(32);
  const sess: QRSession = { ts: Math.floor(Date.now() / 1000), sid, vid };
  const token = b64urlEncode(new TextEncoder().encode(JSON.stringify(sess)));
  return { token, qrUrl: `${QR_PAGE_PREFIX}?sID=${sid}&dID=${vid}&cType=9`, expiresIn: QR_TIMEOUT };
}

async function sha1Hex(s: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

/** 轮询扫码状态；成功后把 authorization 写进 musicon 自己的 storage_providers */
export async function qrPoll(env: Env, S: Settings, token: string, accountName: string): Promise<QRResult> {
  let sess: QRSession;
  try {
    sess = JSON.parse(new TextDecoder().decode(b64urlDecode(token)));
  } catch {
    return { status: "failed", message: "会话无效" };
  }
  if (!sess.sid || Math.floor(Date.now() / 1000) - sess.ts > QR_TIMEOUT) {
    return { status: "expired", message: "二维码已过期，请重新获取" };
  }

  const body: Record<string, unknown> = {
    msisdn: "",
    random: "",
    dycpwd: sess.sid,
    cpid: QR_CPID,
    clienttype: QR_CLIENT_TYPE,
    version: QR_APP_VERSION,
    pintype: QR_PIN_TYPE,
    secinfo: await sha1Hex(`fetion.com.cn:${sess.sid}`),
    loginMode: "0",
    extInfo: {},
  };
  const plain = JSON.stringify(body);
  // 传输层：IV(16) + AES-256-CBC(body)
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const k = await aesKey(new TextEncoder().encode(QR_TRANSPORT_KEY));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, k, pkcs7Pad(new TextEncoder().encode(plain))));
  const payload = new Uint8Array(iv.length + encrypted.length);
  payload.set(iv);
  payload.set(encrypted, iv.length);

  const ts = beijingTs();
  const rand = randomStr(16);
  const sign = calcSign(plain, ts, rand);
  const headers: Record<string, string> = {
    accept: "application/json, text/plain, */*",
    "content-type": "application/json;charset=UTF-8",
    "mcloud-sign": `${ts},${rand},${sign}`,
    "mcloud-channel": "1000101",
    "mcloud-client": "10701",
    "mcloud-route": "001",
    "mcloud-version": QR_WEB_VERSION,
    "cms-device": "default",
    "inner-hcy-router-https": "1",
    caller: "web",
    origin: "https://yun.139.com",
    referer: "https://yun.139.com/w/",
    "user-agent": UA,
    "x-deviceinfo": `||9|${QR_WEB_VERSION}|chrome|120.0.0.0|${sess.vid}||windows 10||zh-CN|||`,
    "x-yun-client-info": `||9|${QR_WEB_VERSION}|chrome|120.0.0.0|${sess.vid}||windows 10||zh-CN|||dW5kZWZpbmVk||`,
    "hcy-cool-flag": "1",
  };

  try {
    const resp = await fetch(QR_THIRD_LOGIN, {
      method: "POST",
      headers,
      body: JSON.stringify(btoa(String.fromCharCode(...payload))),
      signal: AbortSignal.timeout(20000),
    });
    let text = await resp.text();
    if (!text.trim()) return { status: "waiting", message: "等待扫码" };

    let envelope: Record<string, unknown> | null = null;
    const decrypted = await qrDecryptTransport(text);
    if (decrypted) {
      try {
        envelope = JSON.parse(decrypted);
      } catch {
        /* ignore */
      }
    }
    if (!envelope) {
      try {
        envelope = JSON.parse(text);
      } catch {
        return { status: "waiting", message: "等待扫码" };
      }
    }

    const e = envelope as Record<string, unknown>; // 上面的 if 已保证非 null
    const success = e.success === true || e.success === "true";
    const code = String(e.code ?? "");
    const statusCode = String(e.statusCode ?? "");
    const data = await parseQRData(e.data);
    const hasCreds = Boolean(
      scalarToString(data.account) ||
        scalarToString(data.msisdn) ||
        scalarToString(data.phoneNumber) ||
        scalarToString(data.authToken) ||
        scalarToString(data.token) ||
        findDeep(data, ["account", "msisdn", "phoneNumber", "encryptAccount", "authToken", "token", "accessToken"]),
    );

    if (hasCreds || success || code === "0" || code === "0000" || statusCode === "200") {
      let phoneAcct =
        scalarToString(data.account) ||
        scalarToString(data.msisdn) ||
        scalarToString(data.phoneNumber) ||
        findDeep(data, ["account", "msisdn", "phoneNumber"]);
      const encAcc = scalarToString(data.encryptAccount) || findDeep(data, ["encryptAccount"]);
      if (!phoneAcct && encAcc) {
        try {
          phoneAcct = atob(encAcc);
        } catch {
          phoneAcct = encAcc;
        }
      }
      const token2 =
        scalarToString(data.token) ||
        scalarToString(data.authToken) ||
        scalarToString(data.accessToken) ||
        findDeep(data, ["authToken", "token", "accessToken"]);
      if (!phoneAcct || !token2) {
        return { status: "failed", message: "扫码成功但未返回账号或令牌" };
      }

      // 独立部署：授权串写进 musicon 自己的 app_settings.storage_providers
      const authorization = btoa(unescape(encodeURIComponent(`pc:${phoneAcct}:${token2}`)));
      // 防止调用方传入的名称已经带「移动云盘」前缀导致重复
      const rawName = (accountName || phoneAcct).replace(/^移动云盘\s*/i, "").trim() || phoneAcct;
      const providerId = `d139-${rawName}`;
      const list = S.providerList().filter((p) => p.id !== providerId);
      list.push({
        id: providerId,
        type: "139",
        name: `移动云盘 ${rawName}`,
        config: { authorization },
      });
      await S.set(env, "storage_providers", JSON.stringify(list));
      return { status: "success", message: "登录成功", authorization, account: phoneAcct, providerId };
    }

    if (["200059542"].includes(code) || Math.floor(Date.now() / 1000) - sess.ts > QR_TIMEOUT) {
      return { status: "expired", message: "二维码已过期，请重新获取" };
    }
    if (["200059549", "200059543", "200059545", "200059546", "200059547", "9101"].includes(code)) {
      return { status: "failed", message: scalarToString(e.message) || "登录失败" };
    }
    return { status: "waiting", message: "请用移动云盘 App 扫码并在手机上确认" };
  } catch {
    return { status: "waiting", message: "等待扫码" };
  }
}

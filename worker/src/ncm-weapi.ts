/**
 * 网易云 weapi 加密 —— 只用于「取播放直链」。
 *
 * 为什么只有这里要加密：搜索/歌词/详情的老接口（/api/*）明文可读，但取链接口
 * /api/song/enhance/player/url 现在必须走 /weapi/*（双层 AES-CBC + RSA 加密随机密钥）。
 * 算法照搬 ncm-api-rs 的 src/crypto.rs（NeteaseCloudMusicApi 的 Rust 1:1 移植），
 * 并在 Node 里实测能拿到 code 200 的响应。
 *
 * AES 用 WebCrypto（Workers 支持 AES-CBC），RSA 无 padding 用 JS BigInt 模幂。
 */
import { fetchT } from "./util";

const IV = new TextEncoder().encode("0102030405060708");
const PRESET_KEY = new TextEncoder().encode("0CoJUm6Qyw8W8jud");
const BASE62 = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

// RSA 公钥（1024bit，来自 ncm-api-rs），DER SubjectPublicKeyInfo 的 base64
const PUBKEY_DER_B64 =
  "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ37BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvaklV8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44oncaTWz7OBGLbCiK45wIDAQAB";

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 通用 DER TLV 解析：返回 value 与结束位置（不能用固定偏移，长度字段是可变的） */
function derTLV(buf: Uint8Array, pos: number): { v: Uint8Array; end: number } {
  let p = pos;
  p++; // tag（SEQUENCE 0x30 / INTEGER 0x02）
  let len = buf[p++];
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let k = 0; k < n; k++) len = len * 256 + buf[p++];
  }
  return { v: buf.subarray(p, p + len), end: p + len };
}

/** 从 DER SubjectPublicKeyInfo 里抠出 n、e */
function rsaParams(): { n: bigint; e: bigint } {
  const der = base64ToBytes(PUBKEY_DER_B64);
  const spki = derTLV(der, 0); // SubjectPublicKeyInfo SEQUENCE
  const alg = derTLV(spki.v, 0); // AlgorithmIdentifier
  const bitStr = derTLV(spki.v, alg.end); // BIT STRING（首字节是 unused bits）
  const rsaSeq = derTLV(bitStr.v, 1); // RSAPublicKey SEQUENCE（跳过 unused-bits 字节）
  const n = derTLV(rsaSeq.v, 0);
  const e = derTLV(rsaSeq.v, n.end);
  return { n: BigInt("0x" + bytesToHex(n.v)), e: BigInt("0x" + bytesToHex(e.v)) };
}

/** textbook RSA: c = m^e mod n，输出与模数等长的 hex（256 字符） */
function rsaNoPad(reversedKey: string): string {
  const { n, e } = rsaParams();
  let m = BigInt("0x" + bytesToHex(new TextEncoder().encode(reversedKey)));
  let exp = e;
  let c = 1n;
  while (exp > 0n) {
    if (exp & 1n) c = (c * m) % n;
    m = (m * m) % n;
    exp >>= 1n;
  }
  return c.toString(16).padStart(256, "0");
}

async function aesCBCBase64(text: string, key: Uint8Array): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "AES-CBC" }, false, ["encrypt"]);
  const enc = await crypto.subtle.encrypt({ name: "AES-CBC", iv: IV }, cryptoKey, new TextEncoder().encode(text));
  let bin = "";
  const bytes = new Uint8Array(enc);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** weapi 加密：返回 { params, encSecKey }，直接 POST 表单 */
export async function weapi(object: Record<string, unknown>): Promise<URLSearchParams> {
  const secret = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => BASE62[b % BASE62.length]).join("");
  const first = await aesCBCBase64(JSON.stringify(object), PRESET_KEY);
  const params = await aesCBCBase64(first, new TextEncoder().encode(secret));
  const encSecKey = rsaNoPad(secret.split("").reverse().join(""));
  return new URLSearchParams({ params, encSecKey });
}

/** 取播放直链。返回空串表示无可用链接（版权/VIP），由调用方提示 */
export async function weapiSongUrlRaw(songId: string): Promise<{ url: string; code?: number; br?: number }> {
  const body = await weapi({ ids: `[${songId}]`, br: 999000, csrf_token: "" });
  const resp = await fetchT("https://music.163.com/weapi/song/enhance/player/url?csrf_token=", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      referer: "https://music.163.com/",
      origin: "https://music.163.com",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
    },
    body: body.toString(),
  }, 20000);
  const j = (await resp.json()) as { data?: Array<{ url?: string; code?: number; br?: number }> };
  const d = j?.data?.[0];
  return { url: d?.url || "", code: d?.code, br: d?.br };
}

export async function weapiSongUrl(songId: string): Promise<string> {
  const r = await weapiSongUrlRaw(songId);
  return r.url;
}

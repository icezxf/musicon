export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

export function fail(status: number, detail: unknown): Response {
  return json({ detail }, status);
}

/** 与 Go 版 newShortID 一致的形态：prefix-<纳秒>-<低位> */
export function shortId(prefix: string): string {
  const ns = BigInt(Date.now()) * 1000000n + BigInt(Math.floor(Math.random() * 1000000));
  const low = ns & 0xffffn;
  return `${prefix}-${ns}-${low}`;
}

export function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n);
}

export function parseDur(s: string): number {
  if (!s) return 0;
  if (s.includes(":")) {
    const parts = s.split(":");
    if (parts.length === 2) return num(parts[0]) * 60 + num(parts[1]);
    if (parts.length === 3) return num(parts[0]) * 3600 + num(parts[1]) * 60 + num(parts[2]);
  }
  const n = Number.parseInt(s, 10);
  if (!Number.isNaN(n)) return n > 10000 ? Math.floor(n / 1000) : n;
  return 0;
}

export function num(s: string | null | undefined): number {
  const n = Number.parseInt(String(s ?? ""), 10);
  return Number.isNaN(n) ? 0 : n;
}

export function strOf(m: Record<string, unknown> | null | undefined, ...keys: string[]): string {
  if (!m) return "";
  for (const k of keys) {
    const v = m[k];
    if (typeof v === "string" && v !== "") return v;
    if (typeof v === "number") return String(Math.trunc(v));
  }
  return "";
}

export function toArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function toStrings(a: unknown): string[] {
  return toArr(a).filter((x): x is string => typeof x === "string");
}

/** 简易超时 fetch：Workers 没有 per-request 超时，用 AbortSignal 兜住 */
export async function fetchT(url: string, init: RequestInit = {}, ms = 20000): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(t);
  }
}

export function trimRightSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

/** 常量时间比较，避免 token 逐字节泄露 */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

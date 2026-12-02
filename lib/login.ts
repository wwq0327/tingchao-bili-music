// B 站扫码登录。流程与官网一致：
//   generate 拿二维码 → 轮询 poll → 手机确认后响应里带 SESSDATA → 用 nav 校验一次。
// 全程不带旧 Cookie，登录凭证只在本机内存里走一遍，由前端决定是否保存。

import * as bili from './bili';

const PASSPORT = 'https://passport.bilibili.com';
const API = 'https://api.bilibili.com';
// B 站二维码有效期固定 180 秒，到期后 poll 返回 86038。
const QR_TTL_SEC = 180;

const POLL = {
  WAITING: 86101, // 未扫码
  SCANNED: 86090, // 已扫码，等手机确认
  EXPIRED: 86038, // 二维码已过期
};

export interface LoginUser {
  mid: number;
  uname: string;
  face: string;
  vip: boolean;
  vipType: number;
}

export interface QrCode {
  qrcodeKey: string;
  url: string;
  expiresIn: number;
}

export type PollResult =
  | { status: 'waiting' }
  | { status: 'scanned' }
  | { status: 'expired' }
  | { status: 'success'; cookie: string; user: LoginUser };

async function headers(extraCookie = ''): Promise<Record<string, string>> {
  const device = await bili.getDeviceCookie();
  const cookie = [device, extraCookie].filter(Boolean).join('; ');
  return cookie ? { Cookie: cookie } : {};
}

// 把 Set-Cookie 收进 jar，只要 name=value，不关心 domain / path（本进程只在一个域名下用）。
function absorb(jar: Map<string, string>, res: Response): void {
  const headersAny = res.headers as unknown as { getSetCookie?: () => string[] };
  const list = typeof headersAny.getSetCookie === 'function' ? headersAny.getSetCookie() : [];
  for (const line of list) {
    const pair = String(line).split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { code: -1, message: `HTTP ${res.status}: ${text.slice(0, 120)}` }; }
}

export async function createQr(): Promise<QrCode> {
  const res = await bili.httpFetch(`${PASSPORT}/x/passport-login/web/qrcode/generate`, { headers: await headers() });
  const json = await readJson(res);
  if (json.code !== 0 || !json.data?.qrcode_key) {
    throw new bili.BiliError(`获取登录二维码失败（${json.code}）：${json.message || '未知错误'}`, { code: 'NETWORK', kind: 'retry' });
  }
  return { qrcodeKey: json.data.qrcode_key, url: json.data.url, expiresIn: QR_TTL_SEC };
}

export async function pollQr(qrcodeKey: string): Promise<PollResult> {
  const query = new URLSearchParams({ qrcode_key: qrcodeKey, source: 'main-fe-header' });
  const jar = new Map<string, string>();
  const res = await bili.httpFetch(`${PASSPORT}/x/passport-login/web/qrcode/poll?${query}`, { headers: await headers() });
  absorb(jar, res);
  const json = await readJson(res);
  // 实测（2026-12）：外层 code 恒为 0，真实状态在 data.code（86101 未扫码）。
  // 旧接口把状态放在外层，两种形态都认；只有两层都为 0 才算登录成功。
  const inner = Number(json.data?.code ?? 0);
  if (json.code === POLL.WAITING || inner === POLL.WAITING) return { status: 'waiting' };
  if (json.code === POLL.SCANNED || inner === POLL.SCANNED) return { status: 'scanned' };
  if (json.code === POLL.EXPIRED || inner === POLL.EXPIRED) return { status: 'expired' };
  if (json.code !== 0 || inner !== 0) {
    throw new bili.BiliError(`查询扫码结果失败（${json.code}/${inner}）：${json.data?.message || json.message || '未知错误'}`, { code: 'UPSTREAM', kind: 'retry' });
  }

  // 成功。SESSDATA 有三条来路，依次兜底：poll 自己的 Set-Cookie → 跨域同步 → cookie/info。
  let sessdata = jar.get('SESSDATA');
  const hdr = await headers(cookieHeader(jar));
  if (!sessdata && json.data?.url) {
    try {
      const sync = await bili.httpFetch(json.data.url, { headers: hdr });
      absorb(jar, sync);
      if (sync.body) await sync.body.cancel();
      sessdata = jar.get('SESSDATA');
    } catch { /* 下一条路 */ }
  }
  if (!sessdata) {
    try {
      const info = await readJson(await bili.httpFetch(`${PASSPORT}/x/passport-login/web/cookie/info`, { headers: hdr }));
      sessdata = (info.data?.cookies || []).find((c: { name: string }) => c.name === 'SESSDATA')?.value || '';
    } catch { /* 没拿到就报错 */ }
  }
  if (!sessdata) {
    throw new bili.BiliError('扫码已确认，但没拿到登录凭证，请刷新二维码重试', { code: 'LOGIN_NO_COOKIE', kind: 'retry' });
  }

  const cookie = `SESSDATA=${sessdata}`;
  const user = await getUserInfo(cookie);
  if (!user) {
    throw new bili.BiliError('登录校验未通过，请刷新二维码重试', { code: 'LOGIN_VERIFY_FAILED', kind: 'retry' });
  }
  return { status: 'success', cookie, user };
}

// 用 nav 接口校验 Cookie 是否仍有效；有效则带出昵称、头像、会员状态。
export async function getUserInfo(cookie: string): Promise<LoginUser | null> {
  let json: any;
  try {
    json = await bili.httpGetJson(`${API}/x/web-interface/nav`, { cookie });
  } catch {
    return null;
  }
  if (json.code !== 0 || !json.data?.isLogin) return null;
  const vip = json.data.vip || {};
  return {
    mid: json.data.mid || 0,
    uname: json.data.uname || '',
    face: bili.normalizePic(json.data.face),
    vip: vip.status === 1 || json.data.vipStatus === 1,
    vipType: vip.type || json.data.vipType || 0,
  };
}

// 把用户手填的内容整理成「SESSDATA=值」。认不出来返回 null，由前端提示。
export function normalizeCookie(input: string): string | null {
  const s = String(input || '').trim();
  if (!s) return '';
  const m = s.match(/SESSDATA=([^;\s]+)/);
  if (m) return `SESSDATA=${m[1]}`;
  if (/^[\w%.~!*-]+$/.test(s)) return `SESSDATA=${s}`;
  return null;
}

export { QR_TTL_SEC };

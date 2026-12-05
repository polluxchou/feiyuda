/**
 * 公会后台（Creator Network OS）登录态：读写 `$DSH_HOME/dsh-pet/guild.json`，按需用 refresh token 续期。
 *
 * 登录本身不在这里：由用户在终端跑 `npm run guild:login` 输入账号密码（见 scripts/guild-login.mjs），
 * 换到 Supabase 会话后只落 access / refresh token，密码不落盘。
 * 必须始终成立：文件权限 0600；令牌只出现在 Authorization 头里，绝不写日志。
 * @module dsh-pet/src/standalone/guild/session
 */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** guild.json 的形状。 */
export interface GuildSessionFile {
  /** 后台根地址，例如 http://localhost:3100 或 https://mcn.agenova.chat */
  apiBase: string;
  /** Supabase 项目地址与匿名 key（公开值，与浏览器扩展同源配置）。 */
  supabaseUrl: string;
  supabaseAnonKey: string;
  accessToken: string;
  refreshToken: string;
  /** access token 过期时刻（epoch 秒）。 */
  expiresAt: number;
  /** 登录帐号（只用于提示，不参与鉴权）。 */
  email?: string;
}

/** 提前多少秒续期：避免令牌在请求途中过期。 */
const REFRESH_MARGIN_SEC = 120;

/** guild.json 的路径。 */
export function guildFilePath(home: string): string {
  return join(home, 'dsh-pet', 'guild.json');
}

/** 读登录态；没登录或文件损坏时返回 undefined。 */
export function readGuildSession(home: string): GuildSessionFile | undefined {
  const file = guildFilePath(home);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<GuildSessionFile>;
    if (
      typeof raw.apiBase === 'string' &&
      typeof raw.supabaseUrl === 'string' &&
      typeof raw.supabaseAnonKey === 'string' &&
      typeof raw.accessToken === 'string' &&
      typeof raw.refreshToken === 'string' &&
      typeof raw.expiresAt === 'number'
    ) {
      return raw as GuildSessionFile;
    }
  } catch {
    // 损坏按未登录处理：让用户重新跑登录脚本
  }
  return undefined;
}

/** 原子写 + 0600。 */
export function writeGuildSession(home: string, session: GuildSessionFile): void {
  const file = guildFilePath(home);
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** Supabase 令牌接口的应答（只取用到的字段）。 */
interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_at?: unknown;
  expires_in?: unknown;
}

/**
 * 用 refresh token 换新会话并落盘。
 * @returns 新会话；refresh token 失效（需重新登录）时返回 undefined；网络失败抛错。
 */
export async function refreshGuildSession(
  home: string,
  session: GuildSessionFile,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<GuildSessionFile | undefined> {
  const res = await fetcher(`${session.supabaseUrl.replace(/\/+$/, '')}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: session.supabaseAnonKey },
    body: JSON.stringify({ refresh_token: session.refreshToken }),
    signal,
  });
  if (res.status >= 400 && res.status < 500) return undefined;
  if (!res.ok) throw new Error(`guild token refresh failed (${res.status})`);
  const body = (await res.json()) as TokenResponse;
  if (typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string') return undefined;
  const now = Math.floor(Date.now() / 1000);
  const expiresAt =
    typeof body.expires_at === 'number'
      ? body.expires_at
      : now + (typeof body.expires_in === 'number' ? body.expires_in : 3600);
  const next: GuildSessionFile = {
    ...session,
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt,
  };
  writeGuildSession(home, next);
  return next;
}

/** 当前可用的会话：快过期就先续期。未登录 / 需重新登录时返回 undefined。 */
export async function currentGuildSession(
  home: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<GuildSessionFile | undefined> {
  const session = readGuildSession(home);
  if (!session) return undefined;
  if (session.expiresAt - REFRESH_MARGIN_SEC > Date.now() / 1000) return session;
  return refreshGuildSession(home, session, fetcher, signal);
}

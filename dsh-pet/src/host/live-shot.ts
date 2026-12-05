/**
 * 直播间截图：主人问到某个直播间时，从公会后台（正式站 mcn.agenova.chat）找出该直播间「今天」最新的一张截图。
 *
 * 鉴权：截图库与竞品清单两个接口只认浏览器 Cookie（后台 authGuard 读 Supabase SSR Cookie），
 * 还没有 Bearer 版。这里把桌宠自己的登录会话（guild.json，与后台同一个 Supabase 项目）
 * 按 @supabase/ssr 的 Cookie 格式放进请求头——用的是主人自己的登录态，不绕过任何验证。
 * 后台日后开了 Bearer 只读接口，就把 cookieHeader 换成 Authorization 头即可。
 *
 * 范围刻意收窄：只打两个只读 GET（竞品清单、截图检索），不碰写接口。
 * 必须始终成立：令牌只进请求头，不进日志与返回值；「今天」按后台 shot_on 的口径（日本时间日期）；
 * 今天没有截图就如实说没有，不拿旧图充数。
 * @module dsh-pet/src/host/live-shot
 */
import type { GuildSessionFile } from '../standalone/guild/session.ts';

/** 默认的截图来源：正式站。 */
export const DEFAULT_LIVE_SHOT_API_BASE = 'https://mcn.agenova.chat';

/** @supabase/ssr 单个 Cookie 分块上限（与其 MAX_CHUNK_SIZE 一致）。 */
const COOKIE_CHUNK = 3180;
/** 竞品清单缓存多久：清单一天变不了几次，接口却要 4~5 秒、几百 KB。 */
const ROOMS_TTL_MS = 10 * 60_000;
/** 单次请求超时。 */
const REQUEST_TIMEOUT_MS = 20_000;
/** 名称归一后少于这么多字就不参与比对，免得「jp」这种短串乱命中。 */
const MIN_KEY_CHARS = 3;

/** 一个直播间（竞品账号）。 */
export interface LiveRoom {
  readonly id: string;
  readonly handle: string;
  readonly displayName: string;
  readonly parentId: string | null;
}

/** 今天最新的一张截图。 */
export interface LiveShot {
  /** 截图 id（查同期读数用）；后台没给时为 null。 */
  readonly id: string | null;
  /** 截图归属的直播间（带子账号查时可能是分身账号）；后台没给时为 null。 */
  readonly competitorId: string | null;
  readonly imageUrl: string;
  /** ISO 时间（UTC）；后台没记时刻时为 null。 */
  readonly capturedAt: string | null;
  /** 后台归档日期（日本时间），YYYY-MM-DD。 */
  readonly shotOn: string;
}

/**
 * 把登录会话包成 @supabase/ssr 认得的 Cookie 头：`sb-<项目 ref>-auth-token=base64-<base64url(session JSON)>`，
 * 超过分块上限时拆成 `.0`、`.1`…。
 */
export function guildCookieHeader(session: GuildSessionFile): string {
  const ref = new URL(session.supabaseUrl).hostname.split('.')[0];
  const name = `sb-${ref}-auth-token`;
  const value =
    'base64-' +
    Buffer.from(
      JSON.stringify({
        access_token: session.accessToken,
        refresh_token: session.refreshToken,
        expires_at: session.expiresAt,
        token_type: 'bearer',
      }),
    ).toString('base64url');
  if (value.length <= COOKIE_CHUNK) return `${name}=${value}`;
  const parts: string[] = [];
  for (let i = 0; i * COOKIE_CHUNK < value.length; i++) {
    parts.push(`${name}.${i}=${value.slice(i * COOKIE_CHUNK, (i + 1) * COOKIE_CHUNK)}`);
  }
  return parts.join('; ');
}

/** 时刻 → 日本时间日期（YYYY-MM-DD），与后台 shot_on 同口径。 */
export function jstDateKey(ms: number): string {
  return new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
}

/** 比对用的归一：小写，只留字母数字与中日韩文字（去掉空格、标点、emoji、@）。 */
export function roomKey(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * 从主人这句话里认出直播间：handle、显示名称（忽略大小写、空格、标点、emoji）或 id。
 * 多个都命中时取匹配最长的（「1MB DEAR」优先于「1MB」）。
 */
export function matchRoom(text: string, rooms: readonly LiveRoom[]): LiveRoom | undefined {
  const lower = text.toLowerCase();
  const key = roomKey(text);
  let best: { room: LiveRoom; len: number } | undefined;
  for (const room of rooms) {
    if (room.id && lower.includes(room.id.toLowerCase())) return room;
    for (const cand of [room.handle, room.displayName]) {
      const k = roomKey(cand);
      if (k.length < MIN_KEY_CHARS || !key.includes(k)) continue;
      if (!best || k.length > best.len) best = { room, len: k.length };
    }
  }
  return best?.room;
}

/** 直播间清单缓存：按后台地址分开（每轮都会重建查询源，缓存必须在模块级）。 */
const roomsCache = new Map<string, { rooms: LiveRoom[]; at: number }>();
const roomsLoading = new Map<string, Promise<LiveRoom[]>>();

/** 测试用：清掉清单缓存。 */
export function resetLiveRoomCache(): void {
  roomsCache.clear();
  roomsLoading.clear();
}

/** 现有的清单（可能过期，也可能还没有）；纯同步，给 match 用。 */
export function cachedLiveRooms(apiBase: string): readonly LiveRoom[] {
  return roomsCache.get(apiBase)?.rooms ?? [];
}

/** 读接口的公共部分：带 Cookie、带超时，非 2xx 抛出带状态码的错（不含令牌）。 */
async function getJson(
  apiBase: string,
  path: string,
  cookie: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const res = await fetcher(apiBase.replace(/\/+$/, '') + path, {
    headers: { cookie, accept: 'application/json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`截图后台返回 HTTP ${res.status}`);
  return res.json();
}

/**
 * 直播间清单：过期才重拉，同一时刻只拉一次。
 *
 * @param now - 测试可注入。
 */
export async function loadLiveRooms(
  apiBase: string,
  session: GuildSessionFile,
  fetcher: typeof fetch,
  signal?: AbortSignal,
  now: number = Date.now(),
): Promise<LiveRoom[]> {
  const hit = roomsCache.get(apiBase);
  if (hit && now - hit.at <= ROOMS_TTL_MS) return hit.rooms;
  const running = roomsLoading.get(apiBase);
  if (running) return running;
  const job = (async () => {
    // since=今天：只要清单，不要历史曲线（否则响应更大）
    const body = (await getJson(
      apiBase,
      `/api/competitors?since=${jstDateKey(now)}`,
      guildCookieHeader(session),
      fetcher,
      signal,
    )) as { data?: { competitors?: unknown } } | null;
    const list = Array.isArray(body?.data?.competitors) ? (body.data.competitors as Record<string, unknown>[]) : [];
    const rooms: LiveRoom[] = [];
    for (const c of list) {
      if (typeof c?.id !== 'string' || typeof c.handle !== 'string') continue;
      rooms.push({
        id: c.id,
        handle: c.handle,
        displayName: typeof c.display_name === 'string' ? c.display_name : '',
        parentId: typeof c.parent_id === 'string' ? c.parent_id : null,
      });
    }
    roomsCache.set(apiBase, { rooms, at: now });
    return rooms;
  })().finally(() => roomsLoading.delete(apiBase));
  roomsLoading.set(apiBase, job);
  return job;
}

/**
 * 某个直播间今天（日本时间）最新的一张截图；今天没有就返回 null。
 * 带上子账号（children=1）：主账号名下的分身直播间拍的也算。
 */
export async function latestShotToday(
  apiBase: string,
  session: GuildSessionFile,
  room: LiveRoom,
  fetcher: typeof fetch,
  signal?: AbortSignal,
  now: number = Date.now(),
): Promise<LiveShot | null> {
  const day = jstDateKey(now);
  const q = new URLSearchParams({ competitor: room.id, children: '1', from: day, to: day });
  const body = (await getJson(
    apiBase,
    `/api/competitors/shots/search?${q}`,
    guildCookieHeader(session),
    fetcher,
    signal,
  )) as { data?: { shots?: unknown } } | null;
  const shots = Array.isArray(body?.data?.shots) ? (body.data.shots as Record<string, unknown>[]) : [];
  // 后台已按 shot_on、captured_at 降序排好；这里仍挑一次最晚的，不依赖排序，也再把日期卡一次
  let best: LiveShot | null = null;
  for (const s of shots) {
    if (typeof s?.image_url !== 'string' || !/^https?:\/\//.test(s.image_url) || s.shot_on !== day) continue;
    const capturedAt = typeof s.captured_at === 'string' ? s.captured_at : null;
    if (!best || (capturedAt ?? '') > (best.capturedAt ?? '')) {
      best = {
        id: typeof s.id === 'string' ? s.id : null,
        competitorId: typeof s.competitor_id === 'string' ? s.competitor_id : null,
        imageUrl: s.image_url,
        capturedAt,
        shotOn: day,
      };
    }
  }
  return best;
}

/** 截图时刻 → 「HH:MM」（本机时区），没有时刻返回空串。 */
export function shotClock(shot: LiveShot): string {
  if (!shot.capturedAt) return '';
  const d = new Date(shot.capturedAt);
  if (Number.isNaN(d.getTime())) return '';
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/** 截图那一刻同期在播名单里的一行。 */
export interface CoLiveRow {
  readonly label: string;
  readonly viewerCount: number | null;
  /** 页面原文（如 1.2K）。 */
  readonly viewerText: string | null;
  /** 竞赛名次；人数没解析出来为 null。 */
  readonly rank: number | null;
  readonly isSelf: boolean;
}

/** 同期在播名单；没有可比对象时 rows 为空，seenAlone 表示侧栏读到了、只是只有本号在播。 */
export interface CoLiveView {
  readonly rows: CoLiveRow[];
  readonly selfRank: number | null;
  /** 本号人数来自房间内读数（本号不在 Following 侧栏里）。 */
  readonly selfFromCurrent: boolean;
  readonly seenAlone: boolean;
}

interface Reading {
  competitorId: string;
  label: string;
  source: 'current' | 'sidebar';
  viewerCount: number | null;
  viewerText: string | null;
}

/**
 * 读数行 → 同期名单。口径照后台截图放大页（withjp src/lib/competitors/coLive.ts）：
 * 横向比较只用 sidebar（侧栏同一秒横截面）；本号不在侧栏才退回它的 current 行；
 * 竞赛名次（并列同名次）；人数解析失败排末尾、不计名次；不足两行没有可比对象。
 */
export function buildCoLive(readings: readonly Reading[], selfId: string): CoLiveView {
  const sidebar = readings.filter((x) => x.source === 'sidebar');
  const seenAlone = sidebar.length > 0 && sidebar.every((x) => x.competitorId === selfId);
  let pool = sidebar;
  let selfFromCurrent = false;
  if (!sidebar.some((x) => x.competitorId === selfId)) {
    const current = readings.find((x) => x.source === 'current' && x.competitorId === selfId);
    if (current) {
      pool = [...sidebar, current];
      selfFromCurrent = true;
    }
  }
  if (pool.length < 2) return { rows: [], selfRank: null, selfFromCurrent: false, seenAlone };
  const sorted = [...pool].sort((p, q) => {
    if (p.viewerCount == null && q.viewerCount == null) return p.label.localeCompare(q.label);
    if (p.viewerCount == null) return 1;
    if (q.viewerCount == null) return -1;
    return q.viewerCount - p.viewerCount || p.label.localeCompare(q.label);
  });
  let rank = 0;
  let prev: number | null = null;
  const rows = sorted.map((x, i): CoLiveRow => {
    let myRank: number | null = null;
    if (x.viewerCount != null) {
      if (prev === null || x.viewerCount !== prev) rank = i + 1;
      prev = x.viewerCount;
      myRank = rank;
    }
    return {
      label: x.label,
      viewerCount: x.viewerCount,
      viewerText: x.viewerText,
      rank: myRank,
      isSelf: x.competitorId === selfId,
    };
  });
  return { rows, selfRank: rows.find((r) => r.isSelf)?.rank ?? null, selfFromCurrent, seenAlone };
}

/**
 * 一张截图拍下那一刻的同期在播人气（扩展上传时从 Following 侧栏读的人数）。
 * 自动巡检的老截图没有读数行：返回空名单，不是错误。
 */
export async function shotCoLive(
  apiBase: string,
  session: GuildSessionFile,
  shotId: string,
  selfId: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<CoLiveView> {
  const body = (await getJson(
    apiBase,
    `/api/competitors/shots/${encodeURIComponent(shotId)}/readings`,
    guildCookieHeader(session),
    fetcher,
    signal,
  )) as { data?: { rows?: unknown } } | null;
  const list = Array.isArray(body?.data?.rows) ? (body.data.rows as Record<string, unknown>[]) : [];
  const readings: Reading[] = [];
  for (const r of list) {
    if (typeof r?.competitorId !== 'string' || (r.source !== 'current' && r.source !== 'sidebar')) continue;
    const name = typeof r.displayName === 'string' && r.displayName.trim() ? r.displayName : r.handle;
    readings.push({
      competitorId: r.competitorId,
      label: typeof name === 'string' ? name : r.competitorId,
      source: r.source,
      viewerCount: typeof r.viewerCount === 'number' && Number.isFinite(r.viewerCount) ? r.viewerCount : null,
      viewerText: typeof r.viewerText === 'string' ? r.viewerText : null,
    });
  }
  return buildCoLive(readings, selfId);
}

/** 同期名单最多念几行给模型：再多主人也听不完。 */
const CO_LIVE_MAX_ROWS = 10;

/** 同期名单 → 给模型的一段说明；没有可比对象返回空串（seenAlone 时说一句同时段没见到别家）。 */
export function coLiveNote(view: CoLiveView, selfName: string, clock: string): string {
  const at = clock ? `（${clock}）` : '';
  if (!view.rows.length) {
    return view.seenAlone ? `[同期人气] 截图那一刻${at}关注列表里没见到其他在播的直播间。` : '';
  }
  const shown = view.rows.slice(0, CO_LIVE_MAX_ROWS);
  const lines = shown.map((r) => {
    const n = r.viewerCount != null ? `${r.viewerCount} 人` : `${r.viewerText ?? '?'}（人数没读清）`;
    return `${r.rank != null ? r.rank + '. ' : '- '}${r.label}${r.isSelf ? '（本号）' : ''} ${n}`;
  });
  const more = view.rows.length > shown.length ? `\n（另有 ${view.rows.length - shown.length} 个没列出）` : '';
  const self =
    view.selfRank != null
      ? `${selfName} 排第 ${view.selfRank}（共 ${view.rows.length} 个）`
      : `${selfName} 的人数没读到`;
  return (
    `[同期人气] 截图那一刻${at}关注列表里同时在播的直播间在线人数，${self}` +
    (view.selfFromCurrent ? '，本号的人数是房间内读数、别家是侧栏读数' : '') +
    `：\n${lines.join('\n')}${more}\n` +
    '被问到人气、排名、谁人多时照这份名单说，人数照抄；这是截图那一刻的数，不是现在的实时人数。'
  );
}

/**
 * 公会后台（Creator Network OS）竞品问答 → 对话查询源：让 DSH 宿主模式也能用上独立模式的竞品问答工具。
 *
 * 独立模式里模型可以直接调工具（petTools）；DSH 宿主忽略那个字段，所以这里把同一个工具包成查询源，
 * 走 ./lookup 的「后台查询 + 先追问 + 查到再答 / 主动冒泡」流程。
 * 判断要不要查、怎么查、失败原因的文案都复用 ../standalone/guild/tools（单一来源），这里只做适配。
 * 必须始终成立：没登录（没有 guild.json）就不挂这个源；令牌只经工具放进 Authorization 头，不进日志。
 * @module dsh-pet/src/host/lookup-guild
 */
import { existsSync } from 'node:fs';
import { createGuildAskTool } from '../standalone/guild/tools.ts';
import { currentGuildSession, guildFilePath } from '../standalone/guild/session.ts';
import {
  cachedLiveRooms,
  coLiveNote,
  jstDateKey,
  latestShotToday,
  loadLiveRooms,
  matchRoom,
  shotClock,
  shotCoLive,
  type LiveRoom,
} from './live-shot.ts';
import { formatLookupResult, type LookupOutcome, type LookupSource } from './lookup.ts';

/** 截图相关选项：不给 shotApiBase 就不找截图（只走问答）。 */
export interface GuildLookupOptions {
  /** 截图来源后台（正式站），见 ./live-shot。 */
  readonly shotApiBase?: string;
  readonly log?: (level: 'info' | 'warn', message: string) => void;
}

/** 找出这句话问的直播间今天最新的截图，写成给模型的一句说明 + 要显示的图。失败只降级成说明，不影响问答。 */
async function findShot(
  home: string,
  apiBase: string,
  question: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
  log: NonNullable<GuildLookupOptions['log']>,
): Promise<{ note: string; image?: string } | undefined> {
  let room: LiveRoom | undefined;
  try {
    const session = await currentGuildSession(home, fetcher, signal);
    if (!session) return undefined;
    room = matchRoom(question, await loadLiveRooms(apiBase, session, fetcher, signal));
    if (!room) return undefined;
    const shot = await latestShotToday(apiBase, session, room, fetcher, signal);
    const name = room.displayName || room.handle;
    if (!shot) {
      log('info', `[dsh-pet] 直播间截图：${room.handle} 今天没有截图`);
      return {
        note: `[直播间截图] ${name} 今天（日本时间 ${jstDateKey(Date.now())}）还没有截图，照实说今天还没有截图，不要说给主人看了图。`,
      };
    }
    log('info', `[dsh-pet] 直播间截图：${room.handle} ${shot.shotOn} ${shotClock(shot)}`);
    const clock = shotClock(shot);
    // 同期人气：截图那一刻侧栏里别家的在线人数。取不到只少这一段，图照样给
    let coLive = '';
    if (shot.id) {
      try {
        const view = await shotCoLive(apiBase, session, shot.id, shot.competitorId ?? room.id, fetcher, signal);
        coLive = coLiveNote(view, name, clock);
        log('info', `[dsh-pet] 同期人气：${room.handle} ${view.rows.length} 个直播间`);
      } catch (e) {
        log('warn', `[dsh-pet] 同期人气查询失败 ${room.handle}：${e instanceof Error ? e.message : String(e)}`);
        coLive = '[同期人气] 这次没取到截图那一刻其他直播间的人数，如被问到就说暂时拿不到。';
      }
    }
    return {
      note:
        `[直播间截图] 已把 ${name} 今天${clock ? ' ' + clock + ' ' : ''}拍的最新一张截图显示在你头顶给主人看了，回答里可以顺口带一句（例如「截图在我头上」），不要描述图里的内容。` +
        (coLive ? '\n' + coLive : ''),
      image: shot.imageUrl,
    };
  } catch (e) {
    log(
      'warn',
      `[dsh-pet] 直播间截图查询失败${room ? ' ' + room.handle : ''}：${e instanceof Error ? e.message : String(e)}`,
    );
    return room
      ? { note: `[直播间截图] 这次没取到 ${room.displayName || room.handle} 的截图，如被问到就说截图暂时拿不到。` }
      : undefined;
  }
}

/**
 * 公会后台竞品问答查询源；没登录时返回 undefined。
 *
 * @param home - DSH 数据根（`$DSH_HOME`，guild.json 在其下的 dsh-pet/ 里）。
 * @param fetcher - 测试可注入。
 */
export function guildLookupSource(
  home: string,
  fetcher?: typeof fetch,
  options: GuildLookupOptions = {},
): LookupSource | undefined {
  if (!existsSync(guildFilePath(home))) return undefined;
  const tool = createGuildAskTool(home, fetcher);
  const doFetch = fetcher ?? globalThis.fetch.bind(globalThis);
  const shotBase = options.shotApiBase;
  const log = options.log ?? (() => {});
  // 直播间清单先在背景拉好：只说直播间名字（没带「直播间」等关键词）时 match 也认得出来
  if (shotBase) {
    void currentGuildSession(home, doFetch)
      .then((session) => (session ? loadLiveRooms(shotBase, session, doFetch) : undefined))
      .catch(() => {});
  }
  return {
    id: 'guild',
    name: '公会后台竞品数据',
    // 每句问的都不一样（问答接口按问题作答），不能按源缓存
    ttlMs: 0,
    match: (text) =>
      (tool.mustCall?.(text) ?? false) ||
      (shotBase !== undefined && matchRoom(text, cachedLiveRooms(shotBase)) !== undefined),
    fetch: async (question, signal): Promise<string | LookupOutcome> => {
      if (!shotBase) return formatLookupResult(await tool.run({ question }, signal));
      // 问答与截图并行：截图失败只少一张图，不拖累回答
      const [answer, shot] = await Promise.all([
        tool.run({ question }, signal),
        findShot(home, shotBase, question, doFetch, signal, log),
      ]);
      if (!shot) return formatLookupResult(answer);
      return { text: formatLookupResult(answer) + '\n' + shot.note, ...(shot.image ? { image: shot.image } : {}) };
    },
  };
}

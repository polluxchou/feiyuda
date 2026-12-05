/**
 * 免按住说话的「说完判定」：按块算音量，先学环境底噪，听到人声后再静下来一段时间就算说完。
 *
 * 纯能量法（不跑模型）：桌宠录的是近讲麦克风，人声与底噪的能量差足够大。
 * 思路参考 otalk/hark（MIT）——按帧 RMS 与阈值比较、连续若干帧才翻转状态；这里只借设计，未复制代码。
 * 只做判定，不碰麦克风与界面。
 * @module dsh-pet/src/shared/hear-endpoint
 */

/** 判定状态：还没开口 / 正在说 / 说完了 / 一直没开口（超时）。 */
export type EndpointState = 'listening' | 'speaking' | 'ended' | 'no-speech';

/** 可调参数（默认值见 {@link DEFAULT_ENDPOINT}）。 */
export interface EndpointOptions {
  /** 开头多少毫秒用来学底噪（这段里一般还没开口）。 */
  readonly calibrateMs: number;
  /** 人声阈值 = max(最低阈值, 底噪 × 倍数)。 */
  readonly minSpeechRms: number;
  readonly noiseFactor: number;
  /** 连续高于阈值多少毫秒才算开口（滤掉敲键盘、咳一声）。 */
  readonly speechOnMs: number;
  /** 开口后连续静多少毫秒算说完。 */
  readonly endSilenceMs: number;
  /** 一直没开口多少毫秒就放弃。 */
  readonly noSpeechMs: number;
}

export const DEFAULT_ENDPOINT: EndpointOptions = {
  calibrateMs: 250,
  minSpeechRms: 0.012,
  noiseFactor: 3,
  speechOnMs: 160,
  endSilenceMs: 1200,
  noSpeechMs: 8000,
};

/** 一块采样的均方根（0..1）。 */
export function rmsOf(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const v of samples) sum += v * v;
  return Math.sqrt(sum / samples.length);
}

/** 说完判定器：逐块喂音量，随时读状态。 */
export interface Endpointer {
  /** 喂一块：这块的 RMS 与时长（ms）。返回喂完后的状态。 */
  push(rms: number, blockMs: number): EndpointState;
  state(): EndpointState;
}

/**
 * 造一个说完判定器。
 * @param options - 覆盖默认参数（测试用）。
 */
export function createEndpointer(options: Partial<EndpointOptions> = {}): Endpointer {
  const o = { ...DEFAULT_ENDPOINT, ...options };
  let elapsed = 0;
  let calibSum = 0;
  let calibN = 0;
  let floor = 0;
  let loudRun = 0;
  let quietRun = 0;
  let state: EndpointState = 'listening';

  const threshold = (): number => Math.max(o.minSpeechRms, floor * o.noiseFactor);

  return {
    push(rms, blockMs) {
      if (state === 'ended' || state === 'no-speech') return state;
      elapsed += blockMs;
      if (elapsed <= o.calibrateMs) {
        calibSum += rms;
        calibN += 1;
        floor = calibSum / calibN;
        return state;
      }
      const loud = rms >= threshold();
      if (state === 'listening') {
        loudRun = loud ? loudRun + blockMs : 0;
        // 没开口时慢慢跟着底噪走（空调开了、换了环境），开口后冻结，免得把人声学成底噪
        if (!loud) floor = floor * 0.95 + rms * 0.05;
        if (loudRun >= o.speechOnMs) state = 'speaking';
        else if (elapsed >= o.noSpeechMs) state = 'no-speech';
        return state;
      }
      quietRun = loud ? 0 : quietRun + blockMs;
      if (quietRun >= o.endSilenceMs) state = 'ended';
      return state;
    },
    state: () => state,
  };
}

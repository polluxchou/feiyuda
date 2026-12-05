/**
 * 变身期间换嗓子：宠物变身（见 ../pet-form）时，本该用原音色念的句子改用变身音色。
 *
 * 只换「原音色」那一份：请求点名的就是 `main.voiceName` 时才换——设置页试听别的音色照常。
 * 换的是解析前的音色 id，所以缓存键随之变化，预热（宿主）与端上取（客户端）命中同一份。
 * @module dsh-pet/src/host/voice/form-voice
 */

/** `main.formVoiceName` 没写或写坏时的变身音色：DeepSeek 官方唯一的男声「暗潮」。 */
export const DEFAULT_FORM_VOICE = 'deepseek/tide';

/**
 * 决定这一句实际用哪个音色。
 *
 * @param input.requested - 请求点名的音色（已按「没点名 = 配置值」补齐）。
 * @param input.configured - 配置里的原音色 `main.voiceName`；没配置时不换。
 * @param input.transformed - 当前宠物是否处于变身形态。
 * @param input.formVoice - 配置里的变身音色 `main.formVoiceName`；非字符串或空串按 {@link DEFAULT_FORM_VOICE}。
 * @returns 实际合成用的音色 id。
 */
export function pickFormVoice(input: {
  readonly requested: string;
  readonly configured: string | undefined;
  readonly transformed: boolean;
  readonly formVoice: unknown;
}): string {
  const { requested, configured, transformed, formVoice } = input;
  if (!transformed || configured === undefined || requested !== configured) return requested;
  return typeof formVoice === 'string' && formVoice !== '' ? formVoice : DEFAULT_FORM_VOICE;
}

/**
 * 网页端的变身形态（宿主 `pets.<id>.form` 叶子，见 src/host/pet-form）：
 * 变身中所有动画都换成形态素材，也不走位；听到变回口令后恢复原样。
 *
 * 形态是状态而不是指令，且要被动画链（换源时拼地址）与走位（要不要挪）两处读到，
 * 所以放在模块级小仓库里，不经 React props 一层层往下传。
 * @module dsh-pet/src/client/pet/form
 */

/** 每只宠物当前的形态素材名；没有 = 原形。 */
const forms = new Map<string, string>();
/** 形态变化的订阅者（动画链据此立刻换源）。 */
const listeners = new Set<(petId: string) => void>();

/** 该宠物当前的形态素材名；原形返回 null。 */
export function formOf(petId: string): string | null {
  return forms.get(petId) ?? null;
}

/**
 * 应用一份 form 叶子数据：`{ anim: 名字 }` 变身、`{ anim: null }` 变回；形状不对静默忽略。
 * 形态真的变了才通知订阅者。
 */
export function applyFormLeaf(petId: string, data: unknown): void {
  if (!data || typeof data !== 'object') return;
  const raw = (data as { anim?: unknown }).anim;
  const next = typeof raw === 'string' && raw !== '' ? raw : null;
  if (next === formOf(petId)) return;
  if (next === null) forms.delete(petId);
  else forms.set(petId, next);
  for (const listener of listeners) listener(petId);
}

/** 订阅形态变化；返回取消订阅函数。 */
export function onFormChange(listener: (petId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

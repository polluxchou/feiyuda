/**
 * 宠物形态（变身）：口令变身后，渲染端把所有动画都换成这一段，直到听到变回的口令。
 *
 * 形态落盘在 `$DSH_HOME/dsh-pet/pet-form.json`（`{ <petId>: <动画名> }`），宿主重启后照样保持；
 * 每次变化写进 S 的 `pets.<id>.form` 叶子：`{ anim: 名字 }` = 变身中，`{ anim: null }` = 原形。
 * 口令解析在 ./chat-action，这里只管存取与通知。
 * @module dsh-pet/src/host/pet-form
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 只依赖 S 的写入口，便于单测。 */
export interface PetFormDeps {
  readonly path: string;
  readonly writePet: (petId: string, leaf: 'form', data: unknown) => void;
  readonly warn: (message: string) => void;
}

/** 形态存取：get 是同步的（读内存），set 先写内存与 S，再异步落盘。 */
export function createPetForms(deps: PetFormDeps) {
  const forms = new Map<string, string>();

  const save = async (): Promise<void> => {
    try {
      await mkdir(dirname(deps.path), { recursive: true });
      await writeFile(deps.path, JSON.stringify(Object.fromEntries(forms), null, 2) + '\n', 'utf8');
    } catch (error) {
      deps.warn('[dsh-pet] 形态落盘失败：' + (error instanceof Error ? error.message : String(error)));
    }
  };

  /** 启动时读回上次的形态并写进 S（渲染端首拉就能变回去）；文件不存在 = 全是原形。 */
  const restore = async (): Promise<void> => {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(deps.path, 'utf8'));
    } catch {
      return;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    for (const [petId, anim] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof anim !== 'string' || anim === '') continue;
      forms.set(petId, anim);
      deps.writePet(petId, 'form', { anim });
    }
  };

  return {
    restore,
    get: (petId: string): string | undefined => forms.get(petId),
    /** anim = null → 变回原形。返回值 = 形态是否真的变了。 */
    set: async (petId: string, anim: string | null): Promise<boolean> => {
      if ((forms.get(petId) ?? null) === anim) return false;
      if (anim === null) forms.delete(petId);
      else forms.set(petId, anim);
      deps.writePet(petId, 'form', { anim });
      await save();
      return true;
    },
  };
}

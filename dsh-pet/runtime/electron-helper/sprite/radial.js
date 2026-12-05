/**
 * 头顶半圈快捷按钮（Path 式放射菜单）：光标停在宠物身上时，一排圆形图标从头顶弹开成半圆；
 * 光标离开身体与按钮后延迟收起。
 *
 * 与右键菜单的分工：这里只放高频的几项（对话 / 按住说话 / 睡觉 / 待办 / 更多），
 * 其余仍走右键菜单；「更多」就地弹出完整右键菜单。动作一律经 onMenuAction 派发，
 * 睡觉期间的拒绝台词、放行规则与右键菜单同一口径。
 *
 * 穿透：按钮悬在平时整窗穿透的余量区。展开期间计入 inputBusy，按钮矩形经 syncInputRegions
 * 登记给主进程（选择器 `.pet-radial.is-open .pet-radial-btn`），否则点击会落到下面的应用上。
 *
 * PetSprite 由 sprite.js 定义，本文件只往原型上挂方法，必须在 sprite/input.js、sprite/menu.js 之后加载。
 * 展开动画的做法（终点定位 + 从圆心位移弹出 + 逐个错峰）参考 Path 式放射菜单的通行实现，
 * 如 BloomingMenu.js（MIT）；未引入其代码。
 * @module dsh-pet/runtime/electron-helper/sprite-radial
 */
'use strict';

// ===== 界面语言 / 配色主题（本地偏好；右键菜单 sprite/menu.js 也经 window.PetI18n 取用）=====
// 只管 Helper 自己画的 UI（头顶快捷按钮、右键菜单文案、配色），不改宿主配置、不碰动画与气泡内容。
// 偏好存本窗口 localStorage（dsh-pet-lang / dsh-pet-theme），读写失败一律退回默认。
// 切换入口：语言 = 本文件的地球键；主题 = 控制台 dshPetTheme.set('boy' | 'default')（换成男孩子形象时调用）。
// 主题只有 'boy' 才换色：<html data-pet-theme="boy">，由 index.html 与 shared/menu/css.ts 里的样式接住。
const PET_LANG_KEY = 'dsh-pet-lang';
const PET_THEME_KEY = 'dsh-pet-theme';
const PET_LANGS = ['zh', 'en'];
const PET_THEMES = ['default', 'boy'];

/** 中文原文 → 英文。没收录的原样返回（动画名、表情包名等素材文件名不翻译，它们就是文件名）。 */
const PET_EN = {
  对话: 'Chat',
  '说话（点一下说完自动发，或按住说）': 'Speak (tap to send when done, or hold to talk)',
  睡觉: 'Sleep',
  起来: 'Wake up',
  待办事项: 'To-do',
  更多: 'More',
  打开软件: 'Open app',
  '打开 AI 设置': 'Open AI settings',
  打开网站: 'Open site',
  查看余额: 'View balance',
  查询天气: 'Weather',
  碎碎念: 'Murmur',
  配图: 'Memes',
  纳入对话的配图: 'Chat memes',
  其他: 'Other',
  动作: 'Actions',
  显示位置: 'Display',
  仅网页: 'Web only',
  仅桌面: 'Desktop only',
  两者: 'Both',
  都不: 'None',
  重载配置: 'Reload config',
  回到初始位置: 'Back to start',
  待机: 'Idle',
  转向: 'Turn',
  拖拽: 'Drag',
  点击回应: 'Click reactions',
  移动: 'Move',
  小动作: 'Small moves',
  玩耍: 'Play',
  吃什么: 'Eating',
  时节: 'Seasonal',
  文字: 'Text',
  余额档位: 'Balance',
  工作状态: 'Work status',
  变身: 'Transform',
};

const PetI18n = {
  /** 当前语言：'zh' | 'en'。 */
  lang() {
    try {
      const v = window.localStorage.getItem(PET_LANG_KEY);
      return PET_LANGS.includes(v) ? v : 'zh';
    } catch {
      return 'zh';
    }
  },

  /** 设置语言并持久化；非法值忽略。返回生效的语言。 */
  setLang(next) {
    if (!PET_LANGS.includes(next)) return this.lang();
    try {
      window.localStorage.setItem(PET_LANG_KEY, next);
    } catch {
      /* 存不下就只是下次启动回到中文，本次显示不受影响 */
    }
    document.documentElement.lang = next === 'en' ? 'en' : 'zh-CN';
    return next;
  },

  /** 中 ↔ 英 互切，返回新语言。 */
  toggleLang() {
    return this.setLang(this.lang() === 'zh' ? 'en' : 'zh');
  },

  /** 翻译一句界面文案：中文时原样返回。 */
  t(zh) {
    return this.lang() === 'en' && Object.prototype.hasOwnProperty.call(PET_EN, zh) ? PET_EN[zh] : zh;
  },

  /** 语言切换键自己的提示：写出「点了会变成什么」。 */
  langButtonLabel() {
    return this.lang() === 'zh' ? '切换语言：English' : 'Switch language: 中文';
  },

  /** 递归翻译菜单树的显示文案，返回新树，不改入参。素材叶子（带 anim / image）与第三方菜单项保持原样：
   *  前者的 label 就是文件名，后者的 label 要原样回报给注册方。 */
  tMenu(nodes) {
    if (this.lang() !== 'en') return nodes;
    const walk = (n) => {
      if (!n || typeof n !== 'object') return n;
      if (n.anim !== undefined || n.image !== undefined || n.action === 'third-party') return n;
      const out = { ...n, label: this.t(n.label) };
      if (Array.isArray(n.children)) out.children = n.children.map(walk);
      return out;
    };
    return nodes.map(walk);
  },

  /** 当前主题：'default' | 'boy'。 */
  theme() {
    try {
      const v = window.localStorage.getItem(PET_THEME_KEY);
      return PET_THEMES.includes(v) ? v : 'default';
    } catch {
      return 'default';
    }
  },

  /** 设置主题并立刻套到 <html>；非法值忽略。 */
  setTheme(next) {
    if (!PET_THEMES.includes(next)) return this.theme();
    try {
      window.localStorage.setItem(PET_THEME_KEY, next);
    } catch {
      /* 同 setLang：失败只影响记忆 */
    }
    this.applyTheme();
    return next;
  },

  /** 把当前主题写到 <html data-pet-theme>；default 不写属性，保证默认样式零差异。 */
  applyTheme() {
    const root = document.documentElement;
    if (this.theme() === 'boy') root.setAttribute('data-pet-theme', 'boy');
    else root.removeAttribute('data-pet-theme');
  },
};

PetI18n.applyTheme();
document.documentElement.lang = PetI18n.lang() === 'en' ? 'en' : 'zh-CN';
window.PetI18n = PetI18n;
window.dshPetTheme = { get: () => PetI18n.theme(), set: (v) => PetI18n.setTheme(v) };

// ===== 以下是头顶快捷按钮 =====

/** 光标离开身体与按钮后，多久收起（ms）：给「从身体挪到按钮上」留一段缓冲。 */
const RADIAL_HIDE_DELAY_MS = 300;
/** 按钮直径（px，CSS 像素）。 */
const RADIAL_BTN_PX = 38;
/** 判定「光标在按钮上」时向外放宽的边距（px）：按钮之间的缝隙不算离开。 */
const RADIAL_HOVER_PAD_PX = 10;
/** 半圆跨度：从左下（-165°）到右下（-15°），0° 指向右、负角度朝上。 */
const RADIAL_ARC_FROM_DEG = -165;
const RADIAL_ARC_TO_DEG = -15;
/** 每个按钮依次弹出的间隔（ms）。 */
const RADIAL_STAGGER_MS = 28;

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 24×24 线性图标：路径为本文件手绘，stroke 用 currentColor，随按钮配色。 */
const RADIAL_ICON_PATHS = {
  chat: ['M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H10l-4 3v-3H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z', 'M8 10h8', 'M8 13h5'],
  hear: ['M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z', 'M6 11a6 6 0 0 0 12 0', 'M12 17v4', 'M9 21h6'],
  sleep: ['M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z'],
  wake: [
    'M12 8a4 4 0 1 1 0 8a4 4 0 0 1 0-8z',
    'M12 2v2',
    'M12 20v2',
    'M4.9 4.9l1.4 1.4',
    'M17.7 17.7l1.4 1.4',
    'M2 12h2',
    'M20 12h2',
    'M4.9 19.1l1.4-1.4',
    'M17.7 6.3l1.4-1.4',
  ],
  todo: ['M9 6h11', 'M9 12h11', 'M9 18h11', 'M4 6l1 1 2-2', 'M4 12l1 1 2-2', 'M4 18l1 1 2-2'],
  more: ['M6 12h.01', 'M12 12h.01', 'M18 12h.01'],
  lang: [
    'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18z',
    'M3 12h18',
    'M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3z',
  ],
};

/** 造一个线性图标节点。 */
function radialIcon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', name === 'more' ? '3' : '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of RADIAL_ICON_PATHS[name] || []) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

Object.assign(PetSprite.prototype, {
  /** 这只宠物有没有睡觉功能：与右键菜单同一判据（没配 animations.sleep 就不出现）。 */
  radialHasSleep() {
    return Array.isArray(this.animations.sleep) && this.animations.sleep.length > 0;
  },

  /** 当前该显示的按钮（顺序 = 半圆从左到右）。 */
  radialItems() {
    const t = (zh) => PetI18n.t(zh);
    const items = [
      { id: 'chat', icon: 'chat', label: t('对话') },
      { id: 'hear', icon: 'hear', label: t('说话（点一下说完自动发，或按住说）') },
    ];
    if (this.radialHasSleep()) {
      items.push(
        this.sleeping ? { id: 'wake', icon: 'wake', label: t('起来') } : { id: 'sleep', icon: 'sleep', label: t('睡觉') },
      );
    }
    // 待办事项按钮已隐藏（本地定制）：右键菜单与快捷键里的待办入口不受影响。
    items.push({ id: 'lang', icon: 'lang', label: PetI18n.langButtonLabel() }, { id: 'more', icon: 'more', label: t('更多') });
    return items;
  },

  /** 建（或按当前状态重建）按钮。睡/醒切换会换掉其中一项，所以每次展开都按状态重建。 */
  buildRadial() {
    if (!this.radialRoot) {
      this.radialRoot = document.createElement('div');
      this.radialRoot.className = 'pet-radial';
      // 按钮矩形要等弹出动画落定才是终点位置：展开那一刻量到的是缩在圆心的小点，
      // 登记给主进程会让真实按钮处被判为穿透、点击落到下层应用。落定后再登记一次。
      this.radialRoot.addEventListener('transitionend', (e) => {
        if (e.propertyName === 'transform') this.syncInputRegions();
      });
      document.body.appendChild(this.radialRoot);
    }
    const root = this.radialRoot;
    const items = this.radialItems();
    const key = items.map((it) => it.id + ':' + it.label).join(',');
    if (key === this.radialKey) return;
    this.radialKey = key;
    root.textContent = '';
    items.forEach((it, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pet-radial-btn';
      btn.dataset.radial = it.id;
      btn.title = it.label;
      btn.setAttribute('aria-label', it.label);
      btn.style.transitionDelay = i * RADIAL_STAGGER_MS + 'ms';
      btn.appendChild(radialIcon(it.icon));
      if (it.id === 'hear') {
        // 按住说话：按下开录（没有对话框就先开一个），在任何地方松手都收尾；识别完自动发送。
        btn.addEventListener('pointerdown', (e) => this.onRadialHearDown(e));
      } else {
        btn.addEventListener('click', (e) => this.onRadialClick(it.id, e));
      }
      root.appendChild(btn);
    });
  },

  /** 以头顶为圆心，把按钮摆成半圆；超出可见区就向内收。 */
  placeRadial() {
    if (!this.radialRoot) return;
    const r = this.hit.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height * 0.22;
    const radius = Math.max(78, r.width * 0.62);
    const clamp = this.visibleClampRect();
    const half = RADIAL_BTN_PX / 2 + 4;
    const btns = [...this.radialRoot.querySelectorAll('.pet-radial-btn')];
    const n = btns.length;
    btns.forEach((btn, i) => {
      const t = n === 1 ? 0.5 : i / (n - 1);
      const deg = RADIAL_ARC_FROM_DEG + (RADIAL_ARC_TO_DEG - RADIAL_ARC_FROM_DEG) * t;
      const rad = (deg * Math.PI) / 180;
      let x = cx + radius * Math.cos(rad);
      let y = cy + radius * Math.sin(rad);
      if (clamp) {
        x = Math.min(Math.max(x, clamp.x + half), clamp.x + clamp.w - half);
        y = Math.min(Math.max(y, clamp.y + half), clamp.y + clamp.h - half);
      }
      btn.style.left = x + 'px';
      btn.style.top = y + 'px';
      // 收起态从圆心弹出：位移量 = 圆心 - 终点
      btn.style.setProperty('--dx', cx - x + 'px');
      btn.style.setProperty('--dy', cy - y + 'px');
    });
  },

  /** 从宿主读对话语言并对齐界面语言：模型在对话里切过语言时，地球键与右键菜单也跟着变。
   *  展开按钮时顺手调用，5 秒内不重复；读失败静默，保持本地偏好。 */
  syncLanguageFromHost() {
    const now = Date.now();
    if (this.languageSyncAt && now - this.languageSyncAt < 5000) return;
    this.languageSyncAt = now;
    fetch(BASE + '/language?pet=' + encodeURIComponent(this.pet.id), { cache: 'no-store' })
      .then((res) => res.json())
      .then((body) => {
        if (!body || body.ok !== true || (body.language !== 'zh' && body.language !== 'en')) return;
        if (body.language === PetI18n.lang()) return;
        PetI18n.setLang(body.language);
        this.buildRadial(); // key 含 label，语言变了会按新文案重建
        this.placeRadial();
      })
      .catch(() => {});
  },

  /** 展开（已展开时只重摆位置并取消待收起）。 */
  showRadial() {
    this.syncLanguageFromHost();
    window.clearTimeout(this.radialHideTimer);
    this.radialHideTimer = 0;
    if (this.radialSuppressed()) return;
    this.buildRadial();
    this.placeRadial();
    if (this.radialOpen) return;
    this.radialOpen = true;
    this.stopMove(); // 按钮跟着头顶摆，宠物漫游会把半圈带跑
    // 先摆好收起态再加 class，过渡才会从圆心弹出
    void this.radialRoot.offsetWidth;
    this.radialRoot.classList.add('is-open');
    this.syncInputBusy();
  },

  /** 延迟收起：给光标从身体挪到按钮上的缓冲。 */
  scheduleHideRadial() {
    if (!this.radialOpen || this.radialHideTimer) return;
    this.radialHideTimer = window.setTimeout(() => {
      this.radialHideTimer = 0;
      this.hideRadial();
    }, RADIAL_HIDE_DELAY_MS);
  },

  /** 立刻收起。 */
  hideRadial() {
    window.clearTimeout(this.radialHideTimer);
    this.radialHideTimer = 0;
    this.radialHover = false;
    if (!this.radialOpen) return;
    this.radialOpen = false;
    if (this.radialRoot) this.radialRoot.classList.remove('is-open');
    this.syncInputBusy();
  },

  /** 菜单、对话框、待办面板开着，或正在拖拽、被第三方占用时不展开。 */
  radialSuppressed() {
    return !!(this.menuOpen || this.chatOpen || this.todoOpen || this.dragState.active || this.frozen);
  },

  /** 视口坐标 (x, y) 是否落在某个按钮上（含放宽边距）。 */
  radialHit(x, y) {
    if (!this.radialOpen || !this.radialRoot) return false;
    for (const btn of this.radialRoot.querySelectorAll('.pet-radial-btn')) {
      const b = btn.getBoundingClientRect();
      if (
        x >= b.left - RADIAL_HOVER_PAD_PX &&
        x <= b.right + RADIAL_HOVER_PAD_PX &&
        y >= b.top - RADIAL_HOVER_PAD_PX &&
        y <= b.bottom + RADIAL_HOVER_PAD_PX
      ) {
        return true;
      }
    }
    return false;
  },

  /** 普通按钮：先收起，再按右键菜单同一条路径派发。 */
  onRadialClick(id, e) {
    e.preventDefault();
    e.stopPropagation();
    const btn = e.currentTarget;
    this.hideRadial();
    if (id === 'lang') {
      // 地球键：中 ↔ 英。按钮文案在下次展开时按新语言重建（key 含 label），右键菜单每次打开都现翻。
      const next = PetI18n.toggleLang();
      // 同步给宿主：对话回复与碎碎念随即改用新语言（与模型用 [语言:en] 标记切换同一份状态）。失败不影响本地界面。
      fetch(BASE + '/language?pet=' + encodeURIComponent(this.pet.id) + '&lang=' + next, { method: 'POST' }).catch(() => {});
      this.announceLanguage(next);
      return;
    }
    if (id === 'more') {
      // 「更多」= 在按钮处弹出完整右键菜单
      const b = btn.getBoundingClientRect();
      this.onContextMenu({ preventDefault() {}, clientX: b.left + b.width / 2, clientY: b.bottom });
      return;
    }
    this.onMenuAction({ action: id });
  },

  /** 切换语言后说一句「接下来我们用 X 沟通」：气泡字幕 + 语音，用新语言说，不联动动画。
   *  语音走 speakNotice（用户刚点了按钮，属于主动操作，不受页面可见性限制）；睡着时只切换、不出声。 */
  announceLanguage(lang) {
    if (this.sleeping) return;
    const text = lang === 'en' ? "From now on, we'll communicate in English." : '接下来我们用中文沟通。';
    this.showWhisper(text, undefined, undefined, undefined, false);
    S.speakNotice(text);
  },

  /** 按住说话：按下开录，窗口任意处松手收尾。睡着时按对话的口径弹一句拒绝。 */
  onRadialHearDown(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    this.hideRadial();
    if (this.sleeping && !this.frozen && !S.isSleepAllowedAction('chat')) {
      this.onMenuAction({ action: 'chat' });
      return;
    }
    this.startHearChat();
    const stop = () => {
      window.removeEventListener('pointerup', stop, true);
      window.removeEventListener('pointercancel', stop, true);
      window.removeEventListener('blur', stop, true);
      this.stopHearChat();
    };
    window.addEventListener('pointerup', stop, true);
    window.addEventListener('pointercancel', stop, true);
    window.addEventListener('blur', stop, true);
  },
});

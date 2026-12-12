/**
 * 会话输入捕获：键盘（keydown/keyup + 修饰键跟踪 + 阻止页面默认行为）
 * 与指针（按键掩码：左 1、中 2、右 4；滚轮向上 8、向下 16）。
 * 滚轮按滚动幅度换算成格数，速度倍数取自设置里的 scrollSpeed。
 * 只读模式下不拦截、不发送任何输入。
 *
 * 键盘默认行为：按键原样发到远程，中文由远程电脑自己的输入法输入，本机输入法不参与。
 */
import type { KeymapConfig } from './keymap';
import { mapModifier, type ModifierName } from './keymap';
import { eventToKeysym, modifierKeysym, nameToKeysym } from './keysym';

export interface KeyboardOptions {
  onKeyDown(down: boolean, keysym: number): void;
  isReadOnly(): boolean;
  keymap(): KeymapConfig;
  /** 现在是不是停在这个会话上（不是的话按键不发给远程）。省略表示总是 */
  isActive?(): boolean;
}

/** 停止把按键发给远程；releaseAll 只把已经按下的键松开（应用锁定时用） */
export type DetachKeyboard = (() => void) & { releaseAll: () => void };

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

/**
 * 应用自己的控件（按钮、下拉选项、标签……）。只有最近一次是键盘操作时，焦点在这里的按键才归控件：
 * 用键盘在控件之间移动之后，回车要能点得动按钮。
 */
const LOCAL_INPUT_SELECTOR = [
  'input', 'textarea', 'select', '[contenteditable=""]', '[contenteditable="true"]',
  'button', 'a[href]', '[role="button"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="menuitemradio"]',
  '[role="option"]', '[role="combobox"]', '[role="listbox"]', '[role="tab"]', '[role="switch"]', '[role="checkbox"]',
  '[role="radio"]', '[role="slider"]', '[role="spinbutton"]',
].join(',');

/** input 里不是用来打字的类型：点过复选框、单选、文件选择之后，按键照样进远程 */
const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color', 'hidden']);

/** 按键事件的目标是不是文本输入框（输入框、多行文本、可编辑区域）。焦点在里面时按键永远是应用自己的 */
function textEntry(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if ((target as HTMLElement).isContentEditable) return true;
  const field = target.closest('input, textarea');
  return field !== null && !(field instanceof HTMLInputElement && NON_TEXT_INPUTS.has(field.type));
}

/**
 * 这些区域点过之后，键盘先归应用：侧边面板（根元素带 keyboard-local 类，比如文件传输面板）、对话框、下拉菜单和气泡。
 * 它们关掉以后键盘自动回到远程——判断的是「当时点的那一块现在还看不看得见」，
 * 不需要用户再点一下远程画面。
 */
const UI_REGION_SELECTOR = '.keyboard-local, .el-overlay, .el-popper';

function modifierFromEvent(e: KeyboardEvent): ModifierName | null {
  if (!MODIFIER_KEYS.has(e.key)) return null;
  switch (e.key) {
    case 'Shift':
      return 'Shift';
    case 'Control':
      return 'Control';
    case 'Alt':
      return 'Alt';
    case 'Meta':
      return 'Meta';
    case 'CapsLock':
      return 'CapsLock';
    default:
      return null;
  }
}

function keysymFor(e: KeyboardEvent, keymap: () => KeymapConfig): number | null {
  const mod = modifierFromEvent(e);
  if (mod !== null) return modifierKeysym(mapModifier(mod, keymap()), e.code.endsWith('Right'));
  return eventToKeysym(e);
}

/**
 * 把按键发给远程，直到调用返回的函数为止。
 *
 * 监听挂在整个文档的捕获阶段，不是只挂在画布上：以前点过工具条、下拉菜单之后焦点会落到某个控件上，
 * 按键就不再进远程，得先点一下远程画面。现在的规则是「停在这个会话上，并且焦点不在应用自己要用的地方，
 * 按键就进远程」，不管焦点具体在哪。按键归应用的有三种情况：
 *   - 焦点在文本输入框里（点进去的、Tab 进去的都算）；
 *   - 侧边面板、对话框、还开着的下拉菜单这类界面正开着（最近一次点击落在里面）；
 *   - 最近一次是键盘操作，并且焦点在应用自己的控件上——用键盘在控件间移动之后，回车要能点得动按钮。
 * 用鼠标点过工具条、选过菜单之后焦点虽然会留在那个控件上，打字照样进远程：发给远程的按键不再交给页面处理，
 * 否则在远程里按回车 / 空格会把刚用过的菜单又弹出来、把刚点过的按钮再点一下。
 *
 * 已按下并发给远程的键会记下来：松开时不管焦点在哪都补发松开，远程不会出现「卡住不放」的键。
 */
export function attachKeyboard(opts: KeyboardOptions): DetachKeyboard {
  /** 已经发给远程、还没松开的 keysym */
  const pressed = new Set<number>();
  /** 最近一次点击落在的那一块应用界面上；为空表示点的是远程画面、工具条、标签栏这些「键盘归远程」的地方 */
  let uiRegion: Element | null = null;
  /** 最近一次操作是鼠标（true）还是键盘。会话是用鼠标点开的，所以一开始算鼠标 */
  let pointerMode = true;

  /**
   * 上次点击的那块界面现在还开着吗（侧边面板关掉、对话框隐藏之后就不算了）。
   * 正在收起的菜单、弹层不算开着：收起动画的那三百毫秒里元素还在页面上、还有尺寸，
   * 但用户已经选完了，紧接着敲的键应该马上进远程，不能被吞掉。
   * （收起期间界面上带着过渡类 *-leave-active，Vue 的过渡都是这个命名）
   */
  function uiRegionOpen(): boolean {
    if (uiRegion === null || !uiRegion.isConnected) return false;
    if (uiRegion.matches('[class*="-leave-active"]')) return false;
    return uiRegion.getClientRects().length > 0;
  }

  function active(): boolean {
    return (opts.isActive?.() ?? true) && !opts.isReadOnly();
  }

  function localTarget(target: EventTarget | null): boolean {
    return target instanceof Element && target.closest(LOCAL_INPUT_SELECTOR) !== null;
  }

  /** 远程那边不能留下按住不放的键：锁定、切走、窗口失焦时把记下的键全部松开 */
  function releaseAll(): void {
    const held = [...pressed];
    pressed.clear();
    for (const keysym of held) opts.onKeyDown(false, keysym);
  }

  const onMouseDown = (e: MouseEvent) => {
    pointerMode = true;
    const target = e.target instanceof Element ? e.target : null;
    // 点过下拉菜单的某一项就是「用完了这个菜单」：键盘从此归远程。组件库「点击菜单项后立即收起」
    // 有概率不发生，菜单会滞留到指针离开之后——这期间不能把用户的按键吞给应用（点击不受影响，仍归菜单）
    uiRegion = target?.closest('.el-dropdown-menu__item')
      ? null
      : target?.closest(UI_REGION_SELECTOR) ?? null;
  };
  const onKeyDown = (e: KeyboardEvent) => {
    // 输入法正在组词时的按键不是给远程的。远程的中文由远程自己的输入法打：这里只转发原始按键
    if (e.isComposing || e.keyCode === 229) return;
    // 已经被更早的快捷键处理掉（比如 Cmd/Ctrl + K）
    if (!active() || e.defaultPrevented) return;
    // 按键归应用：从现在起算键盘操作
    if (uiRegionOpen() || textEntry(e.target)) {
      pointerMode = false;
      return;
    }
    if (!pointerMode && localTarget(e.target)) return;

    // 其余按键都给远程：拦掉页面默认行为，也不再交给页面上的控件处理
    const claim = (): void => {
      e.preventDefault();
      e.stopPropagation();
    };
    const mod = modifierFromEvent(e);
    if (mod !== null) {
      claim();
      if (e.repeat) return;
      const keysym = keysymFor(e, opts.keymap);
      if (keysym !== null) {
        pressed.add(keysym);
        opts.onKeyDown(true, keysym);
      }
      return;
    }
    if (e.repeat) {
      claim(); // 远程由服务端处理自动重复；本地不重发
      return;
    }
    const keysym = eventToKeysym(e);
    if (keysym === null) return; // 认不出的按键：不发给远程，也不拦，保留页面默认行为
    claim();
    pressed.add(keysym);
    opts.onKeyDown(true, keysym);
  };
  const onKeyUp = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    const keysym = keysymFor(e, opts.keymap);
    if (keysym === null || !pressed.has(keysym)) return; // 这个键按下时没有发给远程（当时按键归应用），松开也不发
    e.preventDefault();
    pressed.delete(keysym);
    // 松开一定要发，哪怕这时候已经锁定：不发的话远程那边这个键就一直按着
    opts.onKeyDown(false, keysym);
  };
  const onBlur = () => releaseAll();

  document.addEventListener('mousedown', onMouseDown);
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);

  return Object.assign(
    (): void => {
      releaseAll();
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    },
    { releaseAll },
  );
}

/** DOM e.buttons → RFB 按键掩码（左 1、中 2、右 4） */
function buttonsToMask(buttons: number): number {
  let mask = 0;
  if (buttons & 1) mask |= 1; // 左
  if (buttons & 4) mask |= 2; // 中
  if (buttons & 2) mask |= 4; // 右
  return mask;
}

const NO_BUTTONS = 0;

export interface PointerOptions {
  onPointer(buttonMask: number, x: number, y: number): void;
  toRemote(clientX: number, clientY: number): { x: number; y: number };
  isReadOnly(): boolean;
  /** 滚轮速度倍数（设置里的 scrollSpeed）。每次滚动时取，改了设置立刻生效 */
  scrollSpeed?(): number;
}

/** 远程滚动一格对应的滚动量（像素）。鼠标滚轮一格在 Chromium 里是 100 像素上下 */
const WHEEL_CLICK_PX = 100;
/** 两次滚动事件隔了这么久，就算新的一次滚动：这一次至少发一格 */
const WHEEL_GAP_MS = 40;
/** 单次事件最多发多少格：异常大的滚动量不至于一次发出成百上千个事件 */
const WHEEL_MAX_CLICKS = 20;

/** WheelEvent 的 deltaY 换算成像素：像素模式原样；按行是每行 100/3 像素；按页按一屏 800 像素估 */
function wheelPixels(e: WheelEvent): number {
  if (e.deltaMode === 1) return 100 / 3;
  if (e.deltaMode === 2) return 800;
  return 1;
}

export function attachPointer(el: HTMLElement, opts: PointerOptions): () => void {
  const send = (mask: number, e: MouseEvent) => {
    if (opts.isReadOnly()) return;
    const { x, y } = opts.toRemote(e.clientX, e.clientY);
    opts.onPointer(mask, x, y);
  };

  const onMouseMove = (e: MouseEvent) => send(buttonsToMask(e.buttons), e);
  const onMouseDown = (e: MouseEvent) => {
    e.preventDefault();
    const bit = e.button === 0 ? 1 : e.button === 1 ? 2 : e.button === 2 ? 4 : 0;
    send(buttonsToMask(e.buttons) | bit, e);
  };
  const onMouseUp = (e: MouseEvent) => {
    e.preventDefault();
    const bit = e.button === 0 ? 1 : e.button === 1 ? 2 : e.button === 2 ? 4 : 0;
    send(buttonsToMask(e.buttons) & ~bit, e);
  };
  const onMouseLeave = (e: MouseEvent) => send(NO_BUTTONS, e);

  /* ---------- 滚轮：按滚动幅度换算成远程的滚动格数 ----------
   * 远程只认「向上 / 向下滚一格」（按键掩码 8 / 16），所以要把滚动量换算成格数：
   *   - 同一次滚动里累计滚动量（像素 × 速度倍数），每满一格发一次；鼠标快速滚动时幅度大，就多格；
   *   - 新的一次滚动（和上一次事件隔了 WHEEL_GAP_MS 以上）从零开始累计，并且至少发一格：
   *     鼠标滚轮一格还是一格，不会比以前慢；上一次没满一格的余量也不会带过来（否则触控板滑完剩下的
   *     几十像素，会让之后鼠标滚的一格变成两格）；
   *   - 触控板的滚动是细碎的小事件，按距离累计，不再是一个事件一格地跳。
   */
  let wheelAcc = 0;
  let wheelSign = 0;
  let wheelLastAt = Number.NEGATIVE_INFINITY;
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    if (opts.isReadOnly()) return;
    const { x, y } = opts.toRemote(e.clientX, e.clientY);
    const sign = e.deltaY < 0 ? -1 : 1;
    if (sign !== wheelSign) {
      wheelAcc = 0;
      wheelSign = sign;
    }
    const fresh = e.timeStamp - wheelLastAt > WHEEL_GAP_MS;
    wheelLastAt = e.timeStamp;
    if (fresh) wheelAcc = 0;
    const speed = Math.max(1, opts.scrollSpeed?.() ?? 1);
    wheelAcc += Math.abs(e.deltaY) * wheelPixels(e) * speed;

    let clicks = Math.trunc(wheelAcc / WHEEL_CLICK_PX);
    wheelAcc -= clicks * WHEEL_CLICK_PX;
    if (clicks === 0 && fresh) {
      clicks = 1;
      wheelAcc = 0;
    }
    clicks = Math.min(clicks, WHEEL_MAX_CLICKS);

    const scroll = sign < 0 ? 8 : 16; // 向上 8 / 向下 16
    const base = buttonsToMask(e.buttons);
    for (let i = 0; i < clicks; i += 1) {
      opts.onPointer(base | scroll, x, y);
      opts.onPointer(base, x, y);
    }
  };
  const onContextMenu = (e: Event) => e.preventDefault();

  el.addEventListener('mousemove', onMouseMove);
  el.addEventListener('mousedown', onMouseDown);
  el.addEventListener('mouseup', onMouseUp);
  el.addEventListener('mouseleave', onMouseLeave);
  el.addEventListener('wheel', onWheel as EventListener, { passive: false });
  el.addEventListener('contextmenu', onContextMenu);
  return () => {
    el.removeEventListener('mousemove', onMouseMove);
    el.removeEventListener('mousedown', onMouseDown);
    el.removeEventListener('mouseup', onMouseUp);
    el.removeEventListener('mouseleave', onMouseLeave);
    el.removeEventListener('wheel', onWheel as EventListener);
    el.removeEventListener('contextmenu', onContextMenu);
  };
}

/**
 * 系统组合键 / 宏发送：把 "ctrl+alt+del" 这类组合键字符串依次按下、再逆序释放。
 * 本地会拦截的组合键（Ctrl+Alt+Del、Win+L 等）以此方式发往远程。
 */
export function sendCombo(sendKey: (down: boolean, keysym: number) => void, combo: string): void {
  const parts = combo.split('+').map((s) => s.trim()).filter(Boolean);
  const syms: number[] = [];
  for (const part of parts) {
    const ks = nameToKeysym(part);
    if (ks !== null) syms.push(ks);
  }
  for (const ks of syms) sendKey(true, ks);
  for (const ks of [...syms].reverse()) sendKey(false, ks);
}

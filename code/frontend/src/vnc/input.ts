/**
 * 会话输入捕获：键盘（keydown/keyup + 修饰键跟踪 + 阻止页面默认行为）
 * 与指针（按键掩码：左 1、中 2、右 4；滚轮向上 8、向下 16）。
 * 只读模式下不拦截、不发送任何输入。
 */
import type { KeymapConfig } from './keymap';
import { mapModifier, type ModifierName } from './keymap';
import { eventToKeysym, modifierKeysym, nameToKeysym } from './keysym';

export interface KeyboardOptions {
  onKeyDown(down: boolean, keysym: number): void;
  isReadOnly(): boolean;
  keymap(): KeymapConfig;
}

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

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

export function attachKeyboard(target: HTMLElement, opts: KeyboardOptions): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (opts.isReadOnly()) return;
    const mod = modifierFromEvent(e);
    if (mod !== null) {
      e.preventDefault();
      if (e.repeat) return;
      const mapped = mapModifier(mod, opts.keymap());
      const keysym = modifierKeysym(mapped, e.code.endsWith('Right'));
      if (keysym !== null) opts.onKeyDown(true, keysym);
      return;
    }
    if (e.repeat) {
      // 远程由服务端处理自动重复；本地不重发
      e.preventDefault();
      return;
    }
    const keysym = eventToKeysym(e);
    if (keysym === null) return;
    // 会话画布持有键盘焦点时拦截浏览器/页面默认行为（空格滚动、F5 刷新、F11 等）
    e.preventDefault();
    opts.onKeyDown(true, keysym);
  };
  const onKeyUp = (e: KeyboardEvent) => {
    if (opts.isReadOnly()) return;
    const mod = modifierFromEvent(e);
    if (mod !== null) {
      e.preventDefault();
      const mapped = mapModifier(mod, opts.keymap());
      const keysym = modifierKeysym(mapped, e.code.endsWith('Right'));
      if (keysym !== null) opts.onKeyDown(false, keysym);
      return;
    }
    const keysym = eventToKeysym(e);
    if (keysym === null) return;
    e.preventDefault();
    opts.onKeyDown(false, keysym);
  };

  target.addEventListener('keydown', onKeyDown as EventListener);
  target.addEventListener('keyup', onKeyUp as EventListener);
  return () => {
    target.removeEventListener('keydown', onKeyDown as EventListener);
    target.removeEventListener('keyup', onKeyUp as EventListener);
  };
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
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    if (opts.isReadOnly()) return;
    const { x, y } = opts.toRemote(e.clientX, e.clientY);
    const scroll = e.deltaY < 0 ? 8 : 16; // 向上 8 / 向下 16
    const base = buttonsToMask(e.buttons);
    opts.onPointer(base | scroll, x, y);
    opts.onPointer(base, x, y);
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

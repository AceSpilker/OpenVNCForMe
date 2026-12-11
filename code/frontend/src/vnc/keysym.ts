/**
 * 键盘事件 → X11 keysym。
 * 策略：非打印键（修饰键 / 方向键 / 功能键 / 导航键 / 小键盘 / Enter 等）按 e.code
 * 精确映射；可打印字符按 e.key 的字符值映射（保留大小写与 Unicode 字符）。
 */

/** 非 ASCII 单字符（含中文等）使用 Unicode keysym：0x01000000 | codePoint */
export const UNICODE_OFFSET = 0x01000000;

// 常用 keysym 常量（供组合键 / 宏发送使用）
export const K = {
  BackSpace: 0xff08,
  Tab: 0xff09,
  Return: 0xff0d,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Home: 0xff50,
  Left: 0xff51,
  Up: 0xff52,
  Right: 0xff53,
  Down: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Insert: 0xff63,
  Delete: 0xffff,
  Shift_L: 0xffe1,
  Shift_R: 0xffe2,
  Control_L: 0xffe3,
  Control_R: 0xffe4,
  CapsLock: 0xffe5,
  Meta_L: 0xffe7,
  Meta_R: 0xffe8,
  Alt_L: 0xffe9,
  Alt_R: 0xffea,
  Super_L: 0xffeb,
  Super_R: 0xffec,
  Space: 0x0020,
  PrintScreen: 0xff61,
  ScrollLock: 0xff14,
  Pause: 0xff13,
  Menu: 0xff67,
  NumLock: 0xff7f,
  KP_0: 0xffb0,
  KP_1: 0xffb1,
  KP_2: 0xffb2,
  KP_3: 0xffb3,
  KP_4: 0xffb4,
  KP_5: 0xffb5,
  KP_6: 0xffb6,
  KP_7: 0xffb7,
  KP_8: 0xffb8,
  KP_9: 0xffb9,
  KP_Multiply: 0xffaa,
  KP_Add: 0xffab,
  KP_Separator: 0xffac,
  KP_Subtract: 0xffad,
  KP_Decimal: 0xffae,
  KP_Divide: 0xffaf,
  KP_Enter: 0xff8d,
} as const;

/** e.code → keysym 固定映射（与键盘布局无关的键位） */
const CODE_TABLE: Record<string, number> = {
  Escape: K.Escape,
  Tab: K.Tab,
  Enter: K.Enter,
  NumpadEnter: K.KP_Enter,
  Backspace: K.BackSpace,
  Space: K.Space,
  CapsLock: K.CapsLock,
  ScrollLock: K.ScrollLock,
  Pause: K.Pause,
  PrintScreen: K.PrintScreen,
  ContextMenu: K.Menu,
  NumLock: K.NumLock,
  Home: K.Home,
  End: K.End,
  PageUp: K.PageUp,
  PageDown: K.PageDown,
  Insert: K.Insert,
  Delete: K.Delete,
  ArrowLeft: K.Left,
  ArrowUp: K.Up,
  ArrowRight: K.Right,
  ArrowDown: K.Down,
  ShiftLeft: K.Shift_L,
  ShiftRight: K.Shift_R,
  ControlLeft: K.Control_L,
  ControlRight: K.Control_R,
  AltLeft: K.Alt_L,
  AltRight: K.Alt_R,
  MetaLeft: K.Super_L,
  MetaRight: K.Super_R,
  Numpad0: K.KP_0,
  Numpad1: K.KP_1,
  Numpad2: K.KP_2,
  Numpad3: K.KP_3,
  Numpad4: K.KP_4,
  Numpad5: K.KP_5,
  Numpad6: K.KP_6,
  Numpad7: K.KP_7,
  Numpad8: K.KP_8,
  Numpad9: K.KP_9,
  NumpadMultiply: K.KP_Multiply,
  NumpadAdd: K.KP_Add,
  NumpadSubtract: K.KP_Subtract,
  NumpadDecimal: K.KP_Decimal,
  NumpadDivide: K.KP_Divide,
};

for (let i = 1; i <= 12; i++) {
  CODE_TABLE[`F${i}`] = 0xffbe + (i - 1); // XK_F1 = 0xffbe
}

/** 可打印符号：e.code → 无修饰 / Shift 修饰 两个字符 */
const PUNCT_TABLE: Record<string, [string, string]> = {
  Backquote: ['`', '~'],
  Minus: ['-', '_'],
  Equal: ['=', '+'],
  BracketLeft: ['[', '{'],
  BracketRight: [']', '}'],
  Backslash: ['\\', '|'],
  Semicolon: [';', ':'],
  Quote: ["'", '"'],
  Comma: [',', '<'],
  Period: ['.', '>'],
  Slash: ['/', '?'],
};

function asciiKeysym(ch: string): number | null {
  if (ch.length !== 1) return null;
  const cp = ch.codePointAt(0);
  if (cp === undefined) return null;
  if (cp >= 0x20 && cp <= 0x7e) return cp;
  if (cp >= 0xa0 && cp <= 0xff) return cp; // Latin-1 与 X11 keysym 一致
  return null;
}

/**
 * 键盘事件转 keysym；无法识别返回 null。
 * letters: KeyboardEvent
 */
export function eventToKeysym(e: KeyboardEvent): number | null {
  // 1) 非打印键按物理键位
  const byCode = CODE_TABLE[e.code];
  if (byCode !== undefined) return byCode;

  const key = e.key;
  if (key.length === 1) {
    // 2) 可打印字符：字母大小写、数字、标点（含 Shift 变体）、Unicode 字符
    const cp = key.codePointAt(0);
    if (cp === undefined) return null;
    if (cp >= 0x20 && cp <= 0x7e) return cp;
    if (cp >= 0xa0 && cp <= 0xff) return cp;
    // 3) 非 ASCII 单字符（中文、全角等）→ Unicode keysym
    return UNICODE_OFFSET | cp;
  }
  // Dead key（如 macOS Option 组合）与 IME 中间态不发送
  if (key.startsWith('Dead')) return null;
  return null;
}

/** 字符 → keysym（中文输入辅助框逐字符发送用） */
export function charToKeysym(ch: string): number | null {
  if (!ch) return null;
  const cp = ch.codePointAt(0);
  if (cp === undefined) return null;
  if (cp >= 0x20 && cp <= 0x7e) return cp;
  if (cp >= 0xa0) return UNICODE_OFFSET | cp;
  return null;
}

/** 宏 / 组合键名称 → keysym，例如 'del' | 'delete' | 'esc' | 'f5' | 'a' | 'win' | 'cmd' */
export function nameToKeysym(name: string): number | null {
  const n = name.trim().toLowerCase();
  if (!n) return null;
  if (n.length === 1) {
    const ascii = asciiKeysym(n);
    if (ascii !== null) return ascii;
  }
  const alias: Record<string, number> = {
    del: K.Delete,
    delete: K.Delete,
    ins: K.Insert,
    insert: K.Insert,
    esc: K.Escape,
    escape: K.Escape,
    enter: K.Enter,
    return: K.Enter,
    tab: K.Tab,
    backspace: K.BackSpace,
    space: K.Space,
    up: K.Up,
    down: K.Down,
    left: K.Left,
    right: K.Right,
    arrowup: K.Up,
    arrowdown: K.Down,
    arrowleft: K.Left,
    arrowright: K.Right,
    home: K.Home,
    end: K.End,
    pageup: K.PageUp,
    pagedown: K.PageDown,
    pgup: K.PageUp,
    pgdn: K.PageDown,
    printscreen: K.PrintScreen,
    menu: K.Menu,
    pause: K.Pause,
    scrolllock: K.ScrollLock,
    numlock: K.NumLock,
    contextmenu: K.Menu,
    ctrl: K.Control_L,
    control: K.Control_L,
    alt: K.Alt_L,
    shift: K.Shift_L,
    win: K.Super_L,
    super: K.Super_L,
    meta: K.Meta_L,
    cmd: K.Meta_L,
    capslock: K.CapsLock,
  };
  if (alias[n] !== undefined) return alias[n];
  const fMatch = /^f([1-9]|1[0-2])$/.exec(n);
  if (fMatch) return 0xffbe + (Number(fMatch[1]) - 1);
  const ascii = asciiKeysym(n);
  if (ascii !== null) return ascii;
  if ([...n].length === 1) {
    const cp = n.codePointAt(0);
    if (cp !== undefined) return UNICODE_OFFSET | cp;
  }
  return null;
}

/** 修饰键名（keymap 契约词表）→ 本地修饰键 keysym */
export function modifierKeysym(mod: string, right = false): number | null {
  switch (mod) {
    case 'Shift':
      return right ? K.Shift_R : K.Shift_L;
    case 'Control':
      return right ? K.Control_R : K.Control_L;
    case 'Alt':
      return right ? K.Alt_R : K.Alt_L;
    case 'Meta':
      return right ? K.Meta_R : K.Meta_L;
    case 'Super':
      return right ? K.Super_R : K.Super_L;
    case 'CapsLock':
      return K.CapsLock;
    default:
      return null;
  }
}

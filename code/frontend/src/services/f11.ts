/**
 * macOS 上的 F11 全屏键。macOS 默认把 F11 给了系统的「显示桌面」，这个键在系统层就被吃掉了，应用收不到，
 * 所以按 F11 不会全屏。这里负责界面这一半：查状态、询问之后让出来 / 改回去。
 * 实际改系统设置的事在主进程（electron/main/f11.ts），只在用户点了之后才做。
 */
import { ElMessageBox } from 'element-plus';
import type { F11State } from '../../../shared/electron';

const CONFIRM_RELEASE =
  'macOS 默认把 F11 给了系统的「显示桌面」，本应用收不到这个键，所以按 F11 不会全屏。' +
  '可以把那个系统快捷键关掉，之后 F11 就归本应用的全屏。会改一项系统设置并重启程序坞（程序坞会消失一下再回来），' +
  '随时可以在「设置 → 会话与画质 → F11 全屏键」里改回去。⌃⌘F 不受影响。';
const CONFIRM_RESTORE = '把系统的「显示桌面」快捷键改回原样（会重启程序坞）。之后按 F11 又是显示桌面，本应用全屏请用 ⌃⌘F。';

/** 现在 F11 是不是被系统占着。浏览器里（没有主进程）或者不是 macOS，返回 null */
export async function f11State(): Promise<F11State | null> {
  const bridge = window.ovnc;
  if (!bridge) return null;
  const state = await bridge.app.f11State().catch(() => null);
  return state && state.supported ? state : null;
}

/** 询问之后把系统的「显示桌面」快捷键关掉。用户取消时返回 false；改不成时抛错（原因在 message 里） */
export async function f11ReleaseAfterConfirm(): Promise<boolean> {
  try {
    await ElMessageBox.confirm(CONFIRM_RELEASE, '让 F11 归全屏', {
      confirmButtonText: '关掉「显示桌面」的 F11',
      cancelButtonText: '取消',
      type: 'warning',
    });
  } catch {
    return false;
  }
  const bridge = window.ovnc;
  if (!bridge) return false;
  await bridge.app.f11Release();
  return true;
}

/** 询问之后改回去。用户取消时返回 false；改不成时抛错 */
export async function f11RestoreAfterConfirm(): Promise<boolean> {
  try {
    await ElMessageBox.confirm(CONFIRM_RESTORE, '恢复系统的「显示桌面」快捷键', {
      confirmButtonText: '改回去',
      cancelButtonText: '取消',
    });
  } catch {
    return false;
  }
  const bridge = window.ovnc;
  if (!bridge) return false;
  await bridge.app.f11Restore();
  return true;
}

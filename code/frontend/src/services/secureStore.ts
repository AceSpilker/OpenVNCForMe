/**
 * 密钥库：Electron 下走 window.ovnc.secureStore（Keychain / DPAPI）；
 * Web 开发模式降级为进程内存 Map（仅用于本地调试，不持久化）。
 * 键名约定来自 protocol.ts 的 secretKeys()。
 */
import { reactive } from 'vue';

const memoryStore = new Map<string, string>();

export interface SecureStoreInfo {
  available: boolean;
  /** true = Electron 系统安全区；false = Web 内存降级 */
  system: boolean;
}

export const secureStoreInfo = reactive<SecureStoreInfo>({ available: true, system: false });

function bridge() {
  return typeof window !== 'undefined' ? window.ovnc : undefined;
}

export async function secureGet(key: string): Promise<string | null> {
  const b = bridge();
  if (b) {
    try {
      return await b.secureStore.get(key);
    } catch {
      return null;
    }
  }
  return memoryStore.get(key) ?? null;
}

export async function secureSet(key: string, value: string): Promise<void> {
  const b = bridge();
  if (b) {
    await b.secureStore.set(key, value);
    return;
  }
  memoryStore.set(key, value);
}

export async function secureDelete(key: string): Promise<void> {
  const b = bridge();
  if (b) {
    await b.secureStore.delete(key);
    return;
  }
  memoryStore.delete(key);
}

/** 删除某连接的全部密钥（编辑端口无需，删除连接时调用） */
export async function secureDeletePrefix(prefix: string): Promise<void> {
  const b = bridge();
  if (b) {
    await b.secureStore.deletePrefix(prefix);
    return;
  }
  for (const k of [...memoryStore.keys()]) {
    if (k.startsWith(prefix)) memoryStore.delete(k);
  }
}

export async function initSecureStoreInfo(): Promise<void> {
  const b = bridge();
  if (!b) {
    secureStoreInfo.available = true;
    secureStoreInfo.system = false;
    return;
  }
  try {
    secureStoreInfo.system = await b.secureStore.isAvailable();
    secureStoreInfo.available = true;
  } catch {
    secureStoreInfo.available = false;
  }
}

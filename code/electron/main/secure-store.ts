import { safeStorage } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { errText, log } from './logger';

/**
 * 安全区密钥库：基于 safeStorage（macOS Keychain / Windows DPAPI）。
 * 密文以 base64 存放在 userData/secrets.json。
 * 加密不可用时 isAvailable() 返回 false，get/set 抛出带中文说明的错误。
 *
 * 全部走 Electron 的异步接口：同步版（isEncryptionAvailable / encryptString / decryptString）
 * 已被弃用，而且取钥匙串密钥时会把主进程卡住（系统可能正在弹钥匙串授权框）。
 */

const SECRET_UNAVAILABLE = '安全存储不可用：当前系统无法使用密钥链（Keychain / DPAPI）加密数据，无法保存或读取密码';

let secretsFile = '';

export function initSecureStore(userDataDir: string): void {
  secretsFile = path.join(userDataDir, 'secrets.json');
}

function readSecrets(): Record<string, string> {
  try {
    const raw = fs.readFileSync(secretsFile, 'utf8');
    const obj = JSON.parse(raw) as unknown;
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    }
  } catch {
    /* 不存在或损坏视为空 */
  }
  return {};
}

function writeSecrets(map: Record<string, string>): void {
  fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
  fs.writeFileSync(secretsFile, JSON.stringify(map), { encoding: 'utf8', mode: 0o600 });
}

export async function isEncryptionAvailable(): Promise<boolean> {
  try {
    return await safeStorage.isAsyncEncryptionAvailable();
  } catch (err) {
    log('secure-store', `判断加密是否可用失败：${errText(err)}`);
    return false;
  }
}

export async function getSecret(key: string): Promise<string | null> {
  if (!(await isEncryptionAvailable())) throw new Error(SECRET_UNAVAILABLE);
  const cipherB64 = readSecrets()[key];
  if (cipherB64 === undefined) return null;
  const buf = Buffer.from(cipherB64, 'base64');
  try {
    const out = await safeStorage.decryptStringAsync(buf);
    if (out.shouldReEncrypt) {
      // 系统换了加密密钥：用新密钥把这条密文重新加密存回去，下次就不用再走一遍旧密钥
      try {
        const map = readSecrets();
        if (map[key] === cipherB64) {
          map[key] = (await safeStorage.encryptStringAsync(out.result)).toString('base64');
          writeSecrets(map);
        }
      } catch (err) {
        log('secure-store', `重新加密失败 key=${key}：${errText(err)}`);
      }
    }
    return out.result;
  } catch (err) {
    log('secure-store', `解密失败 key=${key}：${errText(err)}`);
    return null;
  }
}

export async function setSecret(key: string, value: string): Promise<void> {
  if (!(await isEncryptionAvailable())) throw new Error(SECRET_UNAVAILABLE);
  const map = readSecrets();
  const cipherB64 = (await safeStorage.encryptStringAsync(value)).toString('base64');
  map[key] = cipherB64;
  writeSecrets(map);
}

/** 删除密钥；加密不可用时静默成功（本来就不可能写入过） */
export function deleteSecret(key: string): void {
  const map = readSecrets();
  if (!(key in map)) return;
  delete map[key];
  writeSecrets(map);
}

export function deleteSecretsByPrefix(prefix: string): void {
  const map = readSecrets();
  const keys = Object.keys(map).filter((k) => k.startsWith(prefix));
  if (keys.length === 0) return;
  for (const k of keys) delete map[k];
  writeSecrets(map);
}

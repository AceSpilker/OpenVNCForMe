/**
 * 文件保存 / 读取的统一封装：
 *  - Electron：window.ovnc.app.saveFile / readTextFile；
 *  - Web：浏览器 <a download> / <input type="file">。
 */

function bridge() {
  return typeof window !== 'undefined' ? window.ovnc : undefined;
}

function downloadInBrowser(name: string, content: Blob | string): void {
  const blob = typeof content === 'string' ? new Blob([content], { type: 'text/plain;charset=utf-8' }) : content;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** 保存文本文件 */
export async function saveTextFile(defaultName: string, content: string): Promise<boolean> {
  const b = bridge();
  if (b) {
    const res = await b.app.saveFile({ defaultName, content });
    return !!res.ok && !res.canceled;
  }
  downloadInBrowser(defaultName, content);
  return true;
}

/** 保存二进制文件（截图 PNG / 录屏 / 备份文件） */
export async function saveBinaryFile(defaultName: string, data: Blob): Promise<boolean> {
  const b = bridge();
  if (b) {
    // 字节直接交给主进程写盘：录屏动辄几百 MB，转成 base64 文本会让内存和耗时翻几倍
    const bytes = new Uint8Array(await data.arrayBuffer());
    const res = await b.app.saveFile({ defaultName, bytes });
    return !!res.ok && !res.canceled;
  }
  downloadInBrowser(defaultName, data);
  return true;
}

/** 读取本地文件的原始字节（导入向导用）。不能按文本读：加密备份是二进制、CSV 可能是 GBK */
export async function readLocalFile(
  filters?: { name: string; extensions: string[] }[],
): Promise<{ name: string; bytes: Uint8Array<ArrayBuffer> } | null> {
  const b = bridge();
  if (b) {
    const res = await b.app.readFile(filters);
    if (res.canceled) return null;
    // 拷进一块普通 ArrayBuffer：桥那边拿到的可能 backed by SharedArrayBuffer，不能直接当 BlobPart
    return { name: res.name, bytes: new Uint8Array(res.bytes) };
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = filters?.flatMap((f) => f.extensions.map((e) => `.${e}`)).join(',') || '';
    input.onchange = () => {
      const file = input.files && input.files.length > 0 ? input.files[0] : null;
      if (!file) {
        resolve(null);
        return;
      }
      file
        .arrayBuffer()
        .then((buffer) => resolve({ name: file.name, bytes: new Uint8Array(buffer) }))
        .catch(() => resolve(null));
    };
    input.click();
  });
}

/** 选择本地文件（SFTP 上传用，可多选） */
export function pickFiles(multiple = true): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    input.onchange = () => resolve(input.files ? Array.from(input.files) : []);
    input.click();
  });
}

/** 把图片复制到系统剪贴板（截图的「复制到剪贴板」）。返回是否成功 */
export async function copyImage(data: Blob): Promise<boolean> {
  const b = bridge();
  if (b) {
    await b.clipboard.writeImage(new Uint8Array(await data.arrayBuffer()));
    return true;
  }
  if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
    try {
      await navigator.clipboard.write([new ClipboardItem({ [data.type]: data })]);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** 复制文本到系统剪贴板 */
export async function copyText(text: string): Promise<void> {
  const b = bridge();
  if (b) {
    await b.clipboard.writeText(text);
    return;
  }
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 权限被拒时静默失败
    }
  }
}

export async function readClipboardText(): Promise<string | null> {
  const b = bridge();
  if (b) {
    try {
      return await b.clipboard.readText();
    } catch {
      return null;
    }
  }
  if (navigator.clipboard) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return null;
    }
  }
  return null;
}

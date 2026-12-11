/**
 * 每台已保存的主机上一次登录文件传输时填的端口 / 账号 / 私钥路径（不含密码）。
 * 抽屉关掉再打开不用重填；只在内存里，重启应用后清空。
 */
export interface SftpLastLogin {
  port: number;
  username: string;
  keyPath: string;
}

export const sftpLastLogins = new Map<number, SftpLastLogin>();

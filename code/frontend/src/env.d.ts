/// <reference types="vite/client" />

import type { OvncBridge } from '../../shared/electron';

declare global {
  interface Window {
    /** Electron 桌面桥；Web 开发模式下不存在 */
    ovnc?: OvncBridge;
    /** 应用完成启动（后端就绪 + 初始数据加载完成）后置 true，供冒烟测试检查 */
    __ovncReady?: boolean;
  }
}

export {};

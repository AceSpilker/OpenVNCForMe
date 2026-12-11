/**
 * REST 客户端：覆盖 shared/protocol.ts「REST 路径一览」中的全部端点。
 * 非 2xx 响应统一归一化为 ApiError（后端错误体 {"detail": {"code","message",...}}）。
 */
import type {
  AuditEntry,
  AuditType,
  Connection,
  ConnectionInput,
  ConnectTestRequest,
  ConnectTestResult,
  ExportRequest,
  Group,
  GroupInput,
  Health,
  HostStatus,
  ImportResult,
  LanDevice,
  SecurityState,
  SessionInfo,
  SessionOpenRequest,
  SessionOpenResponse,
  Settings,
  SftpConnectRequest,
  Template,
  TemplateInput,
} from '@shared/protocol';
import { requireEndpoint } from './transport';

/** 供组件使用的契约类型 re-export */
export type { AuditEntry, ConnectTestResult };

export interface ApiErrorExtra {
  [key: string]: unknown;
}

export class ApiError extends Error {
  status: number;
  code: string;
  extra: ApiErrorExtra;

  constructor(status: number, code: string, message: string, extra: ApiErrorExtra = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }

  /** 从 extra 中安全读取字符串字段 */
  str(key: string): string {
    const v = this.extra[key];
    return typeof v === 'string' ? v : '';
  }
}

function toApiError(status: number, body: unknown): ApiError {
  // 错误体契约：{"detail": {"code","message",...扩展字段}}
  let code = 'internal';
  let message = `请求失败（HTTP ${status}）`;
  let extra: ApiErrorExtra = {};
  if (body && typeof body === 'object') {
    const detail = (body as Record<string, unknown>)['detail'];
    if (detail && typeof detail === 'object') {
      const d = detail as Record<string, unknown>;
      if (typeof d['code'] === 'string') code = d['code'];
      if (typeof d['message'] === 'string') message = d['message'];
      extra = { ...d };
      delete extra['code'];
      delete extra['message'];
    } else if (typeof (body as Record<string, unknown>)['detail'] === 'string') {
      message = (body as Record<string, unknown>)['detail'] as string;
    }
  }
  return new ApiError(status, code, message, extra);
}

interface RequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  /** 期望 blob（文件流下载） */
  asBlob?: boolean;
  /** 传入则使用 FormData（文件上传），跳过 JSON 序列化 */
  form?: FormData;
}

async function request<T>(opts: RequestOptions): Promise<T> {
  const endpoint = await requireEndpoint();
  const headers: Record<string, string> = {};
  if (endpoint.token) headers['X-App-Token'] = endpoint.token;
  let body: BodyInit | undefined;
  if (opts.form) {
    body = opts.form;
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  let resp: Response;
  try {
    resp = await fetch(endpoint.baseUrl + opts.path, {
      method: opts.method,
      headers,
      body,
    });
  } catch (err) {
    throw new ApiError(0, 'network_error', `无法访问本地服务：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!resp.ok) {
    let parsed: unknown = null;
    try {
      parsed = await resp.json();
    } catch {
      // 保留空错误体
    }
    throw toApiError(resp.status, parsed);
  }
  if (opts.asBlob) return (await resp.blob()) as unknown as T;
  if (resp.status === 204) return undefined as T;
  const text = await resp.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    // 非 JSON 成功响应（理论不应出现），边界断言
    return text as unknown as T;
  }
}

/* ============================ 各端点 ============================ */

export function getHealth(): Promise<Health> {
  return request<Health>({ method: 'GET', path: '/api/health' });
}

export function listConnections(): Promise<Connection[]> {
  return request<Connection[]>({ method: 'GET', path: '/api/connections' });
}

export function createConnection(input: ConnectionInput): Promise<Connection> {
  return request<Connection>({ method: 'POST', path: '/api/connections', body: input });
}

export function getConnection(id: number): Promise<Connection> {
  return request<Connection>({ method: 'GET', path: `/api/connections/${id}` });
}

export function updateConnection(id: number, input: ConnectionInput): Promise<Connection> {
  return request<Connection>({ method: 'PUT', path: `/api/connections/${id}`, body: input });
}

export function deleteConnection(id: number): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>({ method: 'DELETE', path: `/api/connections/${id}` });
}

export function probeConnections(ids: number[]): Promise<HostStatus[]> {
  return request<HostStatus[]>({ method: 'POST', path: '/api/probe', body: { ids } });
}

export function connectTest(req: ConnectTestRequest): Promise<ConnectTestResult> {
  return request<ConnectTestResult>({ method: 'POST', path: '/api/connect/test', body: req });
}

export function listGroups(): Promise<Group[]> {
  return request<Group[]>({ method: 'GET', path: '/api/groups' });
}

export function createGroup(input: GroupInput): Promise<Group> {
  return request<Group>({ method: 'POST', path: '/api/groups', body: input });
}

export function updateGroup(id: number, input: GroupInput): Promise<Group> {
  return request<Group>({ method: 'PUT', path: `/api/groups/${id}`, body: input });
}

export function deleteGroup(id: number): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>({ method: 'DELETE', path: `/api/groups/${id}` });
}

export function listTemplates(): Promise<Template[]> {
  return request<Template[]>({ method: 'GET', path: '/api/templates' });
}

export function createTemplate(input: TemplateInput): Promise<Template> {
  return request<Template>({ method: 'POST', path: '/api/templates', body: input });
}

export function updateTemplate(id: number, input: TemplateInput): Promise<Template> {
  return request<Template>({ method: 'PUT', path: `/api/templates/${id}`, body: input });
}

export function deleteTemplate(id: number): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>({ method: 'DELETE', path: `/api/templates/${id}` });
}

export function getSettings(): Promise<Settings> {
  return request<Settings>({ method: 'GET', path: '/api/settings' });
}

export function putSettings(patch: Partial<Settings>): Promise<Settings> {
  return request<Settings>({ method: 'PUT', path: '/api/settings', body: patch });
}

export function getSecurityState(): Promise<SecurityState> {
  return request<SecurityState>({ method: 'GET', path: '/api/security' });
}

export function setMasterPassword(password: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>({ method: 'POST', path: '/api/security/master-password', body: { password } });
}

export function verifyMasterPassword(password: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>({ method: 'POST', path: '/api/security/verify', body: { password } });
}

export function clearMasterPassword(): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>({ method: 'DELETE', path: '/api/security/master-password' });
}

export function listAudit(limit = 200, type?: AuditType): Promise<AuditEntry[]> {
  const q = new URLSearchParams({ limit: String(limit) });
  if (type) q.set('type', type);
  return request<AuditEntry[]>({ method: 'GET', path: `/api/audit?${q.toString()}` });
}

/** 诊断报告：连接、设置、分组、最近审计。不含任何密码 */
export function getDiagnostics(): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>({ method: 'GET', path: '/api/diagnostics' });
}

export function clearAudit(): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>({ method: 'DELETE', path: '/api/audit' });
}

export function lanScan(cidr: string, ports: string, mdns: boolean): Promise<LanDevice[]> {
  return request<LanDevice[]>({ method: 'POST', path: '/api/lan/scan', body: { cidr, ports, mdns } });
}

export function wakeOnLan(mac: string, broadcast?: string, port?: number): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>({ method: 'POST', path: '/api/wol', body: { mac, broadcast, port } });
}

export function openSession(req: SessionOpenRequest): Promise<SessionOpenResponse> {
  return request<SessionOpenResponse>({ method: 'POST', path: '/api/sessions', body: req });
}

export function listSessions(): Promise<SessionInfo[]> {
  return request<SessionInfo[]>({ method: 'GET', path: '/api/sessions' });
}

export function closeSession(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>({ method: 'DELETE', path: `/api/sessions/${id}` });
}

export function sftpConnect(req: SftpConnectRequest): Promise<{ handle: string }> {
  return request<{ handle: string }>({ method: 'POST', path: '/api/sftp/connect', body: req });
}

export function sftpDisconnect(handle: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>({ method: 'DELETE', path: `/api/sftp/${encodeURIComponent(handle)}` });
}

/** 导出备份文件流 */
export function backupExport(req: ExportRequest): Promise<Blob> {
  return request<Blob>({ method: 'POST', path: '/api/backup/export', body: req, asBlob: true });
}

/** 导入备份（multipart: file, groupId, policy；.ovnc 加密备份需要给出口令） */
export function backupImport(file: File, groupId: number | null, policy: string, password?: string): Promise<ImportResult> {
  const form = new FormData();
  form.append('file', file, file.name);
  if (groupId !== null) form.append('groupId', String(groupId));
  form.append('policy', policy);
  if (password) form.append('password', password);
  return request<ImportResult>({ method: 'POST', path: '/api/backup/import', form });
}

/* ============================ SFTP 传输 ============================ */

function sftpUrl(handle: string, action: 'download' | 'upload', remotePath: string): Promise<string> {
  return requireEndpoint().then(
    (endpoint) =>
      `${endpoint.baseUrl}/api/sftp/${encodeURIComponent(handle)}/${action}?path=${encodeURIComponent(remotePath)}`,
  );
}

/** 远端文件的下载地址：桌面版由主进程带着令牌流式落盘，进度经 app:download-progress 回传 */
export function sftpDownloadUrl(handle: string, remotePath: string): Promise<string> {
  return sftpUrl(handle, 'download', remotePath);
}

export interface SftpDownloadHandle {
  done: Promise<Blob>;
  /** 用户取消传输 */
  cancel(): void;
}

/**
 * 下载远端文件（Web 模式）：带令牌头经 XHR 取回整个文件，有进度、能取消。
 * 文件会完整落在内存里，所以界面在大文件时会先确认；桌面版不走这里。
 */
export async function sftpDownloadFile(
  handle: string,
  remotePath: string,
  onProgress?: (received: number, total: number) => void,
): Promise<SftpDownloadHandle> {
  const endpoint = await requireEndpoint();
  const url = `${endpoint.baseUrl}/api/sftp/${encodeURIComponent(handle)}/download?path=${encodeURIComponent(remotePath)}`;
  const xhr = new XMLHttpRequest();
  xhr.open('GET', url);
  if (endpoint.token) xhr.setRequestHeader('X-App-Token', endpoint.token);
  xhr.responseType = 'blob';
  const done = new Promise<Blob>((resolve, reject) => {
    xhr.onprogress = (event: ProgressEvent) => {
      if (onProgress) onProgress(event.loaded, event.lengthComputable ? event.total : -1);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response as Blob);
        return;
      }
      // 出错时后端回的是 JSON（Blob 形态），还原成错误体
      (xhr.response as Blob)
        .text()
        .then(
          (text) => reject(toApiError(xhr.status, JSON.parse(text))),
          () => reject(toApiError(xhr.status, null)),
        );
    };
    xhr.onerror = () => reject(new ApiError(0, 'network_error', '下载中断：无法访问本地服务'));
    xhr.onabort = () => reject(new ApiError(0, 'canceled', '下载已取消'));
  });
  xhr.send();
  return { done, cancel: () => xhr.abort() };
}

export interface SftpUploadHandle {
  done: Promise<{ ok: boolean; bytes: number }>;
  /** 用户取消传输 */
  cancel(): void;
}

/**
 * 上传本地文件：请求体就是文件内容，浏览器直接从磁盘流式读取，不把整个文件读进内存。
 * 失败时后端会删掉传了一半的远端文件。
 */
export async function sftpUploadFile(
  handle: string,
  remotePath: string,
  file: Blob,
  onProgress?: (sent: number) => void,
): Promise<SftpUploadHandle> {
  const endpoint = await requireEndpoint();
  const url = `${endpoint.baseUrl}/api/sftp/${encodeURIComponent(handle)}/upload?path=${encodeURIComponent(remotePath)}`;
  const xhr = new XMLHttpRequest();
  const done = new Promise<{ ok: boolean; bytes: number }>((resolve, reject) => {
    xhr.open('PUT', url);
    if (endpoint.token) xhr.setRequestHeader('X-App-Token', endpoint.token);
    xhr.upload.onprogress = (event: ProgressEvent) => {
      if (onProgress && event.lengthComputable) onProgress(event.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        let parsed: { ok?: boolean; bytes?: number } = {};
        try {
          parsed = JSON.parse(xhr.responseText || '{}') as typeof parsed;
        } catch {
          // 后端一定回 JSON；解析失败按成功处理，字节数以本地文件为准
        }
        resolve({ ok: true, bytes: typeof parsed.bytes === 'number' ? parsed.bytes : file.size });
      } else {
        let body: unknown = null;
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          // 保留空错误体
        }
        reject(toApiError(xhr.status, body));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, 'network_error', '上传中断：无法访问本地服务'));
    xhr.onabort = () => reject(new ApiError(0, 'canceled', '上传已取消'));
  });
  xhr.send(file);
  return { done, cancel: () => xhr.abort() };
}

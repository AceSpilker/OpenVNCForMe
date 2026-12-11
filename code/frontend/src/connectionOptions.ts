/** 连接抽屉与连接模板库共用的下拉选项（取值类型来自共享契约） */
import type { AuthType, EncodingPref, EnvType, OsType } from '@shared/protocol';

export const OS_OPTIONS: { value: OsType; label: string }[] = [
  { value: 'win', label: 'Windows' },
  { value: 'mac', label: 'macOS' },
  { value: 'lin', label: 'Linux' },
  { value: 'pi', label: '树莓派' },
  { value: 'other', label: '其他' },
];

export const ENV_OPTIONS: { value: EnvType; label: string }[] = [
  { value: 'prod', label: '生产环境' },
  { value: 'pre', label: '预发环境' },
  { value: 'test', label: '研发测试' },
  { value: 'home', label: '家庭设备' },
  { value: 'office', label: '办公工位' },
];

export const AUTH_OPTIONS: { value: AuthType; label: string }[] = [
  { value: 'auto', label: '自动（推荐）' },
  { value: 'none', label: '无认证' },
  { value: 'vnc', label: '标准 VNC 密码' },
  { value: 'tls', label: 'VeNCrypt 匿名 TLS' },
  { value: 'x509', label: 'VeNCrypt X509 证书' },
  { value: 'ard', label: 'Apple RD（用户名 + 密码）' },
];

export const ENCODING_OPTIONS: { value: EncodingPref; label: string }[] = [
  { value: 'auto', label: '自动（按网络自适应）' },
  { value: 'zrle', label: 'ZRLE' },
  { value: 'tight', label: 'Tight' },
  { value: 'hextile', label: 'Hextile' },
  { value: 'raw', label: 'Raw（无损）' },
];

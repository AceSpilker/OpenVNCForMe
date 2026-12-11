<script setup lang="ts">
/**
 * 新建 / 编辑连接抽屉：基础连接 / 认证与 SSH 隧道 / 显示与画质 / 键位与高级。
 * 密码永不进入 Connection 对象：保存时写入 SecureStore（键名来自 secretKeys()）。
 */
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { ElMessageBox } from 'element-plus';
import type { AuthType, Connection, EncodingPref, EnvType, KeymapRow, OsType } from '@shared/protocol';
import { HELPER_DEFAULT_PORT, secretKeys } from '@shared/protocol';
import { ApiError, connectTest, createTemplate, type ConnectTestResult } from '@/api/rest';
import {
  AUTH_OPTIONS as authOptions,
  ENCODING_OPTIONS as encodingOptions,
  ENV_OPTIONS as envOptions,
  OS_OPTIONS as osOptions,
} from '@/connectionOptions';
import { secureDelete, secureGet, secureSet } from '@/services/secureStore';
import { useConnectionsStore } from '@/stores/connections';
import { useUiStore } from '@/stores/ui';
import KeymapEditor from '@/components/KeymapEditor.vue';

const store = useConnectionsStore();
const ui = useUiStore();

const drawer = computed(() => ui.connectionDrawer);
const isEdit = computed(() => drawer.value?.mode === 'edit');

interface FormModel {
  name: string;
  host: string;
  port: number;
  groupId: number | null;
  os: OsType;
  env: EnvType;
  auth: AuthType;
  username: string;
  password: string;
  hasStoredPassword: boolean;
  sshTunnel: boolean;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  sshKeyPath: string;
  sshPassword: string;
  hasStoredSsh: boolean;
  encoding: EncodingPref;
  favorite: boolean;
  mac: string;
  tags: string;
  note: string;
  trustedFingerprint: string;
  /** global 跟随全局设置；custom 用本连接的映射表；native 原样发送 */
  keymapMode: Connection['keymapMode'];
  keymap: KeymapRow[];
  /** 那台电脑上远程助手（文件剪贴板）的端口 */
  helperPort: number;
}

function blankForm(): FormModel {
  return {
    name: '',
    host: '',
    port: 5900,
    groupId: null,
    os: 'win',
    env: 'home',
    auth: 'auto',
    username: '',
    password: '',
    hasStoredPassword: false,
    sshTunnel: false,
    sshHost: '',
    sshPort: 22,
    sshUser: '',
    sshKeyPath: '',
    sshPassword: '',
    hasStoredSsh: false,
    encoding: 'auto',
    favorite: false,
    mac: '',
    tags: '',
    note: '',
    trustedFingerprint: '',
    keymapMode: 'global',
    keymap: [],
    helperPort: HELPER_DEFAULT_PORT,
  };
}

const form = reactive<FormModel>(blankForm());
const activeTab = ref('basic');
const saving = ref(false);
const testing = ref(false);
const testResult = ref<ConnectTestResult | null>(null);

const rules = {
  name: [{ required: true, message: '请输入连接名称', trigger: 'blur' }],
  host: [{ required: true, message: '请输入主机地址', trigger: 'blur' }],
};
/** 与后端一致：六组十六进制，冒号 / 短横线 / 空格分隔都可以 */
const MAC_RE = /^[0-9A-Fa-f]{2}([:\- ]?[0-9A-Fa-f]{2}){5}$/;

watch(drawer, (d) => {
  if (!d) return;
  testResult.value = null;
  activeTab.value = 'basic';
  Object.assign(form, blankForm());
  if (d.mode === 'edit' && d.connectionId !== null) {
    const conn = store.connectionById(d.connectionId);
    if (conn) fillFromConnection(conn);
  } else if (d.preset) {
    applyPreset(d.preset);
  }
}, { immediate: true }); // 组件是 v-if 挂载的：挂载时状态已就位，必须立即填充一次

function fillFromConnection(conn: Connection): void {
  form.name = conn.name;
  form.host = conn.host;
  form.port = conn.port;
  form.groupId = conn.groupId;
  form.os = conn.os;
  form.env = conn.env;
  form.auth = conn.auth;
  form.username = conn.username;
  form.sshTunnel = conn.sshTunnel;
  form.sshHost = conn.sshHost;
  form.sshPort = conn.sshPort;
  form.sshUser = conn.sshUser;
  form.sshKeyPath = conn.sshKeyPath;
  form.encoding = conn.encoding;
  form.favorite = conn.favorite;
  form.mac = conn.mac;
  form.tags = conn.tags.join(', ');
  form.note = conn.note;
  form.trustedFingerprint = conn.trustedFingerprint;
  form.keymapMode = conn.keymapMode ?? 'global';
  form.keymap = (conn.keymap ?? []).map((row) => ({ ...row }));
  form.helperPort = conn.helperPort ?? HELPER_DEFAULT_PORT;
  form.password = '';
  form.sshPassword = '';
  form.hasStoredPassword = false;
  form.hasStoredSsh = false;
  if (conn.id !== undefined) {
    const keys = secretKeys(conn.id);
    void secureGet(keys.password).then((v) => (form.hasStoredPassword = !!v));
    void secureGet(keys.ssh).then((v) => (form.hasStoredSsh = !!v));
  }
}

function applyPreset(preset: Partial<Omit<Connection, 'id' | 'lastConnected' | 'createdAt' | 'updatedAt'>>): void {
  if (drawer.value?.presetName) form.name = drawer.value.presetName;
  if (preset.os) form.os = preset.os;
  if (preset.env) form.env = preset.env;
  if (preset.auth) form.auth = preset.auth;
  if (preset.encoding) form.encoding = preset.encoding;
  if (preset.sshTunnel !== undefined) form.sshTunnel = preset.sshTunnel;
  if (preset.host) form.host = preset.host;
  if (preset.port) form.port = preset.port;
}

function validate(): string | null {
  if (!form.name.trim()) return '请输入连接名称';
  if (!form.host.trim()) return '请输入主机地址';
  if (!Number.isInteger(form.port) || form.port < 1 || form.port > 65535) return '端口范围 1-65535';
  if (form.mac.trim() && !MAC_RE.test(form.mac.trim())) return 'MAC 地址格式不正确，例如 AA:BB:CC:DD:EE:FF';
  if (form.sshTunnel) {
    if (!form.sshHost.trim()) return '请输入 SSH 跳板地址';
    if (!Number.isInteger(form.sshPort) || form.sshPort < 1 || form.sshPort > 65535) return 'SSH 端口范围 1-65535';
  }
  // 助手端口不看有没有开 SSH 隧道：文件剪贴板在直连的主机上也能用
  if (!Number.isInteger(form.helperPort) || form.helperPort < 1 || form.helperPort > 65535) return '助手端口范围 1-65535';
  return null;
}

async function save(): Promise<void> {
  const err = validate();
  if (err) {
    ElMessage.warning(err);
    return;
  }
  saving.value = true;
  try {
    const input = {
      name: form.name.trim(),
      host: form.host.trim(),
      port: form.port,
      groupId: form.groupId,
      os: form.os,
      env: form.env,
      auth: form.auth,
      username: form.username,
      encoding: form.encoding,
      sshTunnel: form.sshTunnel,
      sshHost: form.sshHost.trim(),
      sshPort: form.sshPort,
      sshUser: form.sshUser,
      sshKeyPath: form.sshKeyPath,
      favorite: form.favorite,
      tags: form.tags.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean),
      mac: form.mac.trim(),
      trustedFingerprint: form.trustedFingerprint,
      note: form.note,
      keymapMode: form.keymapMode,
      keymap: form.keymapMode === 'custom' ? form.keymap : [],
      helperPort: form.helperPort,
    };
    let connectionId: number;
    let justCreated = false;
    if (isEdit.value && drawer.value?.connectionId) {
      await store.editConnection(drawer.value.connectionId, input);
      connectionId = drawer.value.connectionId;
    } else {
      const conn = await store.addConnection(input);
      connectionId = conn.id;
      justCreated = true;
    }
    // 密码写系统密钥库，绝不进入连接对象 / 数据库
    try {
      const keys = secretKeys(connectionId);
      if (form.password) await secureSet(keys.password, form.password);
      if (form.sshPassword) await secureSet(keys.ssh, form.sshPassword);
    } catch (e) {
      // 密码没存进去（例如密钥库不可用）就把刚建出来的连接撤掉，
      // 否则用户看到报错再点一次保存，会得到两条一样的连接
      if (justCreated) await store.removeConnection(connectionId).catch(() => undefined);
      throw e;
    }
    ElMessage.success(isEdit.value ? '连接已更新' : '连接已创建');
    ui.connectionDrawer = null;
  } catch (e) {
    ElMessage.error(e instanceof ApiError ? e.message : e instanceof Error ? e.message : '保存失败');
  } finally {
    saving.value = false;
  }
}

async function clearPassword(): Promise<void> {
  if (!drawer.value?.connectionId) return;
  await secureDelete(secretKeys(drawer.value.connectionId).password);
  form.hasStoredPassword = false;
  ElMessage.success('已从系统密钥库清除密码');
}

async function clearSshSecret(): Promise<void> {
  if (!drawer.value?.connectionId) return;
  await secureDelete(secretKeys(drawer.value.connectionId).ssh);
  form.hasStoredSsh = false;
  ElMessage.success('已从系统密钥库清除 SSH 密码');
}

async function runTest(): Promise<void> {
  if (!form.host.trim()) {
    ElMessage.warning('请先填写主机地址');
    return;
  }
  testing.value = true;
  testResult.value = null;
  try {
    // 编辑已有连接时 SSH 密码框是空的：测试要用上密钥库里那一份，否则会误报「认证失败」
    let sshPassword = form.sshPassword;
    if (!sshPassword && form.hasStoredSsh && drawer.value?.connectionId) {
      sshPassword = (await secureGet(secretKeys(drawer.value.connectionId).ssh)) ?? '';
    }
    testResult.value = await connectTest({
      host: form.host.trim(),
      port: form.port,
      sshTunnel: form.sshTunnel,
      sshHost: form.sshHost.trim(),
      sshPort: form.sshPort,
      sshUser: form.sshUser,
      sshKeyPath: form.sshKeyPath,
      sshPassword: sshPassword || undefined,
    });
  } catch (e) {
    testResult.value = {
      ok: false,
      rttMs: null,
      reason: null,
      message: e instanceof Error ? e.message : '测试失败',
      banner: null,
    };
  } finally {
    testing.value = false;
  }
}

function clearTrust(): void {
  form.trustedFingerprint = '';
}

/** 把当前填的系统 / 环境 / 认证 / 编码 / 端口存成模板；主机地址和密码不会进模板 */
async function saveAsTemplate(): Promise<void> {
  try {
    const { value } = await ElMessageBox.prompt(
      '模板会记住系统、环境、认证方式、编码与端口（不含主机地址和密码），下次新建连接时可直接套用。',
      '存为连接模板',
      {
        inputValue: form.name.trim(),
        inputPattern: /\S+/,
        inputErrorMessage: '请输入模板名称',
        confirmButtonText: '保存',
        cancelButtonText: '取消',
      },
    );
    await createTemplate({
      name: value.trim(),
      description: '',
      config: {
        os: form.os,
        env: form.env,
        auth: form.auth,
        encoding: form.encoding,
        port: form.port,
        sshTunnel: form.sshTunnel,
      },
    });
    await store.reloadTemplates();
    ElMessage.success('已存为模板，可在「模板库」里套用');
  } catch (err) {
    if (err === 'cancel' || err === 'close') return;
    ElMessage.error(err instanceof ApiError ? err.message : err instanceof Error ? err.message : '保存模板失败');
  }
}
</script>

<template>
  <el-drawer
    :model-value="!!drawer"
    :title="isEdit ? '编辑连接' : '新建连接'"
    size="560px"
    :close-on-click-modal="false"
    @close="ui.connectionDrawer = null"
  >
    <el-tabs v-model="activeTab">
      <el-tab-pane label="基础连接" name="basic">
        <el-form label-width="92px" size="small">
          <el-form-item label="名称" required :rules="rules.name">
            <el-input v-model="form.name" placeholder="例如：华东核心业务主机-01" />
          </el-form-item>
          <el-form-item label="主机地址" required :rules="rules.host">
            <el-input v-model="form.host" placeholder="IP 或域名" class="mono" />
          </el-form-item>
          <el-form-item label="VNC 端口">
            <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" />
          </el-form-item>
          <el-form-item label="操作系统">
            <el-select v-model="form.os">
              <el-option v-for="o in osOptions" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
          </el-form-item>
          <el-form-item label="环境标签">
            <el-select v-model="form.env">
              <el-option v-for="o in envOptions" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
          </el-form-item>
          <el-form-item label="所属分组">
            <el-select v-model="form.groupId" clearable placeholder="不分组">
              <el-option v-for="g in store.groups" :key="g.id" :label="g.name" :value="g.id" />
            </el-select>
          </el-form-item>
          <el-form-item label="标签">
            <el-input v-model="form.tags" placeholder="逗号分隔，例如：数据库,夜班巡检" />
          </el-form-item>
        </el-form>
      </el-tab-pane>

      <el-tab-pane label="认证与 SSH 隧道" name="auth">
        <el-form label-width="112px" size="small">
          <el-form-item label="认证方式">
            <el-select v-model="form.auth">
              <el-option v-for="o in authOptions" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
          </el-form-item>
          <el-form-item v-if="form.auth !== 'none' && form.auth !== 'vnc' && form.auth !== 'tls'" label="用户名">
            <el-input v-model="form.username" placeholder="ARD / Plain 认证用户名，没有可留空" />
          </el-form-item>
          <el-form-item v-if="form.auth !== 'none' && form.auth !== 'tls'" label="密码">
            <el-input v-model="form.password" type="password" show-password :placeholder="form.hasStoredPassword ? '已保存在系统密钥库，留空则不修改' : '连接密码（保存在系统密钥库）'" />
          </el-form-item>
          <el-form-item v-if="form.hasStoredPassword" label=" ">
            <el-button size="small" text type="danger" @click="clearPassword">清除已保存的密码</el-button>
          </el-form-item>

          <el-divider>SSH 跳板隧道</el-divider>
          <el-form-item label="经 SSH 隧道">
            <el-switch v-model="form.sshTunnel" />
          </el-form-item>
          <template v-if="form.sshTunnel">
            <el-form-item label="跳板地址">
              <el-input
                v-model="form.sshHost"
                class="mono"
                placeholder="跳板机地址；多跳用逗号分隔，例如 10.0.0.1,10.0.0.2:2222"
              />
            </el-form-item>
            <el-form-item label="SSH 端口">
              <el-input-number v-model="form.sshPort" :min="1" :max="65535" controls-position="right" />
            </el-form-item>
            <el-form-item label="SSH 用户">
              <el-input v-model="form.sshUser" class="mono" />
            </el-form-item>
            <el-form-item label="私钥路径">
              <el-input v-model="form.sshKeyPath" placeholder="可选，PEM / OpenSSH 私钥路径" class="mono" />
            </el-form-item>
            <el-form-item label="SSH 密码">
              <el-input v-model="form.sshPassword" type="password" show-password :placeholder="form.hasStoredSsh ? '已保存在系统密钥库，留空则不修改' : 'SSH 密码或私钥口令（保存在系统密钥库）'" />
            </el-form-item>
            <el-form-item v-if="form.hasStoredSsh" label=" ">
              <el-button size="small" text type="danger" @click="clearSshSecret">清除已保存的 SSH 密码</el-button>
            </el-form-item>
          </template>
          <el-form-item label="助手端口">
            <el-input-number v-model="form.helperPort" :min="1" :max="65535" controls-position="right" />
            <div class="muted" style="font-size: 12px">那台电脑上「OpenVNCForMe 助手」（文件剪贴板）的端口，默认 {{ HELPER_DEFAULT_PORT }}</div>
          </el-form-item>
        </el-form>
      </el-tab-pane>

      <el-tab-pane label="显示与画质" name="display">
        <el-form label-width="112px" size="small">
          <el-form-item label="首选编码">
            <el-select v-model="form.encoding">
              <el-option v-for="o in encodingOptions" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
          </el-form-item>
          <el-form-item label="收藏">
            <el-switch v-model="form.favorite" />
          </el-form-item>
          <el-form-item label="WoL MAC">
            <el-input v-model="form.mac" placeholder="网卡 MAC，例如 AA:BB:CC:DD:EE:FF（留空不支持唤醒）" class="mono" />
          </el-form-item>
          <el-form-item label="信任指纹">
            <div style="width: 100%">
              <div v-if="form.trustedFingerprint" class="mono muted" style="font-size: 11px; word-break: break-all">
                {{ form.trustedFingerprint }}
              </div>
              <div v-else class="muted" style="font-size: 12px">尚未信任任何服务端证书（TOFU，首次连接时确认）</div>
              <el-button v-if="form.trustedFingerprint" size="small" text type="danger" class="mt8" @click="clearTrust">清除信任记录</el-button>
            </div>
          </el-form-item>
        </el-form>
      </el-tab-pane>

      <el-tab-pane label="键位与高级" name="advanced">
        <el-form label-width="92px" size="small">
          <el-form-item label="备注">
            <el-input v-model="form.note" type="textarea" :rows="4" placeholder="用途、负责人、变更窗口等" />
          </el-form-item>
          <el-form-item label="键位映射">
            <div style="width: 100%">
              <el-radio-group v-model="form.keymapMode">
                <el-radio value="global">跟随全局设置</el-radio>
                <el-radio value="custom">仅这台主机</el-radio>
                <el-radio value="native">原样发送</el-radio>
              </el-radio-group>
              <div class="muted" style="font-size: 12px; margin: 4px 0 8px; line-height: 1.7">
                全局映射在「设置 → 键位映射」里配置。个别主机系统不一样时（比如一群 Linux 里混着一台
                Windows），可以在这里给它单独指定，或者干脆原样发送。
              </div>
              <KeymapEditor v-if="form.keymapMode === 'custom'" v-model="form.keymap" empty-text="还没有映射，先「添加映射」或套用办公预设" />
            </div>
          </el-form-item>
        </el-form>
      </el-tab-pane>
    </el-tabs>

    <!-- 测试连通性结果 -->
    <div v-if="testResult" class="mt14" :style="{ background: testResult.ok ? '#f0fdf4' : '#fff1f2', border: `1px solid ${testResult.ok ? '#bbf7d0' : '#fecdd3'}`, borderRadius: '10px', padding: '10px 12px' }">
      <div class="row">
        <span class="dot" :class="testResult.ok ? 'dot-on' : 'dot-off'" />
        <span class="strong">{{ testResult.ok ? '连通正常' : '连通失败' }}</span>
        <span v-if="testResult.rttMs !== null" class="muted">{{ testResult.rttMs }} ms</span>
      </div>
      <div class="muted mt8" style="font-size: 12px">{{ testResult.message }}</div>
      <div v-if="testResult.banner" class="mono muted mt8" style="font-size: 11px">{{ testResult.banner }}</div>
    </div>

    <template #footer>
      <div class="row" style="justify-content: space-between; width: 100%">
        <div class="row">
          <el-button :loading="testing" @click="runTest">测试连通性</el-button>
          <el-button @click="saveAsTemplate">存为模板</el-button>
        </div>
        <div class="row">
          <el-button @click="ui.connectionDrawer = null">取消</el-button>
          <el-button type="primary" :loading="saving" @click="save">保存</el-button>
        </div>
      </div>
    </template>
  </el-drawer>
</template>

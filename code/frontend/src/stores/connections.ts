/**
 * 连接中心存储：连接、分组、模板、在线探测、过滤视图、托盘条目。
 */
import { defineStore } from 'pinia';
import { computed, reactive, ref } from 'vue';
import { HELPER_DEFAULT_PORT } from '@shared/protocol';
import type { Connection, EnvType, Group, GroupInput, HostStatus, Template } from '@shared/protocol';
import {
  createConnection,
  createGroup,
  deleteConnection,
  deleteGroup,
  getConnection,
  listConnections,
  listGroups,
  listTemplates,
  probeConnections,
  updateConnection,
  updateGroup,
  wakeOnLan,
} from '@/api/rest';
import { secureDeletePrefix } from '@/services/secureStore';
import { useSettingsStore } from './settings';

export type QuickView = 'all' | 'favorites' | 'online' | 'recent' | 'offline';

export interface GroupTreeNode {
  id: number;
  label: string;
  color: string;
  children: GroupTreeNode[];
}

let probeTimer: number | null = null;

export const useConnectionsStore = defineStore('connections', () => {
  const connections = ref<Connection[]>([]);
  const groups = ref<Group[]>([]);
  const templates = ref<Template[]>([]);
  const statusMap = reactive<Record<number, HostStatus>>({});
  const probing = ref(false);
  const loading = ref(false);

  /* ---------- 过滤条件 ---------- */
  const quickView = ref<QuickView>('all');
  const groupId = ref<number | null>(null);
  const envFilter = ref<EnvType | null>(null);
  const tagFilter = ref<string | null>(null);
  const search = ref('');
  const viewMode = ref<'card' | 'table'>('card');

  const RECENT_WINDOW_MS = 7 * 24 * 3600 * 1000;

  const groupNames = computed(() => new Map(groups.value.map((g) => [g.id, g.name.toLowerCase()])));

  const filtered = computed<Connection[]>(() => {
    const kw = search.value.trim().toLowerCase();
    const gId = groupId.value;
    const env = envFilter.value;
    const tag = tagFilter.value;
    const view = quickView.value;
    const now = Date.now();
    let list = connections.value.filter((c) => {
      if (gId !== null && c.groupId !== gId) return false;
      if (env !== null && c.env !== env) return false;
      if (tag !== null && !c.tags.includes(tag)) return false;
      if (view === 'favorites' && !c.favorite) return false;
      if (view === 'recent') {
        if (!c.lastConnected) return false;
        if (now - Date.parse(c.lastConnected) > RECENT_WINDOW_MS) return false;
      }
      if (view === 'offline' && (groupProbeOff(c) || statusMap[c.id]?.online)) return false;
      if (kw) {
        // 分组名也参与搜索（设计里写明可按分组检索）
        const groupName = c.groupId !== null ? groupNames.value.get(c.groupId) ?? '' : '';
        const hay = `${c.name} ${c.host} ${c.port} ${c.note} ${c.tags.join(' ')} ${groupName}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    if (view === 'online') list = list.filter((c) => statusMap[c.id]?.online);
    if (view === 'recent') {
      list = [...list].sort((a, b) => (b.lastConnected ?? '').localeCompare(a.lastConnected ?? ''));
    }
    return list;
  });

  const countOf = (view: QuickView): number => {
    const now = Date.now();
    switch (view) {
      case 'all':
        return connections.value.length;
      case 'favorites':
        return connections.value.filter((c) => c.favorite).length;
      case 'online':
        return connections.value.filter((c) => statusMap[c.id]?.online).length;
      case 'offline':
        return connections.value.filter((c) => probeEnabled(c) && !statusMap[c.id]?.online).length;
      case 'recent':
        return connections.value.filter(
          (c) => c.lastConnected && now - Date.parse(c.lastConnected) <= RECENT_WINDOW_MS,
        ).length;
      default:
        return 0;
    }
  };

  const allTags = computed<string[]>(() => {
    const set = new Set<string>();
    for (const c of connections.value) for (const t of c.tags) set.add(t);
    return [...set];
  });

  /** el-tree 分组树（含父级聚合子级） */
  const groupTree = computed<GroupTreeNode[]>(() => {
    const byParent = new Map<number | null, Group[]>();
    for (const g of groups.value) {
      const key = g.parentId ?? null;
      const list = byParent.get(key) ?? [];
      list.push(g);
      byParent.set(key, list);
    }
    const build = (parentId: number | null): GroupTreeNode[] =>
      (byParent.get(parentId) ?? [])
        .slice()
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((g) => ({ id: g.id, label: g.name, color: g.color, children: build(g.id) }));
    return build(null);
  });

  function groupById(id: number | null): Group | undefined {
    if (id === null) return undefined;
    return groups.value.find((g) => g.id === id);
  }

  function connectionById(id: number | null): Connection | undefined {
    if (id === null) return undefined;
    return connections.value.find((c) => c.id === id);
  }

  /* ---------- 数据加载 ---------- */

  async function load(): Promise<void> {
    loading.value = true;
    try {
      const [conns, grps, tpls] = await Promise.all([listConnections(), listGroups(), listTemplates()]);
      connections.value = conns;
      groups.value = grps;
      templates.value = tpls;
      void updateTrayEntries();
    } finally {
      loading.value = false;
    }
  }

  async function reloadTemplates(): Promise<void> {
    templates.value = await listTemplates();
  }

  /** 刚连上一台主机：从后端重新读这一条（「最近连接」的时间由后端记），托盘菜单里的主机也跟着更新 */
  async function refreshAfterConnect(id: number): Promise<void> {
    try {
      const fresh = await getConnection(id);
      const index = connections.value.findIndex((c) => c.id === id);
      if (index >= 0) connections.value[index] = fresh;
      void updateTrayEntries();
    } catch {
      // 只是刷新列表显示，失败不影响会话
    }
  }

  /* ---------- 连接增删改 ---------- */

  async function addConnection(input: Omit<Connection, 'id' | 'lastConnected' | 'createdAt' | 'updatedAt'>): Promise<Connection> {
    const conn = await createConnection(input);
    connections.value.push(conn);
    void updateTrayEntries();
    void probeOne(conn.id); // 新建后马上探测，卡片不会先显示一阵「离线」
    return conn;
  }

  async function editConnection(id: number, input: Omit<Connection, 'id' | 'lastConnected' | 'createdAt' | 'updatedAt'>): Promise<Connection> {
    const conn = await updateConnection(id, input);
    const idx = connections.value.findIndex((c) => c.id === id);
    if (idx >= 0) connections.value[idx] = conn;
    void updateTrayEntries();
    void probeOne(id); // 地址或端口可能改了
    return conn;
  }

  /** 更新单个字段（如 TOFU 信任指纹写回） */
  async function patchConnection(id: number, patch: Partial<Connection>): Promise<void> {
    const conn = connections.value.find((c) => c.id === id);
    if (!conn) return;
    const merged: Connection = { ...conn, ...patch };
    const updated = await updateConnection(id, toInput(merged));
    const idx = connections.value.findIndex((c) => c.id === id);
    if (idx >= 0) connections.value[idx] = updated;
  }

  async function removeConnection(id: number): Promise<void> {
    await deleteConnection(id);
    connections.value = connections.value.filter((c) => c.id !== id);
    // 密钥不进数据库，但连接删除后同步清理系统密钥库
    await secureDeletePrefix(`conn:${id}:`);
    void updateTrayEntries();
  }

  async function toggleFavorite(id: number): Promise<void> {
    const conn = connections.value.find((c) => c.id === id);
    if (!conn) return;
    conn.favorite = !conn.favorite;
    await patchConnection(id, { favorite: conn.favorite });
    void updateTrayEntries();
  }

  function toInput(c: Connection): Omit<Connection, 'id' | 'lastConnected' | 'createdAt' | 'updatedAt'> {
    return {
      name: c.name,
      host: c.host,
      port: c.port,
      groupId: c.groupId,
      os: c.os,
      env: c.env,
      auth: c.auth,
      username: c.username,
      encoding: c.encoding,
      sshTunnel: c.sshTunnel,
      sshHost: c.sshHost,
      sshPort: c.sshPort,
      sshUser: c.sshUser,
      sshKeyPath: c.sshKeyPath,
      favorite: c.favorite,
      tags: [...c.tags],
      mac: c.mac,
      trustedFingerprint: c.trustedFingerprint,
      note: c.note,
      keymapMode: c.keymapMode,
      keymap: (c.keymap ?? []).map((row) => ({ ...row })),
      helperPort: c.helperPort ?? HELPER_DEFAULT_PORT,
    };
  }

  /* ---------- 在线探测 ---------- */

  /** 只探测一台（新建 / 编辑连接之后），不用等下一轮 */
  /** 这台主机的在线探测有没有被分组关掉（上级分组关了，子分组里的主机也不再探测） */
  function probeEnabled(conn: Pick<Connection, 'groupId'>): boolean {
    return !groupProbeOff(conn);
  }

  function groupProbeOff(conn: Pick<Connection, 'groupId'>): boolean {
    const byId = new Map(groups.value.map((g) => [g.id, g]));
    let groupId = conn.groupId;
    for (let depth = 0; groupId !== null && depth < 32; depth++) {
      const group = byId.get(groupId);
      if (!group) break;
      if (group.probe === false) return true;
      groupId = group.parentId;
    }
    return false;
  }

  async function probeOne(id: number): Promise<void> {
    if (groupProbeOff(connections.value.find((c) => c.id === id) ?? { groupId: null })) return;
    try {
      for (const st of await probeConnections([id])) statusMap[st.id] = st;
    } catch {
      // 探测失败不影响主流程
    }
  }

  async function probeOnce(): Promise<void> {
    const ids = connections.value.filter(probeEnabled).map((c) => c.id);
    if (ids.length === 0 || probing.value) return;
    probing.value = true;
    try {
      const statuses = await probeConnections(ids);
      for (const st of statuses) statusMap[st.id] = st;
    } catch {
      // 探测失败不影响主流程
    } finally {
      probing.value = false;
    }
  }

  /** 每次启动 / 停止探测都换代；上一代的循环发现代次变了就自行退出，不会残留 */
  let probeGeneration = 0;

  function startProbing(): void {
    const settingsStore = useSettingsStore();
    const generation = ++probeGeneration;
    const tick = async () => {
      await probeOnce();
      if (generation !== probeGeneration) return;
      // 每轮重新读取间隔：用户在设置里改了探测周期，下一轮就生效
      const intervalMs = Math.max(5, settingsStore.settings?.probeInterval ?? 30) * 1000;
      probeTimer = window.setTimeout(() => void tick(), intervalMs);
    };
    void tick();
  }

  function stopProbing(): void {
    probeGeneration += 1;
    if (probeTimer !== null) {
      window.clearTimeout(probeTimer);
      probeTimer = null;
    }
  }

  function onlineOf(id: number): boolean {
    return statusMap[id]?.online ?? false;
  }

  function rttOf(id: number): number | null {
    return statusMap[id]?.rttMs ?? null;
  }

  /* ---------- WoL ---------- */

  async function wakeUp(conn: Connection): Promise<boolean> {
    try {
      const res = await wakeOnLan(conn.mac);
      return !!res.ok;
    } catch {
      return false;
    }
  }

  /* ---------- 分组 ---------- */

  async function addGroup(input: GroupInput): Promise<void> {
    const g = await createGroup(input);
    groups.value.push(g);
  }

  async function editGroup(id: number, input: GroupInput): Promise<void> {
    const g = await updateGroup(id, input);
    const idx = groups.value.findIndex((x) => x.id === id);
    if (idx >= 0) groups.value[idx] = g;
  }

  async function removeGroup(id: number): Promise<void> {
    await deleteGroup(id);
    groups.value = groups.value.filter((g) => g.id !== id);
    // 组内连接解除分组归属
    for (const c of connections.value) {
      if (c.groupId === id) {
        c.groupId = null;
        void patchConnection(c.id, { groupId: null });
      }
    }
    if (groupId.value === id) groupId.value = null;
  }

  /* ---------- 托盘 ---------- */

  async function updateTrayEntries(): Promise<void> {
    const bridge = window.ovnc;
    if (!bridge) return;
    const favorites = connections.value.filter((c) => c.favorite).slice(0, 5);
    const recent = [...connections.value]
      .filter((c) => c.lastConnected)
      .sort((a, b) => (b.lastConnected ?? '').localeCompare(a.lastConnected ?? ''))
      .slice(0, 5);
    const seen = new Set<number>();
    const entries = [...favorites, ...recent]
      .filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)))
      .map((c) => ({ id: c.id, name: c.name }));
    try {
      await bridge.tray.setEntries(entries);
    } catch {
      // 静默跳过
    }
  }

  return {
    connections,
    groups,
    templates,
    statusMap,
    probing,
    loading,
    quickView,
    groupId,
    envFilter,
    tagFilter,
    search,
    viewMode,
    filtered,
    allTags,
    groupTree,
    countOf,
    groupById,
    connectionById,
    load,
    reloadTemplates,
    refreshAfterConnect,
    addConnection,
    editConnection,
    patchConnection,
    removeConnection,
    toggleFavorite,
    toInput,
    probeOnce,
    probeEnabled,
    startProbing,
    stopProbing,
    onlineOf,
    rttOf,
    wakeUp,
    addGroup,
    editGroup,
    removeGroup,
    updateTrayEntries,
  };
});

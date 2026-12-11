<script setup lang="ts">
/**
 * 键位映射表编辑器：本地修饰键 → 发送到远程的修饰键。
 * 设置页（全局映射）和连接抽屉（给单台主机单独设置）共用。
 */
import { Check } from '@element-plus/icons-vue';
import type { KeymapRow } from '@shared/protocol';

const props = defineProps<{
  modelValue: KeymapRow[];
  /** 表为空时显示的说明 */
  emptyText?: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: KeymapRow[]): void;
  /** 用户点了「套用办公预设」：调用方可以顺带把预设切成「办公」 */
  (e: 'apply-office', rows: KeymapRow[]): void;
}>();

const LOCAL_MODS = ['Meta', 'Alt', 'Control', 'Shift', 'CapsLock'];
const REMOTE_MODS = ['Control', 'Alt', 'Super', 'Shift', 'CapsLock', 'Meta'];
/** office 预设：macOS Cmd → 远程 Ctrl、Option → Super、本地 Ctrl → Alt */
const OFFICE_ROWS: KeymapRow[] = [
  { local: 'Meta', remote: 'Control' },
  { local: 'Alt', remote: 'Super' },
  { local: 'Control', remote: 'Alt' },
];

function setRow(index: number, field: 'local' | 'remote', value: string): void {
  const rows = props.modelValue.map((row) => ({ ...row }));
  rows[index] = { ...rows[index], [field]: value };
  emit('update:modelValue', rows);
}

function add(): void {
  emit('update:modelValue', [
    ...props.modelValue.map((row) => ({ ...row })),
    { local: 'Meta', remote: 'Control' },
  ]);
}

function remove(index: number): void {
  emit('update:modelValue', props.modelValue.filter((_, i) => i !== index).map((row) => ({ ...row })));
}

function applyOffice(): void {
  const rows = OFFICE_ROWS.map((row) => ({ ...row }));
  emit('update:modelValue', rows);
  emit('apply-office', rows);
}
</script>

<template>
  <div>
    <el-table :data="modelValue" size="small" :empty-text="emptyText ?? '暂无自定义映射'">
      <el-table-column label="本地修饰键" width="170">
        <template #default="{ $index }">
          <el-select
            :model-value="modelValue[$index]?.local"
            size="small"
            @update:model-value="(v: string) => setRow($index, 'local', v)"
          >
            <el-option v-for="m in LOCAL_MODS" :key="m" :label="m" :value="m" />
          </el-select>
        </template>
      </el-table-column>
      <el-table-column label="发送到远程" width="170">
        <template #default="{ $index }">
          <el-select
            :model-value="modelValue[$index]?.remote"
            size="small"
            @update:model-value="(v: string) => setRow($index, 'remote', v)"
          >
            <el-option v-for="m in REMOTE_MODS" :key="m" :label="m" :value="m" />
          </el-select>
        </template>
      </el-table-column>
      <el-table-column width="80">
        <template #default="{ $index }">
          <el-button size="small" text type="danger" @click="remove($index)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>
    <div class="row mt8">
      <el-button size="small" @click="add">添加映射</el-button>
      <el-button size="small" :icon="Check" @click="applyOffice">套用办公预设</el-button>
    </div>
  </div>
</template>

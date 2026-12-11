<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Lock } from '@element-plus/icons-vue';
import { verifyMasterPassword } from '@/api/rest';
import { useUiStore } from '@/stores/ui';

const emit = defineEmits<{ (e: 'unlocked'): void }>();
const ui = useUiStore();

const password = ref('');
const loading = ref(false);
const shake = ref(false);

async function unlock(): Promise<void> {
  if (!password.value) return;
  loading.value = true;
  try {
    const res = await verifyMasterPassword(password.value);
    if (res.ok) {
      ui.locked = false;
      password.value = '';
      emit('unlocked');
    } else {
      shake.value = true;
      ElMessage.error('主密码不正确');
      window.setTimeout(() => (shake.value = false), 500);
    }
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  // 挂载即锁定输入焦点
  window.setTimeout(() => {
    const input = document.querySelector<HTMLInputElement>('.lock-card input');
    input?.focus();
  }, 100);
});
</script>

<template>
  <div class="lock-overlay">
    <div class="lock-card" :class="{ shake }">
      <div class="state-badge" style="margin: 0 auto 12px; width: 44px; height: 44px">
        <el-icon :size="20"><Lock /></el-icon>
      </div>
      <div class="strong" style="font-size: 16px; margin-bottom: 6px">OpenVNCForMe 已锁定</div>
      <div class="muted" style="font-size: 12px; margin-bottom: 16px">输入主密码解锁；连接与密钥在锁定期间不可用</div>
      <el-input
        v-model="password"
        type="password"
        placeholder="主密码"
        show-password
        :disabled="loading"
        @keyup.enter="unlock"
      />
      <el-button type="primary" style="width: 100%; margin-top: 12px" :loading="loading" @click="unlock">
        解锁
      </el-button>
    </div>
  </div>
</template>

<style scoped>
.shake { animation: lock-shake 0.4s; }
@keyframes lock-shake {
  0%, 100% { transform: translateX(0); }
  25% { transform: translateX(-8px); }
  75% { transform: translateX(8px); }
}
</style>

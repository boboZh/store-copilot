<template>
  <view
    ><picker
      v-if="stream === 'B'"
      :disabled="disabled"
      :range="modeNames"
      :value="modeIndex"
      @change="chooseMode"
    >
      <view class="choice"
        ><text>巡查方式</text><text>{{ modes[modeIndex].name }} ›</text></view
      >
    </picker>
    <view v-else-if="canAssign">
      <picker
        :disabled="disabled"
        :range="receiverNames"
        :value="receiverIndex"
        @change="chooseReceiver"
      >
        <view class="choice"
          ><text>交接 @</text
          ><text
            >{{
              choice && !receiverIndex ? '请重新核对接收人' : receiverNames[receiverIndex]
            }}
            ›</text
          ></view
        >
      </picker>
      <text class="hint">仅日常交接生效，不指定也能提交。</text>
      <button v-if="receiverError" class="button secondary" @tap="loadReceivers">
        接收人加载失败，点击重试
      </button>
    </view>
  </view>
</template>
<script setup lang="ts">
import { computed, ref, watch, onMounted } from 'vue';
import { report, type TaskPerson } from '@/api/report';
import { useUserStore, useAppStore } from '@/stores';
const props = defineProps<{ stream: 'A' | 'B'; choice: string; disabled: boolean }>();
const emit = defineEmits<{ select: [value: string]; invalid: [value: boolean] }>();
const user = useUserStore(),
  app = useAppStore();
function setChoice(value: string) {
  emit('select', value);
}
const modes = [
  { id: '', name: '自动识别' },
  { id: 'ONSITE', name: '现场巡查' },
  { id: 'REMOTE', name: '远程巡查' },
];
const canAssign = computed(() => user.can('memo.create') && user.can('memo.handover.assign'));
const receivers = ref<TaskPerson[]>([]);
const receiverError = ref(false);
const modeIndex = computed(() =>
  Math.max(
    0,
    modes.findIndex((m) => m.id === props.choice),
  ),
);
const receiverIndex = computed(
  () => receivers.value.findIndex((p) => p.membership_id === props.choice) + 1,
);
const receiverNames = computed(() => ['不指定', ...receivers.value.map((p) => p.name)]);
async function loadReceivers() {
  if (!canAssign.value || props.stream !== 'A' || !app.isConnected) return;
  receiverError.value = false;
  try {
    const epoch = user.viewEpoch;
    const list = await report.receivers(user.currentStoreId);
    if (epoch === user.viewEpoch && canAssign.value) receivers.value = list;
  } catch {
    receiverError.value = true;
  }
}
function chooseMode(e: { detail: { value: string | number } }) {
  setChoice(modes[Number(e.detail.value)].id);
}
function chooseReceiver(e: { detail: { value: string | number } }) {
  setChoice(receivers.value[Number(e.detail.value) - 1]?.membership_id ?? '');
}
watch(
  () => [app.isConnected, user.viewEpoch, canAssign.value],
  (online) => {
    receivers.value = [];
    if (online[0]) void loadReceivers();
  },
);

const modeNames = modes.map((m) => m.name);
watch(
  () => props.stream === 'A' && !!props.choice && !receiverIndex.value,
  (value) => emit('invalid', value),
  { immediate: true },
);
onMounted(loadReceivers);
</script>
<style scoped lang="scss">
.hint {
  font-size: 24rpx;
  color: #526b67;
}
.button {
  min-height: 48px;
  font-size: 26rpx;
  color: #006e61;
  background: #e0f6ef;
}
.choice {
  display: flex;
  justify-content: space-between;
  align-items: center;
  min-height: 48px;
  color: #006e61;
  gap: 20rpx;
  overflow-wrap: anywhere;
}
</style>

<template>
  <view class="page">
    <inspection-progress />
    <view v-if="failure || voice?.invalidated || queue.storageError" class="panel">
      <text>{{ failure || queue.storageError || '门店或登录身份已变更，请重新进入录音页' }}</text>
      <navigator open-type="switchTab" url="/pages/mine/index" class="button store-link"
        >查看我的门店</navigator
      >
    </view>
    <template v-else-if="!!voice">
      <view class="header">
        <text class="title">{{ user.currentStore?.storeName }}</text>
        <text class="badge">{{ stream === 'B' ? '门店巡查' : '随手记事' }}</text>
      </view>
      <view v-if="tracks.length > 1" class="switcher">
        <button
          v-for="tab in tracks"
          :key="tab.id"
          :class="{ selected: stream === tab.id }"
          :disabled="voice.busy || editing"
          @tap="changeTrack(tab.id)"
        >
          {{ tab.label }}
        </button>
      </view>
      <text v-if="!app.isConnected && !voice.draftError" class="offline"
        >当前离线，可输入文字和添加图片。联网后自动同步。</text
      >
      <view v-if="voice.draftError" class="panel">
        <text>{{ voice.draftError }}</text>
        <button class="button" @tap="voice.checkDraft()">重新读取草稿</button>
      </view>
      <view v-else-if="voice.hasPendingDraft" class="panel">
        <text class="title">恢复上次的录入？</text>
        <text v-if="voice.pendingDraft" class="preview">{{
          voice.pendingDraft.slice(0, 120)
        }}</text>
        <text v-if="voice.pendingImages.length" class="hint"
          >已选 {{ voice.pendingImages.length }} 张图片</text
        >
        <button class="button" @tap="voice.restoreDraft()">恢复草稿</button>
        <button class="button secondary" @tap="confirmDiscard">丢弃草稿</button>
      </view>
      <view v-else class="panel">
        <view class="header">
          <text class="label">{{ labels[voice.phase] }}</text>
          <text class="hint">{{ voice.text.length }} 字</text>
        </view>
        <textarea
          v-model="voice.text"
          :disabled="voice.busy || editing"
          :maxlength="-1"
          placeholder="说话时实时转写，停止后可编辑文字"
          @blur="voice.saveDraft()"
        />
        <view class="header">
          <text class="label">现场图片</text>
          <text class="hint">{{ voice.imagePaths.length }} / {{ MAX_IMAGES }}</text>
        </view>
        <view class="photo-grid">
          <view v-for="(path, index) in voice.imagePaths" :key="path" class="thumbnail">
            <image :src="path" mode="aspectFill" />
            <button
              :aria-label="'移除第' + (index + 1) + '张图片'"
              :disabled="voice.busy || editing"
              class="remove-photo"
              hover-class="remove-photo-pressed"
              @tap.stop="removeImage(index)"
            >
              <view class="close-icon" />
            </button>
          </view>
          <button
            v-if="voice.imagePaths.length < MAX_IMAGES"
            class="add-photo"
            :disabled="voice.busy || editing"
            :loading="voice.choosingImages"
            @tap="addImages"
          >
            <text v-if="!voice.choosingImages" class="add-icon">＋</text>
            {{ voice.choosingImages ? '处理中' : '拍照或选图' }}
          </button>
        </view>
        <report-choice
          :key="stream"
          :stream="stream"
          :choice="voice.reportChoice"
          :disabled="editing || voice.busy"
          @select="setChoice"
          @invalid="receiverInvalid = $event"
        />
        <text v-if="voice.message" class="notice">{{ voice.message }}</text>
        <text v-if="voice.switchingBackup" class="hint">正在连接备用模型</text>
        <button v-if="voice.phase === 'recording'" class="button stop" @tap="voice.stop()">
          停止录音
        </button>
        <button
          v-else-if="voice.phase === 'connecting'"
          class="button secondary"
          @tap="voice.interrupt()"
        >
          取消连接
        </button>
        <button
          v-else
          class="button"
          :class="{ secondary: !!voice.text.trim() }"
          :loading="voice.busy"
          :disabled="voice.busy || editing || !app.isConnected"
          @tap="voice.start()"
        >
          {{ voice.busy ? '等待最终文字' : voice.text ? '继续录音' : '开始录音' }}
        </button>
        <button
          class="button"
          :disabled="voice.busy || editing || !voice.text.trim()"
          :loading="submitting"
          @tap="submit"
        >
          {{ app.isConnected ? '提交' : '保存到待同步队列' }}
        </button>
        <SubscribeHint
          v-if="stream === 'A' && app.isConnected"
          ref="subscription"
          operation="memo.create"
        />
        <text v-if="!voice.text.trim() && !voice.busy" class="notice">录入文字后可提交</text>
      </view>
      <text
        v-if="
          lastReceipt &&
          (queue.isPending(lastReceipt) || receiptUrl) &&
          !voice.busy &&
          !voice.text &&
          !voice.imagePaths.length &&
          !voice.hasPendingDraft
        "
        class="notice"
      >
        {{ receiptUrl ? '已提交到原门店' : '已存入本机，等待同步' }}
      </text>
      <navigator v-if="receiptUrl" class="notice receipt" :url="receiptUrl"
        >查看刚提交的记录 ›</navigator
      >
      <text v-if="queue.warning" class="notice warning">{{ queue.warning }}</text>
      <navigator
        v-if="queue.waitingCount"
        open-type="switchTab"
        url="/pages/mine/index"
        class="notice warning"
      >
        {{ queue.waitingCount }} 条记事的接收人已不可选，前往“我的”处理 ›
      </navigator>
      <text v-if="queue.pending > queue.waitingCount" class="notice">
        当前角色在本店有 {{ queue.pending - queue.waitingCount }} 条{{
          queue.syncing ? '正在同步' : '待同步'
        }}，可在“我的”查看状态。
      </text>
      <text v-if="voice.warning" class="notice warning">{{ voice.warning }}</text>
      <text class="notice"
        >来电或切到后台会停止录音。草稿仅保存在本机，不保存录音，未转写的内容需补录。</text
      >
    </template>
    <view v-else aria-label="正在加载录入页">
      <view class="header">
        <view class="placeholder" />
        <view class="placeholder short" />
      </view>
      <view class="panel">
        <text class="label">录入内容</text>
        <view class="placeholder input" />
        <text class="label">现场图片</text>
        <view class="placeholder photo" />
      </view>
    </view>
  </view>
</template>

<script setup lang="ts">
import SubscribeHint from '../report/SubscribeHint.vue';
import { computed, ref, onUnmounted, reactive, shallowRef, type UnwrapNestedRefs } from 'vue';
import { onLoad, onHide, onShow, onUnload } from '@dcloudio/uni-app';
import { useStoreVoice } from '@/features/voice/use-store-voice';
import {
  chooseImages,
  cleanDraftImages,
  MAX_IMAGES,
  persistImage,
  rememberImageCleanup,
} from '@/features/voice/images';
import { useVoiceQueue } from '@/features/voice/queue';
import { useAppStore, useUserStore } from '@/stores';
import { RequestError } from '@/types/api';

const subscription = ref<InstanceType<typeof SubscribeHint>>();
const user = useUserStore();
const app = useAppStore();
const queue = useVoiceQueue();
const allTracks = [
  { id: 'B', label: '门店巡查' },
  { id: 'A', label: '随手记事' },
] as const;
const tracks = computed(() =>
  allTracks.filter((tab) => user.canDraft(tab.id === 'A' ? 'memo.create' : 'inspection.create')),
);
const stream = ref<'A' | 'B'>('A');
const submitting = ref(false);
const lastReceipt = ref('');
const editing = computed(() => submitting.value || !!voice.value?.choosingImages);
const voice = shallowRef<UnwrapNestedRefs<ReturnType<typeof useStoreVoice>>>();
const failure = ref('');
const labels = {
  idle: '录入内容',
  connecting: '正在连接',
  recording: '正在录音',
  finishing: '正在整理文字',
};
let visible = false;
let disposed = false;

const receiverInvalid = ref(false);
function setChoice(choice: string) {
  const editor = voice.value;
  if (!editor || editor.busy || editing.value || editor.invalidated) return;
  editor.reportChoice = choice;
  editor.saveDraft();
}
const receiptUrl = computed(() => {
  const r = queue.receipt;
  return r &&
    r.scope === user.partition &&
    user.can(r.stream === 'A' ? 'memo.own.read' : 'inspection.read') &&
    r.store === user.currentStoreId &&
    r.clientId === lastReceipt.value
    ? '/pages/' + (r.stream === 'A' ? 'memos' : 'inspections') + '/detail?id=' + r.id
    : '';
});
function changeTrack(target: 'A' | 'B') {
  const previous = voice.value;
  if (
    previous &&
    (target === stream.value || previous.invalidated || previous.busy || editing.value)
  )
    return;
  if (!tracks.value.some((t) => t.id === target)) return;
  // 读不到的草稿未开放编辑，切轨时保留原件。正常编辑仍须保存成功才能离开。
  if (previous && !previous.draftError && !previous.saveDraft()) return;
  previous?.dispose();
  lastReceipt.value = '';
  receiverInvalid.value = false;
  stream.value = target;
  voice.value = reactive(useStoreVoice(target));
  if (visible) {
    voice.value.show();
  }
}

onLoad(async (query) => {
  try {
    if (!user.isLoggedIn) throw new Error('请先登录');
    const scope = user.draftScope;
    const storeId = user.currentStoreId;
    const origin = user.partition;
    if (app.isConnected) {
      try {
        await user.reloadProfile();
      } catch (error) {
        // 已完成登录的用户可在断网或超时后本地编辑，发送前队列仍会重新校验。
        if (!(error instanceof RequestError && error.statusCode === 0)) throw error;
      }
    }
    if (disposed) return;
    user.checkScope(scope);
    if (storeId !== user.currentStoreId || origin !== user.partition)
      throw new Error('门店或角色已变更，请重新核对后录入');
    if (query?.stream && query.stream !== 'A' && query.stream !== 'B')
      throw new Error('请选择录入类型后重新进入');
    const selected = tracks.value.find((t) => !query?.stream || t.id === query.stream);
    if (!selected)
      throw new Error(query?.stream === 'B' ? '当前角色无巡查权限' : '当前角色无录入权限');
    changeTrack(selected.id);
  } catch (error) {
    failure.value = error instanceof Error ? error.message : '暂时无法获取门店权限';
  }
});

function clean(paths: string[], detach?: () => boolean) {
  const editor = voice.value;
  if (!paths.length) {
    detach?.();
    return;
  }
  // 新选但未写入草稿的图片没有引用可保留，存储已满时仍应尝试直接清理。
  if (!rememberImageCleanup(paths) && detach) {
    if (editor) editor.message = '图片清理记录保存失败，已保留草稿';
    return;
  }
  if (detach && !detach()) return;
  cleanDraftImages(paths, () => {
    if (editor && editor === voice.value && !editor.invalidated)
      editor.message = '部分本机图片清理失败，请检查存储空间';
  });
}

async function addImages() {
  const editor = voice.value;
  if (
    !editor ||
    editor.invalidated ||
    editor.draftError ||
    editor.busy ||
    editor.hasPendingDraft ||
    editing.value
  )
    return;
  editor.choosingImages = true;
  try {
    const paths = await chooseImages(editor.imagePaths.length);
    for (const src of paths) {
      if (editor.invalidated || editor.hasPendingDraft) break;
      const saved = await persistImage(src);
      if (editor.invalidated || editor.hasPendingDraft) {
        clean([saved]);
        break;
      }
      editor.imagePaths.push(saved);
      if (!editor.saveDraft()) {
        editor.imagePaths.pop();
        clean([saved]);
        break;
      }
    }
  } catch (error) {
    if (!editor.invalidated)
      editor.message = error instanceof Error ? error.message : '添加图片失败';
  } finally {
    editor.choosingImages = false;
  }
}

function removeImage(index: number) {
  const editor = voice.value;
  if (!editor || editor.invalidated || editor.busy || editing.value || !editor.imagePaths[index])
    return;
  const path = editor.imagePaths[index];
  clean([path], () => {
    editor.imagePaths.splice(index, 1);
    if (editor.saveDraft()) return true;
    editor.imagePaths.splice(index, 0, path);
    return false;
  });
}

function confirmDiscard() {
  const editor = voice.value;
  if (!editor || editor.invalidated || !editor.hasPendingDraft) return;
  uni.showModal({
    title: '丢弃本机草稿？',
    content: '文字和本机保存的图片将一起删除，删除后无法恢复。',
    confirmText: '丢弃',
    success: ({ confirm }) => {
      if (!confirm || !visible || editor.invalidated || !editor.hasPendingDraft) return;
      clean([...editor.pendingImages], editor.discardDraft);
    },
  });
}

async function submit() {
  const editor = voice.value;
  if (
    !editor ||
    editor.invalidated ||
    editing.value ||
    editor.busy ||
    editor.hasPendingDraft ||
    !editor.text.trim() ||
    !editor.saveDraft()
  )
    return;
  if (stream.value === 'A' && editor.reportChoice && receiverInvalid.value && app.isConnected) {
    editor.message = '请重新核对交接接收人或选择不指定';
    return;
  }
  submitting.value = true;
  try {
    const text = editor.text;
    const paths = [...editor.imagePaths];
    const choice = editor.reportChoice;
    const isCurrent = () =>
      visible && !editor.invalidated && !editor.hasPendingDraft && editor.text === text;
    if (
      stream.value === 'A' &&
      visible &&
      app.isConnected &&
      queue.canEnqueueMemo(text, paths, isCurrent, choice)
    )
      subscription.value?.request();
    lastReceipt.value = await queue.enqueue(stream.value, text, paths, isCurrent, choice);
    editor.resetAfterQueue();
  } catch (error) {
    if (!editor.invalidated)
      editor.message = error instanceof Error ? error.message : '无法加入同步队列';
    return;
  } finally {
    submitting.value = false;
  }
  const current = lastReceipt.value;
  // 仅当前前台的主动提交可以跳转。后台补传不打断新录入。
  if (!app.isConnected) return;
  await queue.sync();
  if (
    visible &&
    voice.value === editor &&
    !editor.invalidated &&
    !editor.busy &&
    !editing.value &&
    !editor.text &&
    !editor.imagePaths.length &&
    !editor.hasPendingDraft &&
    lastReceipt.value === current &&
    receiptUrl.value
  )
    uni.navigateTo({ url: receiptUrl.value });
}

onShow(() => {
  visible = true;
  voice.value?.show();
});
onHide(() => {
  visible = false;
  voice.value?.hide();
});
function dispose() {
  if (disposed) return;
  disposed = true;
  visible = false;
  voice.value?.dispose();
}
onUnload(dispose);
onUnmounted(dispose);
</script>

<style scoped lang="scss">
@use '../report/photo-grid.scss';
.page {
  min-height: 100vh;
  background: linear-gradient(#e0f6ef, #f2f6f5 380rpx);
  color: #142e2b;
  padding: 32rpx 32rpx calc(48rpx + env(safe-area-inset-bottom));
}
.panel {
  background: #fff;
  border-radius: 32rpx;
  padding: 32rpx;
  border: 1rpx solid #d6e2df;
}
.header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16rpx;
  margin-bottom: 24rpx;
}
.placeholder {
  background: #e3eeeb;
  border-radius: 20rpx;
  width: 40%;
  height: 48rpx;
}
.placeholder.short {
  width: 22%;
}
.placeholder.input {
  width: 100%;
  height: 22vh;
  min-height: 120px;
  margin: 24rpx 0;
}
.placeholder.photo {
  width: 30%;
  height: 148rpx;
  margin-top: 24rpx;
}
.title {
  font-size: 36rpx;
  font-weight: 600;
  word-break: break-all;
}
.badge {
  flex-shrink: 0;
  background: #fff;
  color: #006e61;
  padding: 10rpx 20rpx;
  border-radius: 99rpx;
}
.label {
  font-size: 32rpx;
  font-weight: 600;
}
.hint,
.notice {
  display: block;
  font-size: 26rpx;
  color: #526b67;
}
.notice {
  margin-top: 24rpx;
}
.warning {
  color: #b12c36;
}
textarea,
.preview {
  display: block;
  width: 100%;
  padding: 24rpx;
  font-size: 32rpx;
  line-height: 1.5;
  border-radius: 20rpx;
  background: #f5f8f7;
  word-break: break-all;
  margin: 24rpx 0;
}
textarea {
  height: 22vh;
  min-height: 120px;
  border: 1px solid #7a928d;
}
.button {
  min-height: 48px;
  display: flex;
  justify-content: center;
  align-items: center;
  line-height: 1.5;
  border-radius: 20rpx;
  margin-top: 24rpx;
  padding: 24rpx;
  background: #006e61;
  color: white;
  font-size: 32rpx;
}
.store-link {
  box-sizing: border-box;
  min-height: 40px;
  padding: 12rpx 24rpx;
  font-size: 28rpx;
  border-radius: 16rpx;
}
.button::after {
  border: none;
}
.button[disabled] {
  background: #e5ebe9;
  color: #5c6d68;
}
.secondary {
  background: $sc-bg-card;
  color: $sc-text-primary;
  border: 1px solid $sc-control-border;
}
.stop {
  background: #b12c36;
}
.switcher {
  display: flex;
  gap: 8rpx;
  padding: 8rpx;
  background: #fff;
  border-radius: 24rpx;
  margin-bottom: 24rpx;
}
.switcher button {
  min-height: 48px;
  margin: 0;
  padding: 12rpx;
  font-size: 28rpx;
  line-height: 1.5;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 16rpx;
  background: #fff;
  color: #365651;
}
button::after {
  border: 0;
}
.switcher button {
  flex: 1;
}
.switcher .selected {
  background: #d5f6f0;
  font-weight: 600;
  color: #006e61;
}
.switcher button[disabled] {
  color: #5c6d68;
  background: #e5ebe9;
}
.offline {
  display: block;
  padding-bottom: 24rpx;
  color: #365651;
}
.receipt {
  display: flex;
  align-items: center;
  justify-content: center;
  color: #006e61;
  min-height: 48px;
}
</style>

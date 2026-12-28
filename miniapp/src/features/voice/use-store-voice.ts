import { ref, watch } from 'vue';
import { appConfig } from '@/config';
import { useUserStore } from '@/stores';
import { setRecordingInterruptListener } from './pcm-recorder';
import { useVoiceInput } from './use-voice-input';

export function useStoreVoice(stream: 'A' | 'B') {
  const user = useUserStore();
  const partition = user.partition;
  const scope = user.draftScope;
  const epoch = user.viewEpoch;
  const operation = stream === 'A' ? 'memo.create' : 'inspection.create';
  const storeId = user.currentStoreId;
  function permitted() {
    return (
      !!user.profile &&
      user.isLoggedIn &&
      user.canDraft(operation) &&
      user.partition === partition &&
      user.viewEpoch === epoch
    );
  }

  if (!partition || !user.profile || !scope || !storeId || !permitted()) {
    throw new Error('当前门店或角色无录入权限，请在“我的”核对');
  }

  // 草稿跨重新登录保留；正在进行的录音只属于创建它的这次登录和视角。
  const invalidated = ref(false);
  const choosingImages = ref(false);
  function current() {
    return !invalidated.value && user.draftScope === scope && permitted();
  }
  const voice = useVoiceInput({
    url: appConfig.voiceUrl,
    headers: {
      'X-Store-Id': storeId,
      'X-Workstream': stream,
      'X-Operation': operation,
      'X-Session-Ref': user.profile.sessionRef,
      'X-Context-Version': user.profile.contextVersion,
    },
    draftKey: ['sc_voice', partition, stream, operation].join(':'),
    async authorization() {
      if (!detach || !current() || !user.can(operation)) throw new Error('录入身份已变更');
      const token = await user.accessToken();
      if (!detach || !current() || !user.can(operation)) throw new Error('录入身份已变更');
      return 'Bearer ' + token;
    },
  });

  let detach: (() => void) | undefined;
  function hide() {
    detach?.();
    detach = undefined;
    if (invalidated.value) return;
    // 打开系统相册或相机也可能触发 hide。静止编辑时保存原位，不打断本次选图。
    if (choosingImages.value && !voice.busy.value) voice.saveDraft();
    else voice.pauseDraft();
  }
  function show() {
    if (!current() || detach) return;
    detach = setRecordingInterruptListener(voice.pauseDraft);
    voice.checkDraft();
  }
  function invalidate() {
    detach?.();
    detach = undefined;
    voice.release();
    invalidated.value = true;
  }
  const stopWatching = watch(
    current,
    (valid) => {
      if (!valid && !invalidated.value) invalidate();
    },
    { flush: 'sync' },
  );

  wx.onAppHide(hide);
  function dispose() {
    stopWatching();
    wx.offAppHide(hide);
    invalidate();
  }

  return { ...voice, invalidated, choosingImages, show, hide, dispose };
}

import { appConfig } from '@/config';
import { useUserStore } from '@/stores';
import { useVoiceInput } from './use-voice-input';

export function useVoicePoc() {
  const user = useUserStore();
  const owner = user.profile?.userId || user.draftScope || 'poc';
  return useVoiceInput({
    draftKey: `sc_voice_poc:${owner}:${user.tenantId}:${user.currentStoreId}`,
    url: appConfig.voicePocUrl,
    authorization: () => (appConfig.voicePocToken ? `Bearer ${appConfig.voicePocToken}` : ''),
  });
}

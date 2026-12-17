import { defineStore } from 'pinia';
import { ref } from 'vue';

export const useAppStore = defineStore('app', () => {
  const isConnected = ref(true);
  const networkType = ref<string>('unknown');
  let monitorInitialized = false;

  function initNetworkMonitor(): void {
    if (monitorInitialized) return;
    monitorInitialized = true;

    uni.getNetworkType({
      success: (res) => {
        networkType.value = res.networkType;
        isConnected.value = res.networkType !== 'none';
      },
    });

    uni.onNetworkStatusChange((res) => {
      isConnected.value = res.isConnected;
      networkType.value = res.networkType;
    });
  }

  return {
    isConnected,
    networkType,
    initNetworkMonitor,
  };
});

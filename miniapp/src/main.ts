import { createSSRApp } from 'vue';
import App from './App.vue';
import { appConfig } from '@/config';
import { useUserStore } from '@/stores';
import { pinia } from './stores';

export function createApp() {
  const app = createSSRApp(App);
  app.use(pinia);
  if (appConfig.platformV2)
    app.mixin({
      onShow() {
        const user = useUserStore(pinia);
        if (user.isLoggedIn && !user.switching && !user.paused)
          void user.reloadProfile().catch(() => {});
      },
    });
  return {
    app,
    pinia,
  };
}

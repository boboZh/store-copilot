import { fileURLToPath, URL } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'

export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, process.cwd(), '')
	return {
		base: env.VITE_BASE_PATH || '/',
		plugins: [
			vue(),
			Components({
				dirs: ['src/components'],
				dts: false,
				// 样式在 main.ts 统一加载，避免重复生成按需样式。
				resolvers: [ElementPlusResolver({ importStyle: false })],
			}),
		],
		resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
		server: {
			port: 2001,
			host: '127.0.0.1',
			proxy: env.API_PROXY_TARGET ? { '/api': { target: env.API_PROXY_TARGET, changeOrigin: true } } : undefined,
		},
		css: {
			preprocessorOptions: {
				scss: { additionalData: '@use "@/styles/variables.scss" as *;' },
			},
		},
	}
})

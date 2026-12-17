import js from '@eslint/js'
import pluginVue from 'eslint-plugin-vue'
import { defineConfigWithVueTs, vueTsConfigs } from '@vue/eslint-config-typescript'
import prettier from 'eslint-config-prettier/flat'
import globals from 'globals'

export default defineConfigWithVueTs(
	{ ignores: ['dist/**', 'node_modules/**'] },
	js.configs.recommended,
	pluginVue.configs['flat/essential'],
	vueTsConfigs.recommended,
	{
		files: ['src/**/*.{ts,vue}'],
		languageOptions: { globals: globals.browser },
		rules: { 'vue/multi-word-component-names': 'off' },
	},
	{
		files: ['vite.config.ts', 'eslint.config.js'],
		languageOptions: { globals: globals.node },
	},
	prettier,
)

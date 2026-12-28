<template>
	<el-checkbox-group v-model="selected">
		<section v-for="[title, rows] of groups" :key="title">
			<h4>{{ title }}</h4>
			<el-checkbox
				v-for="p in rows"
				:key="p.code"
				:value="p.code"
				:disabled="!p.configurable || !editable.includes(p.code)"
			>
				{{ p.name }}
			</el-checkbox>
		</section>
	</el-checkbox-group>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import type { Permission } from '@/api/roles'
const selected = defineModel<string[]>({ required: true })
const props = defineProps<{ items: Permission[]; editable: string[] }>()
const clients = { WEB: '管理后台', WECHAT_MINI: '小程序', SERVER: '服务端资格' }
const groups = computed(() => {
	const result = new Map<string, Permission[]>()
	for (const p of props.items) {
		const title = p.module + ' · ' + p.clients.map(c => clients[c]).join(' / ')
		if (!result.has(title)) result.set(title, [])
		result.get(title)!.push(p)
	}
	return result
})
</script>
<style scoped>
section {
	padding: 12px 0;
	border-bottom: 1px solid var(--el-border-color-lighter);
}
h4 {
	font-size: 14px;
	color: #15483e;
	margin: 0 0 4px;
}
:deep(.el-checkbox.is-disabled.is-checked .el-checkbox__label) {
	color: #236459;
}
</style>

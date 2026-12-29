<template>
	<el-tag :type="active ? 'success' : 'info'">
		<el-icon aria-hidden="true">
			<CircleCheck v-if="active" />
			<Remove v-else />
		</el-icon>
		{{ prefix }}{{ active ? '启用' : '停用' }}
	</el-tag>
</template>
<script setup lang="ts">
import { CircleCheck, Remove } from '@element-plus/icons-vue'
defineProps<{ active: boolean; prefix?: string }>()
</script>

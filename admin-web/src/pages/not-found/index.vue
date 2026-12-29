<template>
	<div class="page">
		<LayoutHeader v-if="user.tenantId" />
		<div class="content qc-panel">
			<el-icon aria-hidden="true"><Warning /></el-icon>
			<h1>{{ message }}</h1>
			<template v-if="user.profile">
				<el-button type="primary" @click="router.push('/')">返回首页</el-button>
			</template>
		</div>
	</div>
</template>

<script setup lang="ts">
import { Warning } from '@element-plus/icons-vue'
import LayoutHeader from '@/layout/LayoutHeader.vue'
import userModule from '@/store/user.module'
import { useRouter } from 'vue-router'

const user = userModule()

withDefaults(defineProps<{ message?: string }>(), { message: '页面不存在' })
const router = useRouter()
</script>

<style scoped>
.page {
	height: 100%;
	display: flex;
	flex-direction: column;
	overflow: auto;
}
.content {
	text-align: center;
	margin: auto;
	width: min(420px, 92vw);
	padding: 40px 16px;
}
.el-icon {
	color: var(--qc-warning);
	font-size: 40px;
}
h1 {
	font: var(--qc-type-title);
	margin: 16px 0 24px;
}
</style>

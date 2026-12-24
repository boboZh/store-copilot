<template>
	<div class="layout-header">
		<div class="left">
			<button class="icon-box" type="button" aria-label="切换菜单折叠" @click="user.changeCollapse">
				<el-icon v-if="!user.isCollapse"><Fold /></el-icon>
				<el-icon v-else><Expand /></el-icon>
			</button>
			<div class="header-title">{{ appTitle }}</div>
		</div>
		<div class="right">
			<span class="username" :title="user.tenantId">租户 {{ user.tenantId }}</span>
			<el-button size="small" :disabled="busy" @click="switchTenant">切换租户</el-button>
			<el-button size="small" :disabled="busy" @click="logout">退出登录</el-button>
		</div>
	</div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Fold, Expand } from '@element-plus/icons-vue'
import { IdentityBusyError } from '@/utils/session-sync'
import userModule from '@/store/user.module'
const user = userModule()
const appTitle = import.meta.env.VITE_APP_TITLE || 'Store Copilot'
const busy = ref(false)
async function switchTenant() {
	const result = await ElMessageBox.prompt('请输入目标租户 ID', '切换租户', {
		inputPattern: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i,
		inputErrorMessage: '请输入有效的租户 UUID',
		confirmButtonText: '切换',
		cancelButtonText: '取消',
	}).catch(() => null)
	if (!result) return
	busy.value = true
	try {
		await user.switchTenant(result.value.toLowerCase())
	} catch (error) {
		if (error instanceof IdentityBusyError) ElMessage.warning(error.message)
	} finally {
		busy.value = false
	}
}
async function logout() {
	busy.value = true
	try {
		await user.logout()
	} catch (error) {
		if (error instanceof IdentityBusyError) return ElMessage.warning(error.message)
		ElMessage.error('未确认退出，请检查网络后再次点击退出登录，或刷新页面确认登录状态。')
	} finally {
		busy.value = false
	}
}
</script>

<style lang="scss" scoped>
.layout-header {
	position: fixed;
	z-index: 2;
	left: 0;
	top: 0;
	width: 100%;
	height: 42px;
	background: #567ced;
	box-shadow:
		0px 4px 6px -4px rgba(66, 105, 223, 0.2),
		0px 8px 8px -4px rgba(66, 105, 223, 0.2);
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding-right: 12px;
	.el-icon {
		color: #fff;
	}
	.left {
		display: flex;
		line-height: 42px;
		.icon-box {
			width: 42px;
			height: 42px;
			font-size: 20px;
			text-align: center;
			cursor: pointer;
			background: #81a2f8;
			border: 1px solid #81a2f8;
		}
		.header-title {
			flex-shrink: 0;
			width: 190px;
			color: #fff;
			font-size: 18px;
			font-weight: 600;
			margin: 0 16px;
			display: flex;
			align-items: center;
			img {
				width: 100%;
			}
		}
	}
	.avatar {
		width: 24px;
		height: 24px;
	}
	.right {
		@include flex-center;
		.username {
			max-width: 36vw;
			overflow: hidden;
			white-space: nowrap;
			text-overflow: ellipsis;
			color: #fff;
			margin-right: 16px;
		}
	}
}
</style>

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
			<el-select
				v-if="user.profile?.roles.length"
				aria-label="当前角色"
				placeholder="选择角色"
				size="small"
				style="width: 160px; margin-right: 16px"
				:model-value="user.profile.current_role_id ?? undefined"
				:disabled="busy || user.selecting"
				@change="user.selectRole"
			>
				<el-option v-for="role in user.profile.roles" :key="role.id" :label="role.name" :value="role.id" />
			</el-select>
			<span class="username" :title="user.tenantId">{{ currentName || user.tenantId }}</span>
			<el-button size="small" :disabled="busy || user.selecting" @click="openTenants()">查看企业</el-button>
			<el-dialog v-model="visible" title="可用企业" width="min(440px,92vw)" append-to-body>
				<p v-if="!tenants.length">暂无可用企业，请联系管理员。</p>
				<div v-for="tenant in tenants" :key="tenant.tenant_id" class="tenant">
					{{ tenant.tenant_name }}
					<span v-if="tenant.tenant_id === user.tenantId">当前企业</span>
					<el-button
						v-else-if="tenants.length > 1"
						:disabled="busy || user.selecting"
						@click="switchTenant(tenant)"
					>
						切换
					</el-button>
				</div>
			</el-dialog>
			<el-button size="small" :disabled="busy || user.selecting" @click="logout">退出登录</el-button>
		</div>
	</div>
</template>

<script setup lang="ts">
import { ref, onMounted, computed } from 'vue'
import request from '@/utils/request'
import { type Tenant, parseTenants } from '@/utils/iam'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Fold, Expand } from '@element-plus/icons-vue'
import { IdentityBusyError } from '@/utils/session-sync'
import userModule from '@/store/user.module'
const user = userModule()
const appTitle = import.meta.env.VITE_APP_TITLE || 'Store Copilot'
const busy = ref(false)
const visible = ref(false)
const tenants = ref<Tenant[]>([])
const currentName = computed(() => tenants.value.find(t => t.tenant_id === user.tenantId)?.tenant_name)
async function openTenants(open = true) {
	if (busy.value) return
	busy.value = true
	try {
		const response = await request.get('/v1/bff/tenants')
		tenants.value = parseTenants(response.data.data, user.userId, user.tenantId)
		visible.value = open
	} catch (error) {
		if (error instanceof Error && error.message.includes('账号或企业')) ElMessage.warning(error.message)
	} finally {
		busy.value = false
	}
}
onMounted(() => openTenants(false))
async function switchTenant(tenant: Tenant) {
	const confirmed = await ElMessageBox.confirm(
		'切换到「' + tenant.tenant_name + '」后未保存的内容会丢失，是否继续？',
		'切换企业',
	).then(
		() => true,
		() => false,
	)
	if (!confirmed) return
	busy.value = true
	try {
		await user.switchTenant(tenant.tenant_id)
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
.tenant {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	padding: 12px 0;
}
.layout-header {
	position: fixed;
	z-index: 2;
	left: 0;
	top: 0;
	width: 100%;
	height: 42px;
	background: #10493f;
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
			background: #126659;
			border: 1px solid #126659;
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
			max-width: 24vw;
			overflow: hidden;
			white-space: nowrap;
			text-overflow: ellipsis;
			color: #fff;
			margin-right: 16px;
		}
	}
}
</style>

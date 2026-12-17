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
			<img class="avatar" src="@/assets/images/avatar.png" alt="头像" />
		</div>
	</div>
</template>

<script setup lang="ts">
import { Fold, Expand } from '@element-plus/icons-vue'
import userModule from '@/store/user.module'
const user = userModule()
const appTitle = import.meta.env.VITE_APP_TITLE || 'Store Copilot'
</script>

<style lang="scss" scoped>
.layout-header {
	position: fixed;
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
			color: #fff;
			margin-right: 16px;
		}
	}
}
</style>

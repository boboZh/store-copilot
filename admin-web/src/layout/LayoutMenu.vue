<template>
	<div class="layout-menu">
		<div class="box-logo">
			<img class="logo" src="@/assets/images/logo.png" alt="Logo" />
			<div v-show="!user.isCollapse" class="title">管理后台</div>
		</div>
		<el-menu router active-text-color="#106659" :default-active="activeMenu" :collapse="user.isCollapse">
			<MenuItem v-for="item in menuList" :key="item.path" :item="item" />
		</el-menu>
	</div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { managementEntries, available } from '@/utils/entries'
import { routes } from '@/router'
import userModule from '@/store/user.module'
import { buildMenu } from '@/utils/route'
import MenuItem from './MenuItem.vue'

const user = userModule()
const route = useRoute()
const menuList = computed(() => [
	...buildMenu(routes, user.permissions),
	...managementEntries
		.filter(entry => available(entry, user.permissions, user.profile?.tenant_scope))
		.map(({ path, title }) => ({ path, title, children: [] })),
])
const activeMenu = computed(() => route.meta.activeMenu || route.path)
</script>

<style lang="scss" scoped>
.layout-menu {
	width: 200px;
	flex-shrink: 0;
	overflow: auto;
	background: #fff;
	box-shadow: 2px 0 4px -4px rgba(66, 105, 223, 8%);
	transition: width 0.55s;
	-ms-overflow-style: none;

	&::-webkit-scrollbar {
		display: none;
	}
}

.box-logo {
	padding: 16px 0;
	text-align: center;

	.logo {
		display: block;
		width: 40px;
		height: 40px;
		margin: 0 auto;
		object-fit: contain;
	}

	hr {
		display: block;
		width: 108px;
		height: 0;
		margin: 8px auto 0;
		border: none;
		border-bottom: 1px solid #e7f5ef;
	}

	.title {
		display: inline-block;
		padding-bottom: 12px;
		margin-top: 4px;
		font-family: 'PingFang SC';
		font-size: 18px;
		font-weight: 400;
		line-height: 25.2px;
		color: rgba(40, 44, 66, 100%);
		text-align: center;

		//text-shadow: 0px 2px 4px rgba(24, 39, 75, 0.06), 0px 4px 4px rgba(24, 39, 75, 0.04);
		white-space: nowrap;
		border-bottom: 1px solid rgba(232, 239, 255, 100%);
	}
}
</style>

<style lang="scss">
// 展开菜单样式
.layout-menu {
	.el-menu {
		background-color: #fff;
		border-right: none;
		box-shadow: 2px 0 4px -4px rgba(66, 105, 223, 8%);

		.row,
		&.el-menu--inline {
			margin-top: 12px;
		}
	}

	.el-menu .el-menu-item,
	.el-sub-menu .el-sub-menu__title {
		height: 40px;
		color: #7b7e97;
		user-select: none;
	}

	.el-menu--inline .el-menu-item {
		position: relative;
		padding-left: 60px !important;

		&::before {
			position: absolute;
			top: 0;
			left: 30px;
			width: 2px;
			height: 100%;
			content: '';
			background: #e7f5ef;
		}

		&.is-active::after {
			position: absolute;
			top: 50%;
			left: 30px;
			width: 2px;
			height: 12px;
			content: '';
			background: #106659;
			border-radius: 2px;
			transform: translateY(-50%);
		}
	}

	.el-sub-menu.is-active .el-sub-menu__title {
		color: #4269df;
		background-color: #e7f5ef;
	}

	.el-menu-item.is-active {
		color: #106659;

		&.row {
			color: #4269df;
			background-color: #e7f5ef;
		}
	}

	.el-sub-menu.is-active .el-sub-menu__title,
	.el-menu-item.row.is-active {
		position: relative;

		&::before {
			position: absolute;
			top: 0;
			left: 0;
			width: 4px;
			height: 100%;
			content: '';
			background: #4269df;
		}
	}

	.el-sub-menu .el-sub-menu__title:hover,
	.el-menu-item:hover {
		background-color: #e7f5ef;
	}
}

// 悬浮菜单样式
.popper-menu .el-menu.el-menu--popup {
	padding: 0;

	.el-menu-item {
		height: 40px;

		&:hover {
			background-color: #e7f5ef;
		}

		&.is-active,
		&.is-active:hover {
			color: #106659;
		}
	}
}
</style>

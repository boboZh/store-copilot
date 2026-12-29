<template>
	<div class="layout-menu">
		<div class="box-logo">
			<img v-if="user.isCollapse" src="/inspection.png" alt="青楚巡店" width="36" height="36" />
			<img v-else src="@/assets/images/qingchu-inspection.svg" alt="青楚巡店" width="126" height="34" />
		</div>
		<el-menu
			router
			:collapse-transition="false"
			aria-label="管理后台"
			@select="closeMobileMenu"
			:default-active="activeMenu"
			:collapse="user.isCollapse"
		>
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
function closeMobileMenu() {
	if (window.matchMedia('(max-width: 700px)').matches) user.isCollapse = true
}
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
	width: 208px;
	flex-shrink: 0;
	overflow: auto;
	background: var(--qc-surface);
	border-right: 1px solid var(--qc-line);
	&.collapse {
		width: 72px;
	}
}
.box-logo {
	height: 88px;
	display: flex;
	align-items: center;
	padding-left: 28px;
	img {
		object-fit: contain;
	}
}
.collapse .box-logo {
	padding: 0;
	justify-content: center;
}
.el-menu {
	--el-menu-text-color: var(--qc-muted);
	--el-menu-active-color: var(--qc-on-action);
	--el-menu-hover-bg-color: var(--qc-subtle);
	--el-menu-item-height: 48px;
	--el-menu-base-level-padding: 14px;
	--el-menu-icon-width: 20px;
	border: none;
	margin: 0 14px;
	&.el-menu--collapse {
		margin: 0 auto;
	}
}
:deep(.el-menu-item) {
	border-radius: var(--qc-radius-control);
	margin-bottom: 6px;
	font-size: 15px;
	font-weight: 500;
	&.is-active {
		font-weight: 600;
		background: var(--qc-action);
	}
	.el-icon {
		font-size: 20px;
		margin-right: 10px;
	}
	&:focus-visible {
		outline: 3px solid var(--qc-focus);
		outline-offset: 2px;
	}
}
</style>

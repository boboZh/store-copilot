<template>
	<LayoutHeader />
	<div class="layout-main">
		<LayoutMenu :class="{ collapse: user.isCollapse }" />
		<div class="layout-view" :style="`padding: ${route.meta.padding ?? padding}px`">
			<slot>
				<router-view v-slot="{ Component }">
					<keep-alive>
						<component :is="Component" v-if="route.meta?.keepAlive" :key="route.path" />
					</keep-alive>
					<component :is="Component" v-if="!route.meta?.keepAlive" :key="route.path" />
				</router-view>
			</slot>
		</div>
	</div>
</template>
<script setup lang="ts">
import { useRoute } from 'vue-router'
import userModule from '@/store/user.module'
import LayoutHeader from './LayoutHeader.vue'
import LayoutMenu from './LayoutMenu.vue'

defineProps({ padding: { type: Number, default: 12 } })
const user = userModule()
const route = useRoute()
</script>

<style lang="scss" scoped>
.layout-main {
	position: fixed;
	top: 42px;
	left: 0;
	right: 0;
	bottom: 0;
	display: flex;
}
.layout-view {
	flex: 1;
	min-width: 0;
	background: #f4f5fb;
	overflow: auto;
	position: relative;
}
.layout-menu.collapse {
	width: 64px;
}
.fill-wrap {
	width: 100%;
	height: 100%;
}
</style>

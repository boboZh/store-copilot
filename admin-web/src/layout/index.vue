<template>
	<div class="layout-main">
		<LayoutMenu :class="{ collapse: user.isCollapse }" />
		<button v-if="!user.isCollapse" class="backdrop" aria-label="收起菜单" @click="user.changeCollapse" />
		<div class="layout-view">
			<LayoutHeader show-menu />
			<div class="layout-content" :style="{ padding: contentPadding }">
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
	</div>
</template>
<script setup lang="ts">
import { computed, onUnmounted } from 'vue'
import { useRoute } from 'vue-router'
import userModule from '@/store/user.module'
import LayoutHeader from './LayoutHeader.vue'
import LayoutMenu from './LayoutMenu.vue'

const props = defineProps<{ padding?: number }>()
const user = userModule()
const route = useRoute()
const contentPadding = computed(() => {
	const value = route.meta.padding ?? props.padding
	return value == null ? undefined : value + 'px'
})
const compact = window.matchMedia('(max-width: 1023px)')
function adaptMenu() {
	user.isCollapse = compact.matches
}
if (compact.matches) adaptMenu()
compact.addEventListener('change', adaptMenu)
onUnmounted(() => compact.removeEventListener('change', adaptMenu))
</script>
<style scoped>
.layout-main {
	height: 100%;
	display: flex;
}
.layout-view {
	display: flex;
	flex-direction: column;
	flex: 1;
	min-width: 0;
	overflow: auto;
}
.layout-content {
	flex: 1;
	padding: 12px clamp(16px, 2.3vw, 32px) 24px;
}
.backdrop {
	display: none;
}
@media (max-width: 700px) {
	.layout-menu {
		position: fixed;
		inset: 0 auto 0 0;
		z-index: 4;
	}
	.layout-menu.collapse {
		display: none;
	}
	.backdrop {
		display: block;
		position: fixed;
		inset: 0;
		z-index: 3;
		background: #142e2b66;
		border: 0;
	}
}
</style>

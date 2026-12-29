<template>
	<el-sub-menu v-if="item.children.length" :index="item.path" class="row" popper-class="popper-menu">
		<template #title>
			<el-icon><component :is="entryIcon(item.path)" /></el-icon>
			<span>{{ item.title }}</span>
		</template>
		<MenuItem v-for="child in item.children" :key="child.path" :item="child" />
	</el-sub-menu>
	<el-menu-item v-else :index="item.path" class="row">
		<el-icon><component :is="entryIcon(item.path)" /></el-icon>
		<template #title>{{ item.title }}</template>
	</el-menu-item>
</template>

<script setup lang="ts">
import { entryIcon } from './entry-icon'
import type { MenuItem as MenuEntry } from '@/utils/route'

defineProps<{ item: MenuEntry }>()
</script>

<template>
	<div class="keywords" v-loading="loading">
		<el-table :data="rows" max-height="max(300px, calc(100vh - 450px))" empty-text="本类暂无待转正的自由词">
			<el-table-column label="自由词" prop="keyword" min-width="210" />
			<el-table-column label="出现频次" align="right" prop="hit_count" width="156" />
			<el-table-column v-if="!categoryId" label="类目编号" prop="category_id" min-width="250" />
			<el-table-column v-if="access.promote" label="操作" width="126">
				<template #default="{ row }">
					<el-button link type="primary" @click="$emit('promote', row as Keyword)">一键转正</el-button>
				</template>
			</el-table-column>
		</el-table>
		<footer>
			<span v-if="error" role="alert">{{ error }}</span>
			<span v-else>按频次从高到低排列 · 已显示 {{ rows.length }} 条</span>
			<el-button v-if="cursor || error" :disabled="loading" @click="load">
				{{ error ? '重新加载' : '加载更多' }}
			</el-button>
		</footer>
	</div>
</template>
<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { useDictionary, messageFor, type Keyword } from '@/api/tag-dict'
const { dictionary, access } = useDictionary()
const props = defineProps<{ categoryId?: string }>()
defineEmits<{ promote: [keyword: Keyword] }>()
const rows = ref<Keyword[]>([])
const cursor = ref<string>()
const loading = ref(false)
const error = ref('')
async function load() {
	if (loading.value) return
	loading.value = true
	error.value = ''
	try {
		const page = await dictionary.keywords(props.categoryId, cursor.value)
		rows.value.push(...page.items)
		cursor.value = page.next_cursor ?? undefined
	} catch (e) {
		error.value = messageFor(e)
	} finally {
		loading.value = false
	}
}
onMounted(load)
</script>
<style scoped>
.keywords {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	gap: 12px;
}
footer {
	display: flex;
	justify-content: space-between;
	align-items: center;
	color: var(--qc-muted);
}
[role='alert'] {
	color: var(--qc-danger);
}
</style>

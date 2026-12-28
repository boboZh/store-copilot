<template>
	<div class="records">
		<el-table :data="tableData" height="100%" empty-text="暂无匹配记录" stripe>
			<slot />
		</el-table>
		<el-pagination
			:current-page="pageNo"
			:page-size="pageSize"
			:total="total"
			layout="total, sizes, prev, pager, next"
			@current-change="handlePageChange"
			@size-change="handleSizeChange"
		/>
	</div>
</template>
<script setup lang="ts">
import { watch } from 'vue'
import useTable from '@/hooks/useTable'
const props = defineProps<{ rows: object[] }>()
const { tableData, total, pageNo, pageSize, handleQuery, handlePageChange, handleSizeChange } = useTable(
	async ({ pageNo, pageSize }) => ({
		list: props.rows.slice((pageNo - 1) * pageSize, pageNo * pageSize),
		total: props.rows.length,
	}),
)
watch(
	() => props.rows,
	() => handleQuery(),
	{ immediate: true },
)
</script>
<style scoped>
.records {
	display: grid;
	grid-template-rows: minmax(0, 1fr) auto;
	gap: 16px;
	height: 100%;
	min-width: 0;
}
.el-pagination {
	justify-content: flex-end;
}
</style>

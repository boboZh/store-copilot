import { ref, shallowRef } from 'vue'

export interface PageResult<T> {
	list: T[]
	total: number
}
export type SearchParams = Record<string, unknown>
export type PageQuery = SearchParams & { pageNo: number; pageSize: number }

// fetchPage 由具体 API 模块提供，负责把后端字段转换成 list、total。
export default function useTable<T>(fetchPage: (params: PageQuery) => Promise<PageResult<T>>, initialPageSize = 20) {
	const tableData = shallowRef<T[]>([])
	const total = ref(0)
	const pageNo = ref(1)
	const pageSize = ref(initialPageSize)
	const loading = ref(false)
	const error = shallowRef<unknown>(null)
	let searchParams: SearchParams = {}
	let latestRequest = 0

	async function load() {
		const requestId = ++latestRequest
		loading.value = true
		error.value = null
		try {
			const result = await fetchPage({ ...searchParams, pageNo: pageNo.value, pageSize: pageSize.value })
			// 快速连续查询时，只接收最后发出的请求。
			if (requestId !== latestRequest) return
			tableData.value = result.list
			total.value = result.total
		} catch (cause) {
			if (requestId !== latestRequest) return
			tableData.value = []
			total.value = 0
			error.value = cause
		} finally {
			if (requestId === latestRequest) loading.value = false
		}
	}

	function handleQuery(params: SearchParams = {}) {
		searchParams = { ...params }
		pageNo.value = 1
		return load()
	}
	function handlePageChange(page: number) {
		pageNo.value = page
		return load()
	}
	function handleSizeChange(size: number) {
		pageSize.value = size
		pageNo.value = 1
		return load()
	}

	return {
		tableData,
		total,
		pageNo,
		pageSize,
		loading,
		error,
		handleQuery,
		handleRefresh: load,
		handlePageChange,
		handleSizeChange,
	}
}

export function downloadBlob(blob: Blob, filename: string): void {
	const url = URL.createObjectURL(blob)
	const link = document.createElement('a')
	link.href = url
	link.download = filename
	document.body.appendChild(link)
	link.click()
	link.remove()
	// 浏览器开始读取后再释放，避免下载尚未开始就撤销地址。
	setTimeout(() => URL.revokeObjectURL(url), 1000)
}

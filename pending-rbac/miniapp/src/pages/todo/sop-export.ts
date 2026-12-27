import { exportSuggestions, type ExportFormat } from '@/api/sop';

// Never attach a business token to a signed OSS URL. Check the identity again
// after the download, before handing the local file to the system viewer.
export async function shareSuggestions(
  format: ExportFormat,
  ids: string[],
  current: () => boolean,
) {
  const result = await exportSuggestions(format, ids);
  if (!current()) return;
  if (format === 'TEXT') {
    if (!('text' in result) || !result.text) throw new Error('摘要不可用，请重新生成');
    await uni.setClipboardData({ data: result.text });
    return;
  }
  if (
    !('download_url' in result) ||
    !/^https:\/\//i.test(result.download_url) ||
    !(Date.parse(result.expires_at) > Date.now())
  )
    throw new Error('下载地址不可用，请重新导出');
  const file = await uni.downloadFile({ url: result.download_url });
  if (!current()) return;
  if (file.statusCode !== 200 || !file.tempFilePath) throw new Error('下载失败，请重新导出');
  await uni.openDocument({
    filePath: file.tempFilePath,
    fileType: format === 'PDF' ? 'pdf' : 'xlsx',
    showMenu: true,
  });
}

import { exportSuggestions, type ExportFormat } from '@/api/sop';

// The file proxy owns authenticated downloads and local file cleanup (M8-S03).
type Download = (url: string, current: () => boolean) => Promise<string>;
interface Documents {
  retain(path: string): void;
  release(path: string): void;
}
export async function shareSuggestions(
  format: ExportFormat,
  ids: string[],
  current: () => boolean,
  download?: Download,
  documents?: Documents,
) {
  const result = await exportSuggestions(format, ids);
  if (!current()) return;
  if (format === 'TEXT') {
    if (!('text' in result) || !result.text) throw new Error('摘要不可用，请重新生成');
    await uni.setClipboardData({ data: result.text });
    return;
  }
  if (!('download_url' in result) || !download || !(Date.parse(result.expires_at) > Date.now()))
    throw new Error('下载地址不可用，请重新导出');
  const path = await download(result.download_url, current);
  if (!path) throw new Error('下载失败，请重新导出');
  if (!current()) return documents?.release(path);
  // 打开文档可能在成功回调之前隐藏页面，先把路径交给页面管理。
  documents?.retain(path);
  try {
    await uni.openDocument({
      filePath: path,
      fileType: format === 'PDF' ? 'pdf' : 'xlsx',
      showMenu: true,
    });
  } catch (error) {
    documents?.release(path);
    throw error;
  }
}

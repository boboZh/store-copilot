import { appConfig } from '@/config';
import { contextHeaders } from '@/api/profile';
import { watch } from 'vue';
import { RequestError } from '@/types/api';
import { handleBusinessFailure, http } from '@/utils/request';
import { pinia, useUserStore } from '@/stores';

type ImageBusiness = 'MEMO' | 'INSPECTION' | 'ACTION';
interface UploadTicket {
  object_key: string;
  upload_url: string;
  expires_at: string;
}

// Only the presign request carries the business session. OSS receives raw bytes.
export async function uploadPrivateImage(
  business: ImageBusiness,
  contentType: string,
  bytes: ArrayBuffer,
  target: { store_id: string; operation: string; resource_id: string | null },
): Promise<string> {
  if (
    !/^image\/[a-z0-9][a-z0-9.+-]*$/.test(contentType) ||
    !bytes.byteLength ||
    bytes.byteLength > 5 * 1024 * 1024
  ) {
    throw new Error('请选择不超过 5 MiB 的图片');
  }
  const user = useUserStore(pinia);
  const session = user.draftScope;
  const generation = user.credentialGeneration;
  const tenant = user.tenantId;
  const epoch = user.viewEpoch;
  const checkSession = () => {
    user.checkScope(session);
    if (generation !== user.credentialGeneration) throw new Error('登录凭证已变更');
    user.checkView(epoch);
  };
  checkSession();
  const ticket = await http.post<UploadTicket>('/files/presign', {
    ...target,
    biz_type: business,
    content_type: contentType,
    size_bytes: bytes.byteLength,
  });
  checkSession();
  const [owner, type] = ticket.object_key.split('/');
  if (
    tenant !== owner ||
    type !== business ||
    !/^https:\/\/[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com\//.test(ticket.upload_url) ||
    !ticket.upload_url.includes('/' + ticket.object_key + '?') ||
    !(Date.parse(ticket.expires_at) > Date.now())
  )
    throw new Error('图片上传凭证无效或已过期');

  await new Promise<void>((resolve, reject) => {
    wx.request({
      url: ticket.upload_url,
      method: 'PUT',
      data: bytes,
      header: { 'Content-Type': contentType, 'x-oss-forbid-overwrite': 'true' },
      success: ({ statusCode }) => {
        if (statusCode === 200) resolve();
        else reject(new Error('图片上传失败，请重新上传'));
      },
      fail: () => reject(new Error('图片上传失败，请检查网络')),
    });
  });
  checkSession();
  return ticket.object_key;
}

// Keep only local temporary paths in views. Never forward credentials to a URL supplied by OSS.
const local = new Map<string, () => void>();
export function releasePrivate(path: string) {
  const stop = local.get(path);
  if (!stop) return;
  stop();
  local.delete(path);
  wx.getFileSystemManager().unlink({ filePath: path, fail: () => {} });
}

// downloadFile 把非 200 的 JSON 也写入临时文件。只读取小型错误体，不显示原文。
function downloadError(statusCode: number, path: string) {
  let reason: string | undefined;
  if (path && [401, 403, 409].includes(statusCode)) {
    try {
      const fs = wx.getFileSystemManager();
      const stat = fs.statSync(path);
      if (!Array.isArray(stat) && stat.size <= 16384) {
        const text = fs.readFileSync(path, 'utf8');
        const value = typeof text === 'string' && JSON.parse(text)?.details?.reason;
        if (typeof value === 'string') reason = value;
      }
    } catch {
      // 即使响应体不可读，401 仍按身份失效处理。
    }
  }
  return new RequestError({
    statusCode,
    code: statusCode,
    details: { reason },
    message: '文件已失效或无权访问，请刷新后重试',
  });
}

export async function downloadPrivate(url: string, current: () => boolean): Promise<string> {
  const prefix = appConfig.apiBaseUrl + '/files/';
  if (
    !url.startsWith(prefix) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(url.slice(prefix.length))
  )
    throw new Error('文件地址无效，请刷新');
  const user = useUserStore(pinia);
  const profile = user.profile;
  const scope = user.draftScope;
  const epoch = user.viewEpoch;
  if (!profile || !current()) throw new Error('访问身份已变更');
  user.checkView(epoch);
  let token = await user.accessToken();
  for (let attempt = 0; ; attempt++) {
    user.checkView(epoch);
    if (!current() || scope !== user.draftScope || token !== user.token)
      throw new Error('文件已失效，请刷新');
    const generation = user.credentialGeneration;
    const result = await new Promise<WechatMiniprogram.DownloadFileSuccessCallbackResult>(
      (resolve, reject) => {
        wx.downloadFile({
          url,
          header: { ...contextHeaders(profile), Authorization: 'Bearer ' + token },
          success: resolve,
          fail: () => reject(new Error('下载失败，请检查网络')),
        });
      },
    );
    const { statusCode, tempFilePath: path } = result;
    if (statusCode !== 200) {
      const error = downloadError(statusCode, path);
      if (path) wx.getFileSystemManager().unlink({ filePath: path, fail: () => {} });
      handleBusinessFailure(error, { scope, token, generation, epoch });
      if (!attempt && statusCode === 401 && user.isExpired(error) && current()) {
        token = await user.accessToken(token);
        continue;
      }
      throw error;
    }
    if (
      !path ||
      !current() ||
      scope !== user.draftScope ||
      user.viewEpoch !== epoch ||
      user.credentialGeneration !== generation ||
      user.token !== token
    ) {
      if (path) wx.getFileSystemManager().unlink({ filePath: path, fail: () => {} });
      throw new Error('文件已失效，请刷新');
    }
    local.set(
      path,
      watch(
        () => user.viewEpoch,
        () => releasePrivate(path),
        { flush: 'sync' },
      ),
    );
    return path;
  }
}

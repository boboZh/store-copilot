import { http } from '@/utils/request';
import { STORAGE_KEYS, storage } from '@/utils/storage';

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
): Promise<string> {
  if (
    !/^image\/[a-z0-9][a-z0-9.+-]*$/.test(contentType) ||
    !bytes.byteLength ||
    bytes.byteLength > 5 * 1024 * 1024
  ) {
    throw new Error('请选择不超过 5 MiB 的图片');
  }
  const session = storage.get<string>(STORAGE_KEYS.DRAFT_SCOPE);
  const tenant = storage.get<string>(STORAGE_KEYS.TENANT_ID);
  function checkSession() {
    if (
      !session ||
      session !== storage.get(STORAGE_KEYS.DRAFT_SCOPE) ||
      tenant !== storage.get(STORAGE_KEYS.TENANT_ID)
    )
      throw new Error('当前登录或企业已变更');
  }
  checkSession();
  const ticket = await http.post<UploadTicket>('/files/presign', {
    biz_type: business,
    content_type: contentType,
    size_bytes: bytes.byteLength,
  });
  checkSession();
  const [owner, type] = ticket.object_key.split('/');
  if (
    (tenant && tenant !== owner) ||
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

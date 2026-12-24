import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OSS from 'ali-oss';
import { z } from 'zod';
import { Business, bytes, imageId, Upload } from './image';

const dimension = z.object({ value: z.coerce.number().int().positive() });
const info = z.object({
  Format: z.object({ value: z.string().min(1) }),
  ImageWidth: dimension,
  ImageHeight: dimension,
  FileSize: z.object({ value: z.coerce.number().pipe(bytes) }),
});

@Injectable()
export class OssService {
  private client?: OSS;
  constructor(private readonly config: ConfigService) {}

  private storage() {
    if (this.client) return this.client;
    const bucket = this.config.get<string>('OSS_BUCKET');
    const region = this.config.get<string>('OSS_REGION');
    const accessKeyId = this.config.get<string>('OSS_ACCESS_KEY_ID');
    const accessKeySecret = this.config.get<string>('OSS_ACCESS_KEY_SECRET');
    if (!bucket || !region || !accessKeyId || !accessKeySecret)
      throw new ServiceUnavailableException('阿里云 OSS 私有桶未配置');
    this.client = new OSS({
      bucket,
      region,
      accessKeyId,
      accessKeySecret,
      secure: true,
      authorizationV4: true,
    });
    return this.client;
  }

  private expiry(ttl: number) {
    return new Date((Math.floor(Date.now() / 1000) + ttl) * 1000).toISOString();
  }

  async upload(key: string, input: Upload) {
    imageId(input.biz_type, key);
    const headers = {
      'content-type': input.content_type,
      'content-length': String(input.size_bytes),
      'x-oss-forbid-overwrite': 'true',
    };
    // OSS V4 includes Content-Type and x-oss-* by default. Bind the length explicitly.
    const expires_at = this.expiry(300);
    const upload_url = await this.storage().signatureUrlV4('PUT', 300, { headers }, key, [
      'content-length',
    ]);
    return { object_key: key, upload_url, expires_at };
  }

  async read(type: Business, key: string, thumbnail: boolean) {
    imageId(type, key);
    const ttl = this.config.get<number>('OSS_READ_TTL_SECONDS', 1200);
    const queries = thumbnail ? { 'x-oss-process': 'image/resize,w_480' } : {};
    const expires_at = this.expiry(ttl);
    const signed_url = await this.storage().signatureUrlV4('GET', ttl, { queries }, key);
    return { object_key: key, signed_url, expires_at };
  }

  async inspect(key: string, input: Upload) {
    imageId(input.biz_type, key);
    const url = await this.storage().signatureUrlV4(
      'GET',
      60,
      { queries: { 'x-oss-process': 'image/info' } },
      key,
    );
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    }).catch(() => {
      throw new ServiceUnavailableException('图片核验服务不可用');
    });
    if (response.status === 400 || response.status === 404)
      throw new BadRequestException('图片不存在或格式无效');
    if (!response.ok) throw new ServiceUnavailableException('图片核验失败');
    // Discard EXIF data and never persist the signed URL.
    const parsed = info.safeParse(await response.json().catch(() => null));
    const expected = input.content_type.slice(6).replace(/^jpg$/, 'jpeg');
    if (
      !parsed.success ||
      parsed.data.FileSize.value !== input.size_bytes ||
      parsed.data.Format.value.toLowerCase().replace(/^jpg$/, 'jpeg') !== expected
    )
      throw new BadRequestException('图片内容与上传声明不符');
  }
}

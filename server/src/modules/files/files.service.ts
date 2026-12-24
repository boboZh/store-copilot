import { ForbiddenException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StoreAccessService } from '../permissions/store-access.service';
import { Business, createKey, imageId, upload, Upload } from './image';
import { OssService } from './oss.service';

const issued = upload.extend({ object_key: z.string() });
const keyList = z.array(z.string());

@Injectable()
export class FilesService {
  constructor(
    private readonly db: PrismaService,
    private readonly oss: OssService,
    private readonly access: StoreAccessService,
  ) {}

  async presign(input: Upload) {
    const operatorId = requestContext.requireUser();
    await this.access.current();
    const key = createKey(input.biz_type);
    const signed = await this.oss.upload(key, input);
    await this.db.systemAuditLog.create({
      data: {
        tenantId: requestContext.requireTenant(),
        operatorId,
        action: 'IMAGE_UPLOAD_ISSUED',
        resourceType: 'IMAGE',
        resourceId: imageId(input.biz_type, key),
        metadata: { ...input, object_key: key },
      },
    });
    return signed;
  }

  // Called by the business write before persisting object keys. No moderation or openid.
  async verifyUploads(type: Business, keys: string[]) {
    const operatorId = requestContext.requireUser();
    if (!keys.length) return [];
    await this.access.current();
    const unique = [...new Set(keys)];
    const ids = unique.map((key) => imageId(type, key));
    const rows = await this.db.systemAuditLog.findMany({
      where: {
        resourceType: 'IMAGE',
        action: 'IMAGE_UPLOAD_ISSUED',
        operatorId,
        resourceId: { in: ids },
      },
      select: { metadata: true, resourceId: true },
    });
    const byId = new Map(rows.map((row) => [row.resourceId, issued.parse(row.metadata)]));
    const inputs = unique.map((key, index) => {
      const data = byId.get(ids[index]);
      if (!data || data.object_key !== key || data.biz_type !== type)
        throw new ForbiddenException('图片上传凭证不匹配');
      return data;
    });
    await Promise.all(inputs.map((input) => this.oss.inspect(input.object_key, input)));
    return [...keys];
  }

  // Load the keys from the authorized record, never from a client-provided list.
  async images(type: Business, id: string, thumbnail = true) {
    const userId = requestContext.requireUser();
    const { stores, supervised, bindings } = await this.access.current();
    const storeId = { in: [...stores.keys()] };
    if (type === 'MEMO') {
      const memo = await this.db.voiceMemo.findFirstOrThrow({
        where: { id, storeId, creatorUserId: userId },
        select: { imageUrls: true },
      });
      return this.sign(type, keyList.parse(memo.imageUrls), thumbnail);
    }
    if (type === 'INSPECTION') {
      const allowed = new Set(supervised);
      for (const role of bindings) if (role.roleCode === 'DIRECTOR') allowed.add(role.storeId);
      const session = await this.db.inspectionSession.findFirstOrThrow({
        where: { id, supervisorUserId: userId, storeId: { in: [...allowed] } },
        select: { imageUrls: true },
      });
      return this.sign(type, keyList.parse(session.imageUrls), thumbnail);
    }
    const action = await this.db.actionItem.findFirstOrThrow({
      where: {
        id,
        storeId,
        OR: [{ creatorUserId: userId }, { assigneeUserId: userId }, { reviewerUserId: userId }],
      },
      select: { evidenceImageUrls: true, sourceType: true },
    });
    // Inspection evidence copied onto a task keeps its original key prefix.
    const keys = keyList.parse(action.evidenceImageUrls);
    return Promise.all(
      keys.map((key) => {
        const source =
          (action.sourceType === 'INSPECTION' || action.sourceType === 'MEMO') &&
          key.split('/')[1] === action.sourceType
            ? action.sourceType
            : 'ACTION';
        return this.oss.read(source, key, thumbnail);
      }),
    );
  }

  private sign(type: Business, keys: string[], thumbnail: boolean) {
    return Promise.all(keys.map((key) => this.oss.read(type, key, thumbnail)));
  }
}

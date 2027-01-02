import { randomUUID } from 'node:crypto';
import {
  Injectable,
  NotFoundException,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { RedisService } from '../../infra/redis/redis.service';
import { denied, changed } from '../permissions/authorization-errors';
import { Operation } from '../permissions/catalog';
import { Evidence, ReportWork, ReportImages } from '../memos/report-work';
import { MemoActions } from '../memos/memo-actions';
import { InspectionAccess } from '../inspections/inspection-access';
import { ActionPlan } from '../actions/action-plan';
import { ActionReader } from '../actions/action-reader';
import { verificationOperation } from '../actions/verification';
import { ExportResource, SopExports } from '../sop/export';
import { Business, createKey, imageId, ticket, Ticket } from './image';
import { OssService } from './oss.service';

type Resource =
  | { kind: Business | 'LOG'; id: string; thumbnail: boolean }
  | { kind: 'SOP'; resource: ExportResource };
type Reference = { owner: string; key: string; resource: Resource; expires: number };
const issued = z.object({ ticket, object_key: z.string(), grant: z.string() }).strict();
function owner() {
  const a = requestContext.requireSubject();
  return JSON.stringify([
    a.tenantId,
    a.membershipId,
    a.accountId,
    a.clientId,
    a.sessionRef,
    a.contextVersion.toString(),
    a.roleId,
    a.grantId,
  ]);
}

@Injectable()
export class FilesService implements OnModuleInit, ReportImages {
  constructor(
    private readonly db: PrismaService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
    private readonly oss: OssService,
    private readonly work: ReportWork,
    private readonly evidence: Evidence,
    private readonly memos: MemoActions,
    private readonly inspections: InspectionAccess,
    private readonly plans: ActionPlan,
    private readonly actions: ActionReader,
    private readonly exports: SopExports,
  ) {}
  onModuleInit() {
    this.evidence.register(this);
    this.exports.register(this);
  }

  private async target(tx: Models, input: Ticket) {
    const { store_id: store, operation: op, resource_id: id } = input;
    if (op === 'memo.create') return;
    if (op === 'inspection.create') {
      if (
        !(await tx.businessProfile.findFirst({
          where: {
            membershipId: requestContext.requireSubject().membershipId,
            accessStatus: 'ACTIVE',
            removedAt: null,
          },
        }))
      )
        denied();
      return;
    }
    if (op === 'action.plan.create') return this.plans.reviewer(tx, store);
    if (!id) denied();
    if (op === 'memo.convert') {
      const source = await this.memos.source(tx, id);
      if (source.store !== store || source.card.actionItemId) denied('BUSINESS_CONDITION_DENIED');
      return;
    }
    const row = await tx.actionItem.findFirstOrThrow({ where: { id } });
    if (row.storeId !== store) denied();
    const type =
      op === 'action.rectify.execute'
        ? 'SUBMIT_VERIFY'
        : op === 'action.prep.execute'
          ? 'SUBMIT_PREP'
          : 'COMPLETE';
    const result = verificationOperation(row, { type, content_text: '', image_urls: [] });
    if (result.op !== op) denied();
  }

  async presign(input: Ticket) {
    const a = requestContext.requireSubject();
    if (!a.grantId) denied();
    const key = createKey(input.biz_type);
    await this.work.write(input.operation, input.store_id, [], async (tx, _, name) => {
      await this.target(tx, input);
      await tx.systemAuditLog.create({
        data: {
          tenantId: a.tenantId,
          operatorMembershipId: a.membershipId,
          operatorAccountId: a.accountId,
          operatorNameSnapshot: name,
          roleId: a.roleId,
          contextVersion: a.contextVersion,
          requestId: requestContext.getRequestId(),
          action: 'IMAGE_UPLOAD_ISSUED',
          resourceType: 'IMAGE',
          resourceId: imageId(input.biz_type, key),
          metadata: { ticket: input, object_key: key, grant: a.grantId },
        },
      });
    });
    return this.oss.upload(key, input);
  }

  async verify(
    type: Business,
    keys: string[],
    store: string,
    op: Operation,
    resource: string | null,
  ) {
    const a = requestContext.requireSubject();
    const ids = keys.map((key) => imageId(type, key));
    const receipts = await this.db.$transaction(
      async (tx) => {
        await this.work.store(tx, op, store);
        const rows = await tx.systemAuditLog.findMany({
          where: {
            operatorMembershipId: a.membershipId,
            operatorAccountId: a.accountId,
            roleId: a.roleId,
            action: 'IMAGE_UPLOAD_ISSUED',
            resourceType: 'IMAGE',
            resourceId: { in: ids },
          },
        });
        const byId = new Map(rows.map((r) => [r.resourceId, issued.parse(r.metadata)]));
        const result = keys.map((key, i) => {
          const entry = byId.get(ids[i]);
          if (
            !entry ||
            entry.grant !== a.grantId ||
            entry.object_key !== key ||
            entry.ticket.biz_type !== type ||
            entry.ticket.store_id !== store ||
            entry.ticket.operation !== op ||
            entry.ticket.resource_id !== resource
          )
            denied();
          return entry;
        });
        if (result.length) await this.target(tx, result[0].ticket);
        return result;
      },
      { isolationLevel: 'RepeatableRead' },
    );
    await Promise.all(receipts.map((r) => this.oss.inspect(r.object_key, r.ticket)));
  }

  private async issue(key: string, resource: Resource) {
    const ref = randomUUID();
    const ttl = Number(this.config.get('OSS_READ_TTL_SECONDS', 1200));
    const expires = Date.now() + ttl * 1000;
    const configured = this.config.get<string>('PUBLIC_API_BASE_URL');
    if (!configured && this.config.get('NODE_ENV') === 'production')
      throw new ServiceUnavailableException('未配置文件代理根地址');
    const base =
      configured?.replace(/\/+$/, '') ??
      'http://127.0.0.1:' +
        this.config.get('APP_PORT', 3000) +
        '/' +
        (requestContext.requireSubject().platform
          ? 'api/v1'
          : this.config.get('API_PREFIX', 'api/v1'));
    await this.redis.setJson(
      'file:' + ref,
      { owner: owner(), key, resource, expires } satisfies Reference,
      ttl,
    );
    return { url: base + '/files/' + ref, expires_at: new Date(expires).toISOString() };
  }
  async reference(type: Business, key: string, id: string, thumbnail: boolean, log = false) {
    const { url, expires_at } = await this.issue(key, { kind: log ? 'LOG' : type, id, thumbnail });
    return { object_key: key, signed_url: url, expires_at };
  }
  async publish(key: string, resource: ExportResource) {
    const { url, expires_at } = await this.issue(key, { kind: 'SOP', resource });
    return { download_url: url, expires_at };
  }

  private async image(tx: Models, r: Exclude<Resource, { kind: 'SOP' }>, key: string) {
    let type: Business = 'ACTION';
    let keys: unknown;
    if (r.kind === 'MEMO') {
      const row = await tx.voiceMemo.findFirstOrThrow({
        where: { id: r.id, creatorMembershipId: requestContext.requireSubject().membershipId },
      });
      await this.work.store(tx, 'memo.own.read', row.storeId);
      type = 'MEMO';
      keys = row.imageUrls;
    } else if (r.kind === 'INSPECTION') {
      type = 'INSPECTION';
      keys = (await this.inspections.owned(r.id)).imageUrls;
    } else if (r.kind === 'LOG') {
      const log = await tx.actionItemLog.findFirstOrThrow({ where: { id: r.id } });
      await this.actions.require(log.actionItemId);
      keys = log.imageUrls;
    } else {
      const { action } = await this.actions.require(r.id);
      if (
        (action.sourceType === 'MEMO' || action.sourceType === 'INSPECTION') &&
        key.split('/')[1] === action.sourceType
      )
        type = action.sourceType;
      keys = action.evidenceImageUrls;
    }
    if (!z.array(z.string()).parse(keys).includes(key)) denied();
    imageId(type, key);
  }

  async read(ref: string) {
    const entry = await this.redis.getJson<Reference>('file:' + ref);
    if (!entry || !(entry.expires > Date.now())) throw new NotFoundException();
    if (entry.owner !== owner()) changed();
    const { key, resource } = entry;
    let type = 'application/octet-stream';
    if (resource.kind === 'SOP') {
      await this.exports.authorize(resource.resource);
      if (
        !key.startsWith(requestContext.requireTenant() + '/sop-exports/') ||
        !/\.(pdf|xlsx)$/.test(key)
      )
        denied();
      type = key.endsWith('.pdf')
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    } else
      await this.db.$transaction((tx) => this.image(tx, resource, key), {
        isolationLevel: 'RepeatableRead',
      });
    if (entry.expires <= Date.now()) throw new NotFoundException();
    return {
      type,
      stream: await this.oss.stream(key, resource.kind !== 'SOP' && resource.thumbnail),
    };
  }
}

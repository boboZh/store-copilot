import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  NotFoundException,
  Post,
  Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth } from '@nestjs/swagger';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { digest, staleConfirmation } from '../actions/confirmations';
import { parse, uuid } from '../organization/inputs';
import { RequireMiniSubject } from '../permissions/operation.guard';
import { changed } from '../permissions/authorization-errors';
import { AuthorizationService, Subject } from '../permissions/store-access.service';
import { templates } from './scenes';

const empty = z.object({}).strict();
const result = z
  .object({
    request_id: uuid,
    items: z
      .array(
        z
          .object({
            template_id: z.string().regex(/\S/),
            result: z.enum(['accept', 'reject', 'ban', 'unknown']),
          })
          .strict(),
      )
      .min(1)
      .max(3),
  })
  .strict();
const states = { accept: 'PENDING', reject: 'DENIED', ban: 'DENIED', unknown: 'UNKNOWN' } as const;
const lifetimeMs = 5 * 60_000;

function subjectHash(actor: Subject) {
  const {
    tenantId,
    accountId,
    membershipId,
    clientId,
    sessionRef,
    contextVersion,
    roleId,
    grantId,
  } = actor;
  return digest({
    tenantId,
    accountId,
    membershipId,
    clientId,
    sessionRef,
    contextVersion,
    roleId,
    grantId,
  });
}

// UUIDv8 keeps 74 random bits and the RFC variant. The final 48 bits only
// distinguish stale from unknown requests after cleanup, never authorize a write.
function receiptRequestId(source: string, hash: string) {
  const prefix = source.slice(0, 14) + '8' + source.slice(15, 24);
  return prefix + digest({ prefix, subjectHash: hash }).slice(0, 12);
}

@ApiBearerAuth()
@Controller('me/wechat-subscriptions')
export class SubscriptionsController {
  constructor(
    private readonly db: PrismaService,
    private readonly access: AuthorizationService,
    private readonly config: ConfigService,
  ) {}

  private write<T>(work: (tx: Models, actor: Subject) => Promise<T>) {
    const actor = requestContext.requireSubject();
    return this.db.$transaction(async (tx) => {
      await this.db.lockTenantAuthz('share');
      if ((await this.db.lockRoleSession(actor.clientId, actor.sessionRef)) !== actor.membershipId)
        changed('SESSION_CHANGED');
      // Serialize all devices for this membership, including the first preference insert.
      await this.db.lockProfiles([actor.membershipId]);
      await this.access.miniSubject(tx, actor);
      return work(tx, actor);
    });
  }

  @RequireMiniSubject()
  @Post('prepare')
  @HttpCode(200)
  prepare(@Body() body: unknown, @Query() query: unknown) {
    parse(empty, query);
    parse(empty, body);
    return this.write(async (tx, actor) => {
      const { tenantId, membershipId, clientId, sessionRef, contextVersion } = actor;
      const items = templates(this.config, clientId);
      const hash = subjectHash(actor);
      const requestId = items.length ? receiptRequestId(randomUUID(), hash) : randomUUID();
      const expiresAt = new Date(Date.now() + lifetimeMs);
      if (items.length) {
        const sequence = await this.db.nextSubscriptionSequence();
        const snapshot = {
          tenantId,
          membershipId,
          clientId,
          sessionRef,
          contextVersion,
          requestId,
          expiresAt,
          sequence,
          subjectHash: hash,
        };
        await tx.wechatSubscriptionReceipt.createMany({
          data: items.map((item) => ({
            ...snapshot,
            appId: item.app_id,
            scene: item.scene,
            templateId: item.template_id,
          })),
        });
      }
      return {
        request_id: requestId,
        expires_at: expiresAt.toISOString(),
        items: items.map(({ scene, template_id }) => ({ scene, template_id })),
      };
    });
  }

  @RequireMiniSubject()
  @Post('result')
  @HttpCode(200)
  record(@Body() body: unknown, @Query() query: unknown) {
    parse(empty, query);
    const { request_id: requestId, items } = parse(result, body);
    const choices = new Map(items.map((item) => [item.template_id, item.result]));
    if (choices.size !== items.length) throw new BadRequestException('模板重复');
    const resultHash = digest(Object.fromEntries(choices));
    return this.write(async (tx, actor) => {
      const { tenantId, membershipId, clientId } = actor;
      const rows = await tx.wechatSubscriptionReceipt.findMany({
        where: { membershipId, requestId },
      });
      const hash = subjectHash(actor);
      if (!rows.length) {
        if (receiptRequestId(requestId, hash) === requestId) staleConfirmation();
        throw new NotFoundException('申请不存在或已清理');
      }
      const now = new Date();
      for (const row of rows) {
        if (row.contextVersion !== actor.contextVersion) changed();
        if (row.subjectHash !== hash || row.clientId !== clientId) changed('SESSION_CHANGED');
        if (row.expiresAt <= now || (row.resultHash !== null && row.resultHash !== resultHash))
          staleConfirmation();
      }
      if (rows.length !== choices.size || rows.some((row) => !choices.has(row.templateId)))
        throw new BadRequestException('模板与原申请不一致');
      if (rows.every((row) => row.resultHash === resultHash)) return { recorded: true };
      if (rows.some((row) => row.status !== 'PREPARED')) staleConfirmation();
      for (const row of rows) {
        const { appId, scene, templateId, sequence } = row;
        const key = { tenantId, membershipId, clientId, appId, scene, templateId };
        const status = states[choices.get(templateId)!];
        const current = await tx.wechatSubscriptionPreference.findFirst({ where: key });
        const newer = !current || current.sequence < sequence;
        const data = { sequence, status, bindingId: null };
        if (!current) await tx.wechatSubscriptionPreference.create({ data: { ...key, ...data } });
        else if (newer)
          await tx.wechatSubscriptionPreference.updateMany({
            where: { ...key, sequence: { lt: sequence } },
            data,
          });
        const pending = newer && status === 'PENDING';
        const recorded = await tx.wechatSubscriptionReceipt.updateMany({
          where: { id: row.id, status: 'PREPARED', sequence },
          data: {
            resultHash,
            status: newer ? status : 'SUPERSEDED',
            sessionRef: pending ? actor.sessionRef : null,
            nextCheckAt: pending ? now : null,
          },
        });
        if (recorded.count !== 1) staleConfirmation();
      }
      return { recorded: true };
    });
  }
}

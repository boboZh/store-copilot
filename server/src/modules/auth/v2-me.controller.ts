import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import {
  ArgumentsHost,
  CanActivate,
  Catch,
  Controller,
  ExceptionFilter,
  ExecutionContext,
  Get,
  HttpCode,
  HttpException,
  Injectable,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { iamId } from '../../infra/base-platform/wire';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { contextHeaders, switchHeaders, meV2 } from '../../infra/base-platform/platform-v2';
import { fail, RuntimeCode, RuntimeFailure, statuses } from '../../infra/base-platform/runtime-v2';
import { WebIdentity } from '../organization/organization-admin';
import { V2Identity } from './iam.service';
import { V2RoleSessions } from './v2-role-sessions';
import { sessionRef } from './role-session';

const reasons: Record<RuntimeCode, string> = {
  INVALID_REQUEST: '请核对请求字段和会话头',
  REAUTH_REQUIRED: '您的门店或角色权限已变更，请重新登录',
  SESSION_REVOKED: '会话已失效，请重新登录',
  ACCESS_DENIED: '没有该操作权限',
  PRODUCT_NOT_SUBSCRIBED: '当前企业订阅不可用',
  SCOPE_DENIED: '当前范围不允许此操作',
  NOT_FOUND: '未找到目标',
  VERSION_CONFLICT: '组织或授权版本已变化',
  ROLE_CONTEXT_CHANGED: '操作视角已变化，请刷新',
  CURSOR_STALE: '列表已变化，请重新查询',
  REQUEST_CONFLICT: '相同请求标识对应了不同内容',
  RATE_LIMITED: '请求过于频繁，请稍后重试',
  AUTH_STATE_UNAVAILABLE: '授权状态暂不可用',
  INTERNAL_ERROR: '服务异常，请稍后重试',
};
@Catch()
export class V2Errors implements ExceptionFilter {
  constructor(private readonly config: ConfigService) {}
  catch(error: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const reply = http.getResponse<FastifyReply>();
    const request = http.getRequest<FastifyRequest>();
    if (request.routeOptions.url?.startsWith('/api/v1/')) {
      return new AllExceptionsFilter(this.config, new Logger('Business')).catch(error, host);
    }
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const details =
      error instanceof HttpException
        ? (error.getResponse() as { details?: { reason?: string; retry_after?: number } }).details
        : undefined;
    const known = details?.reason;
    const byStatus: Record<number, RuntimeCode> = {
      400: 'INVALID_REQUEST',
      401: 'SESSION_REVOKED',
      403: 'ACCESS_DENIED',
      404: 'NOT_FOUND',
      409: 'ROLE_CONTEXT_CHANGED',
      429: 'RATE_LIMITED',
      503: 'AUTH_STATE_UNAVAILABLE',
    };
    const code =
      error instanceof RuntimeFailure
        ? error.reason
        : known && Object.hasOwn(statuses, known) && statuses[known as RuntimeCode] === status
          ? (known as RuntimeCode)
          : (byStatus[status] ?? 'INTERNAL_ERROR');
    const wait = details?.retry_after;
    if (wait !== undefined) reply.header('Retry-After', String(wait));
    void reply
      .status(statuses[code])
      .header('Cache-Control', 'no-store')
      .send({
        code,
        message: reasons[code],
        request_id: request.id,
        ...(wait !== undefined && { retry_after: wait }),
      });
  }
}
type Request = FastifyRequest & { identity: V2Identity };
function parse<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw);
  if (!result.success) fail('INVALID_REQUEST');
  return result.data;
}
function headers(req: Request) {
  return {
    'x-session-ref': req.headers['x-session-ref'],
    'x-context-version': req.headers['x-context-version'],
  };
}
function expected(req: Request) {
  const h = parse(contextHeaders, headers(req));
  return { ref: h['x-session-ref'], version: h['x-context-version'] };
}
function pagination(req: Request) {
  const query = { ...(req.query as Record<string, unknown>) };
  if (typeof query.limit === 'string' && /^[1-9][0-9]{0,2}$/.test(query.limit))
    query.limit = Number(query.limit);
  return query;
}
function send(reply: FastifyReply, ref: string, version: string) {
  reply.header('X-Session-Ref', ref).header('X-Context-Version', version);
}
@Injectable()
export class V2Guard implements CanActivate {
  constructor(private readonly identity: WebIdentity) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<Request>();
    const reply = ctx.switchToHttp().getResponse<FastifyReply>();
    reply.header('Cache-Control', 'no-store');
    const id = await this.identity.authenticate(ctx);
    if (!('org_authz_version' in id)) fail('AUTH_STATE_UNAVAILABLE');
    requestContext.setMember(id.tenant_id, { membershipId: id.membership_id, accountId: id.sub });
    req.identity = id;
    if (ctx.getHandler() !== V2MeController.prototype.profile) {
      const exp = expected(req);
      if (exp.ref !== sessionRef(id.sid)) fail('ROLE_CONTEXT_CHANGED');
      send(reply, exp.ref, exp.version);
    }
    if (req.method !== 'GET' && Object.keys(req.query ?? {}).length) fail('INVALID_REQUEST');
    return true;
  }
}
@Controller('me')
@UseGuards(V2Guard)
export class V2MeController {
  constructor(private readonly roles: V2RoleSessions) {}
  @Get()
  async profile(@Req() req: Request, @Res({ passthrough: true }) reply: FastifyReply) {
    const raw = { ...(req.query as Record<string, unknown>) };
    if (typeof raw.actions === 'string') raw.actions = [raw.actions];
    const query = parse(meV2.getProfile.request, raw);
    const profile = meV2.getProfile.response.parse(
      await this.roles.load(req.identity, query.actions),
    );
    send(reply, profile.session_ref, profile.context_version);
    return profile;
  }
  @Get('roles')
  rolesPage(@Req() req: Request) {
    return this.roles.page(
      req.identity,
      expected(req),
      parse(meV2.getChoices.request, pagination(req)),
    );
  }
  @Get('nodes')
  nodes(@Req() req: Request) {
    return this.roles.page(
      req.identity,
      expected(req),
      parse(meV2.getNodes.request, pagination(req)),
    );
  }
  @Post('actions')
  @HttpCode(200)
  actions(@Req() req: Request) {
    return this.roles.actions(
      req.identity,
      expected(req),
      parse(meV2.checkMyActions.request, req.body),
    );
  }
  @Put('context')
  async select(@Req() req: Request, @Res({ passthrough: true }) reply: FastifyReply) {
    const h = parse(switchHeaders, {
      ...headers(req),
      'idempotency-key': req.headers['idempotency-key'],
    });
    const input = parse(meV2.switchContext.request, req.body);
    const profile = meV2.switchContext.response.parse(
      await this.roles.switch(req.identity, expected(req), h['idempotency-key'], input),
    );
    send(reply, profile.session_ref, profile.context_version);
    return profile;
  }
}

const alertRequest = z
  .object({
    store_ids: z
      .array(iamId)
      .min(1)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length),
    purpose: z.enum(['NEW', 'OPEN', 'HISTORY']),
  })
  .strict();

@Controller('stores/loss-alerts')
@UseGuards(V2Guard)
export class LossAlertsController {
  constructor(private readonly roles: V2RoleSessions) {}
  @Post('batch')
  @HttpCode(200)
  alerts(@Req() req: Request) {
    const body = parse(alertRequest, req.body);
    return this.roles.alerts(req.identity, expected(req), body.store_ids, body.purpose);
  }
}

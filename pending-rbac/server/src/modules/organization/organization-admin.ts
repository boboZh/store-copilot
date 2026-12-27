import {
  CanActivate,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { requestContext } from '../../common/context/request-context';
import { BffSession } from '../auth/bff-session';
import { BrowserGuard, sessionId } from '../auth/bff.controller';
import { IamService } from '../auth/iam.service';

import { OrganizationPolicy } from './organization-policy';

@Injectable()
export class WebIdentity {
  constructor(
    private readonly iam: IamService,
    private readonly sessions: BffSession,
    private readonly browser: BrowserGuard,
    private readonly policy: OrganizationPolicy,
  ) {}

  async authenticate(context: ExecutionContext) {
    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    http.getResponse<FastifyReply>().header('Cache-Control', 'no-store');
    const authorization = request.headers.authorization;
    const clientId = this.policy.webClientId;
    if (!clientId) throw new ForbiddenException();
    if (authorization !== undefined) {
      const bearer = /^Bearer ([^\s]+)$/i.exec(authorization);
      if (!bearer) throw new UnauthorizedException();
      const identity = await this.iam.authenticate(bearer[1], clientId);
      requestContext.setUser(identity.sub, identity.tenant_id);
    } else {
      this.browser.canActivate(context);
      const identity = await this.sessions.profile(sessionId(request));
      // The cookie is shared across tabs. The header can only reject a stale page.
      const expected = request.headers['x-expected-tenant-id'];
      if (!expected || expected !== identity.tenant_id) {
        throw new ConflictException({
          message: '页面租户与当前会话不一致，请刷新页面后重新操作',
          details: { reason: 'TENANT_MISMATCH' },
        });
      }
      if (request.headers['x-expected-user-id'] !== identity.user_id) {
        throw new ConflictException({
          message: '页面账号与当前会话不一致，请刷新页面后重新操作',
          details: { reason: 'SESSION_CHANGED' },
        });
      }
      requestContext.setUser(identity.user_id, identity.tenant_id);
    }
  }
}

@Injectable()
export class OrganizationAdmin implements CanActivate {
  constructor(
    private readonly web: WebIdentity,
    private readonly policy: OrganizationPolicy,
  ) {}

  async canActivate(context: ExecutionContext) {
    await this.web.authenticate(context);
    if (!this.policy.allows(requestContext.requireTenant(), requestContext.requireUser())) {
      throw new ForbiddenException('需要企业组织管理权限');
    }
    return true;
  }
}

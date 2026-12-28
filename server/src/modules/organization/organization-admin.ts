import { ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { BffSession } from '../auth/bff-session';
import { BrowserGuard, sessionId } from '../auth/bff.controller';
import { IamService } from '../auth/iam.service';
import { changed } from '../permissions/authorization-errors';
import { RoleSessions, Expected } from '../auth/role-session';
import { requestContext } from '../../common/context/request-context';

export function expectedContext(req: FastifyRequest): Expected {
  const ref = req.headers['x-session-ref'],
    version = req.headers['x-context-version'];
  if (typeof ref !== 'string' || !/^[a-f0-9]{64}$/.test(ref)) changed('SESSION_CHANGED');
  if (typeof version !== 'string' || !/^[1-9]\d*$/.test(version)) changed();
  return { ref, version };
}

@Injectable()
export class WebIdentity {
  constructor(
    private readonly iam: IamService,
    private readonly sessions: BffSession,
    private readonly browser: BrowserGuard,
    private readonly roles: RoleSessions,
  ) {}

  async authenticate(context: ExecutionContext, allowCookie = true) {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    const authorization = req.headers.authorization;
    if (authorization !== undefined || !allowCookie) {
      const token = /^Bearer ([^\s]+)$/i.exec(authorization ?? '');
      if (!token) throw new UnauthorizedException();
      return this.iam.authenticate(token[1]);
    }
    this.browser.canActivate(context);
    const identity = await this.sessions.identity(sessionId(req));
    if (
      req.headers['x-expected-tenant-id'] !== identity.tenant_id ||
      req.headers['x-expected-user-id'] !== identity.sub
    )
      changed('SESSION_CHANGED');
    return identity;
  }

  async bindProduct(context: ExecutionContext) {
    const identity = await this.authenticate(context);
    const expected = expectedContext(context.switchToHttp().getRequest<FastifyRequest>());
    await this.roles.productContext(identity, expected);
    requestContext.setMember(identity.tenant_id, {
      accountId: identity.sub,
      membershipId: identity.membership_id,
    });
    return expected;
  }

  async bind(context: ExecutionContext) {
    const identity = await this.authenticate(context);
    const expected = expectedContext(context.switchToHttp().getRequest<FastifyRequest>());
    requestContext.setVerifiedSubject(await this.roles.subject(identity, expected));
  }
}

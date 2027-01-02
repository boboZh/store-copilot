import {
  BadRequestException,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  HttpCode,
  Injectable,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { iamId } from '../../infra/base-platform/wire';
import { WebIdentity, expectedContext } from '../organization/organization-admin';
import { IdentityEntry } from '../permissions/identity-entry';
import { denied } from '../permissions/authorization-errors';
import { Authenticated } from './iam.service';
import { RoleSessions } from './role-session';

type AuthenticatedRequest = FastifyRequest & { identity: Authenticated };
@Injectable()
export class IamGuard implements CanActivate {
  constructor(private readonly web: WebIdentity) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    req.identity = await this.web.authenticate(
      context,
      context.getHandler() === MeController.prototype.select,
    );
    if (Object.keys(req.query ?? {}).length) throw new BadRequestException();
    return true;
  }
}

@Controller('me')
@ApiBearerAuth()
@UseGuards(IamGuard)
export class MeController {
  constructor(private readonly sessions: RoleSessions) {}
  @IdentityEntry()
  @Get()
  me(@Req() req: AuthenticatedRequest) {
    return this.sessions.load(req.identity);
  }

  @IdentityEntry()
  @Put('role')
  async select(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const body = z.object({ role_id: iamId }).strict().safeParse(req.body);
    if (!body.success) throw new BadRequestException();
    const profile = await this.sessions.select(
      req.identity,
      expectedContext(req),
      body.data.role_id,
    );
    reply
      .header('X-Session-Ref', profile.session_ref)
      .header('X-Context-Version', profile.context_version);
    return profile;
  }
}

@Controller('me')
@UseGuards(IamGuard)
export class CloseContextController {
  constructor(private readonly sessions: RoleSessions) {}
  @IdentityEntry()
  @Post('close-context')
  @HttpCode(200)
  async close(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    if (req.identity.client_type !== 'WECHAT_MINI') denied();
    if (req.body !== undefined) throw new BadRequestException();
    const expected = expectedContext(req);
    const result = await this.sessions.close(req.identity, expected);
    reply.header('X-Session-Ref', expected.ref).header('X-Context-Version', expected.version);
    return result;
  }
}

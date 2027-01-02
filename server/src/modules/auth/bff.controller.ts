import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  Injectable,
  Logger,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BffClient } from './bff-client';
import { BffSession, lifetime, nonce } from './bff-session';

import { IdentityEntry } from '../permissions/identity-entry';
import { iamId } from '../../infra/base-platform/wire';
export const v2Requests = new WeakSet<FastifyRequest>();
function sessionName(req: FastifyRequest) {
  return req.routeOptions?.url?.startsWith('/api/v2/') || v2Requests.has(req)
    ? '__Host-store-v2'
    : '__Host-store-session';
}
const login = '__Host-store-login';

function loginError(status: number, reason: unknown) {
  if (status === 403) {
    if (reason === 'PRODUCT_NOT_SUBSCRIBED') return 'subscription';
    if (reason === 'NO_AVAILABLE_TENANT') return 'tenant';
    return 'denied';
  }
  if (status === 429) return 'limited';
  if (status === 503 && reason === 'INVALID_CLIENT') return 'client';
  if ([502, 503, 504].includes(status)) return 'service';
  return 'sso';
}

function cookie(name: string, value: string, seconds: number) {
  return name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + seconds;
}

function read(req: FastifyRequest, name: string) {
  const match = req.headers.cookie?.split(/;\s*/).find((part) => part.startsWith(name + '='));
  const value = match?.slice(name.length + 1);
  if (!value || !/^[\w-]{43}$/.test(value)) throw new UnauthorizedException();
  return value;
}

export function sessionId(req: FastifyRequest) {
  return read(req, sessionName(req));
}

// The random HttpOnly session id stays server-side and rotates on login and tenant change.
function csrfToken(id: string) {
  return createHmac('sha256', id).update('store-copilot:bff:csrf:v1').digest('base64url');
}

@Injectable()
export class BrowserGuard implements CanActivate {
  constructor(private readonly client: BffClient) {}
  canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    const req = http.getRequest<FastifyRequest>();
    http
      .getResponse<FastifyReply>()
      .header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer');
    if ((req.method !== 'GET' || req.headers.origin) && req.headers.origin !== this.client.origin) {
      throw new ForbiddenException();
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // No session exists before a handoff. Require exact Origin and a custom header.
      if (
        context.getHandler() === BffController.prototype.invitation &&
        req.headers['x-invitation-entry'] === '1'
      )
        return true;
      const token = req.headers['x-csrf-token'];
      const expected = Buffer.from(csrfToken(sessionId(req)));
      if (
        typeof token !== 'string' ||
        Buffer.byteLength(token) !== expected.length ||
        !timingSafeEqual(Buffer.from(token), expected)
      ) {
        throw new ForbiddenException({
          message: '页面会话已变更，请刷新后重新操作',
          details: { reason: 'CSRF_MISMATCH' },
        });
      }
    }
    return true;
  }
}

@Controller('bff')
@UseGuards(BrowserGuard)
export class BffController {
  private readonly logger = new Logger(BffController.name);
  constructor(
    private readonly client: BffClient,
    private readonly sessions: BffSession,
  ) {}

  private async transaction(reply: FastifyReply, invitation?: string) {
    const state = nonce(),
      verifier = nonce(),
      loginNonce = nonce();
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const url = this.client.authorize(state, challenge, loginNonce, invitation);
    await this.sessions.begin(state, verifier, loginNonce, !!invitation);
    reply.header('Set-Cookie', cookie(login + '-' + state, state, 300));
    return url;
  }

  @IdentityEntry()
  @Get('login')
  @HttpCode(302)
  async start(@Res() reply: FastifyReply) {
    try {
      return reply.redirect(await this.transaction(reply));
    } catch {
      return reply.redirect(this.client.origin + '/login?error=service');
    }
  }

  @IdentityEntry()
  @Post('invitation')
  @HttpCode(200)
  async invitation(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const result = z
      .object({ invitation_context: z.string().regex(/^[\w-]{43}$/) })
      .strict()
      .safeParse(req.body);
    if (!result.success) throw new BadRequestException();
    return { authorization_url: await this.transaction(reply, result.data.invitation_context) };
  }

  @IdentityEntry()
  @Get('callback')
  @HttpCode(302)
  async callback(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const query = z
      .object({
        state: z.string().regex(/^[\w-]{43}$/),
        code: z.string().min(1).optional(),
        error: z.string().optional(),
      })
      .safeParse(req.query);
    const destination = this.client.origin + '/login?error=';
    const failed = destination + 'sso';
    if (!query.success) return reply.redirect(failed);
    const { state, code, error } = query.data;
    const name = login + '-' + state;
    try {
      if (read(req, name) !== state) return reply.redirect(failed);
    } catch {
      return reply.redirect(failed);
    }
    reply.header('Set-Cookie', cookie(name, '', 0));
    try {
      const result = await this.sessions.login(state, error === undefined ? code : undefined);
      reply.header('Set-Cookie', cookie(sessionName(req), result.id, lifetime));
      return reply.redirect(
        this.client.origin + '/' + (result.fallback ? '?tenant_fallback=1' : '') + '#sso-success',
      );
    } catch (failure) {
      if (!(failure instanceof HttpException)) return reply.redirect(failed);
      const response = failure.getResponse() as {
        details?: { reason?: unknown; request_id?: unknown; retry_after?: unknown };
      };
      const details = response?.details;
      const category = loginError(failure.getStatus(), details?.reason);
      const safeId = (id: unknown) =>
        typeof id === 'string' &&
        /^[\w-]{1,64}$/.test(id) &&
        id !== code &&
        id !== state &&
        id !== error
          ? id
          : undefined;
      this.logger.warn({
        event: 'bff_login_failed',
        category,
        requestId: safeId(req.id),
        upstreamRequestId: safeId(details?.request_id),
      });
      // The browser follows this 302 immediately. Refreshing the login page must not restart the wait.
      const seconds = details?.retry_after;
      if (
        (category === 'limited' || category === 'service') &&
        typeof seconds === 'number' &&
        Number.isInteger(seconds) &&
        seconds > 0 &&
        seconds <= 999_999_999
      ) {
        const until = Date.now() + seconds * 1000;
        return reply.redirect(destination + category + '&retry_until=' + until);
      }
      return reply.redirect(destination + category);
    }
  }

  @IdentityEntry()
  @Get('tenants')
  candidates(@Req() req: FastifyRequest) {
    return this.sessions.candidates(sessionId(req));
  }

  @IdentityEntry()
  @Get('session')
  async profile(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const id = sessionId(req);
    const profile = await this.sessions.profile(id);
    reply.header('X-CSRF-Token', csrfToken(id));
    return profile;
  }

  @IdentityEntry()
  @Post('switch-tenant')
  @HttpCode(200)
  async switchTenant(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const body = z.object({ tenant_id: iamId }).strict().safeParse(req.body);
    if (!body.success) throw new BadRequestException();
    const id = await this.sessions.switchTenant(read(req, sessionName(req)), body.data.tenant_id);
    reply.header('Set-Cookie', cookie(sessionName(req), id, lifetime));
  }

  @IdentityEntry()
  @Post('logout')
  @HttpCode(200)
  async logout(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    let revoked = false;
    try {
      await this.sessions.logout(sessionId(req));
      revoked = true;
    } catch {
      this.logger.warn('管理端退出后未能确认服务端会话撤销');
    }
    reply.header('Set-Cookie', [cookie(sessionName(req), '', 0), cookie(login, '', 0)]);
    return { revoked, portal_logout_url: revoked ? this.client.portalLogoutUrl : null };
  }
}

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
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

const session = '__Host-store-session';
const login = '__Host-store-login';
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
  return read(req, session);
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

  @Get('login')
  @HttpCode(302)
  async start(@Res() reply: FastifyReply) {
    const state = nonce();
    const verifier = nonce();
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    try {
      const url = this.client.authorize(state, challenge);
      await this.sessions.begin(state, verifier);
      return reply.header('Set-Cookie', cookie(login, state, 300)).redirect(url);
    } catch {
      return reply.redirect(this.client.origin + '/login?error=service');
    }
  }

  @Get('callback')
  @HttpCode(302)
  async callback(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const query = z
      .object({ state: z.string(), code: z.string().min(1), error: z.never().optional() })
      .safeParse(req.query);
    const failed = this.client.origin + '/login?error=sso';
    try {
      if (!query.success || read(req, login) !== query.data.state) return reply.redirect(failed);
      reply.header('Set-Cookie', cookie(login, '', 0));
      const id = await this.sessions.login(query.data.state, query.data.code);
      reply.header('Set-Cookie', cookie(session, id, lifetime));
      return reply.redirect(this.client.origin + '/#sso-success');
    } catch (error) {
      return reply.redirect(
        error instanceof ForbiddenException ? this.client.origin + '/login?error=denied' : failed,
      );
    }
  }

  @Get('session')
  async profile(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const id = sessionId(req);
    const profile = await this.sessions.profile(id);
    reply.header('X-CSRF-Token', csrfToken(id));
    return profile;
  }

  @Post('switch-tenant')
  @HttpCode(200)
  async switchTenant(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const body = z.object({ tenant_id: z.string().uuid() }).strict().safeParse(req.body);
    if (!body.success) throw new BadRequestException();
    const id = await this.sessions.switchTenant(read(req, session), body.data.tenant_id);
    reply.header('Set-Cookie', cookie(session, id, lifetime));
  }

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
    reply.header('Set-Cookie', [cookie(session, '', 0), cookie(login, '', 0)]);
    return { revoked, portal_logout_url: revoked ? this.client.portalLogoutUrl : null };
  }
}

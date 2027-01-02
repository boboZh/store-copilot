import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { PublicProbe } from '@/modules/permissions/operation.guard';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Body, Controller, Get, HttpStatus, Post } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { IsInt, IsNotEmpty, IsString, Min } from 'class-validator';
import { BffClient } from '@/modules/auth/bff-client';
import { BffSession } from '@/modules/auth/bff-session';
import { AppModule } from '@/app.module';
import { requestContext } from '@/common/context/request-context';
import { SkipResponseWrap } from '@/common/decorators/skip-response-wrap.decorator';
import { BusinessException } from '@/common/exceptions/business.exception';
import { ErrorCode } from '@/common/exceptions/error-code.enum';
import { validateEnv } from '@/config';
import { PrismaService } from '@/infra/prisma/prisma.service';
import { RedisService } from '@/infra/redis/redis.service';

class SamplePayloadDto {
  @IsString()
  @IsNotEmpty({ message: 'name 不能为空' })
  name!: string;

  @IsInt({ message: 'count 必须为整数' })
  @Min(1, { message: 'count 必须大于等于 1' })
  count!: number;
}

@Controller('skeleton-probe')
class SkeletonProbeController {
  @PublicProbe()
  @Post('validate')
  validate(@Body() dto: SamplePayloadDto) {
    return dto;
  }

  @PublicProbe()
  @Get('business-error')
  businessError() {
    throw new BusinessException(
      ErrorCode.STORE_SCOPE_DENIED,
      '无权访问非管辖门店数据',
      HttpStatus.FORBIDDEN,
    );
  }

  @PublicProbe()
  @Get('unexpected-error')
  unexpectedError() {
    throw new Error('simulated crash');
  }

  @PublicProbe()
  @Get('raw')
  @PublicProbe()
  @SkipResponseWrap()
  raw() {
    return { raw: true };
  }
}

describe('Server Skeleton (Config, Validation, Response, Exception, Health)', () => {
  const routes: string[] = [];
  let app: NestFastifyApplication;
  const prismaMock = {
    ping: jest.fn<Promise<boolean>, []>(),
  };
  const redisMock = {
    ping: jest.fn<Promise<string>, []>(),
  };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_CONNECT_ON_BOOT = 'false';
    process.env.REDIS_CONNECT_ON_BOOT = 'false';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [SkeletonProbeController],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaMock)
      .overrideProvider(RedisService)
      .useValue(redisMock)
      .compile();

    const fastifyAdapter = new FastifyAdapter({
      genReqId: (req: IncomingMessage) => {
        const incoming = req.headers['x-request-id'];
        return typeof incoming === 'string' && incoming.trim().length > 0
          ? incoming.trim()
          : randomUUID();
      },
    });

    app = moduleRef.createNestApplication<NestFastifyApplication>(fastifyAdapter);
    const fastify = app.getHttpAdapter().getInstance();
    fastify.addHook('onRoute', ({ method, url }) => {
      if (method === 'HEAD' || url.startsWith('/api/v1/skeleton-probe/')) return;
      routes.push(method + ' ' + url.replace(/:(\w+)/g, '{$1}'));
    });
    fastify.addHook('onRequest', (req, reply, done) => {
      const requestId = String(req.id || randomUUID());
      reply.header('x-request-id', requestId);
      requestContext.run({ requestId }, done);
    });
    app.setGlobalPrefix('api/v1');

    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  beforeEach(() => {
    prismaMock.ping.mockReset().mockResolvedValue(true);
    redisMock.ping.mockReset().mockResolvedValue('PONG');
  });

  afterAll(async () => {
    await app.close();
  });

  it('registers exactly the contract operations and explicit infrastructure routes', () => {
    const spec = load(
      readFileSync(resolve(__dirname, '../../docs/contracts/openapi.yaml'), 'utf8'),
    ) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const expected = Object.entries(spec.paths).flatMap(([path, item]) =>
      Object.keys(item)
        .filter((key) => /^(get|post|put|patch|delete)$/.test(key))
        .map((method) => method.toUpperCase() + ' ' + path),
    );
    expected.push(
      'GET /api/v1/health/live',
      'GET /api/v1/health/ready',
      'POST /api/v1/auth/test-phone',
      'GET /api/v1/bff/login',
      'POST /api/v1/bff/invitation',
      'GET /api/v1/bff/callback',
      'GET /api/v1/bff/tenants',
      'POST /api/v1/bff/switch-tenant',
      'POST /api/v1/bff/logout',
    );
    expect(routes.sort()).toEqual(expected.sort());
  });

  it.each(['/stores', '/regions', '/roles', '/grants', '/tags', '/free-keywords', '/rules'])(
    'requires a verified management identity for %s',
    async (path) => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1' + path,
        headers: { authorization: 'Bearer' },
      });
      expect(response.statusCode).toBe(401);
    },
  );

  it.each(['/actions', '/actions?view=INVALID', '/actions/record', '/actions/record/logs'])(
    'requires verified identity on task read %s',
    async (path) => {
      const response = await app.inject({ method: 'GET', url: '/api/v1' + path });
      expect(response.statusCode).toBe(401);
    },
  );
  it.each(['/user-store-roles', '/supervisor-scopes', '/voice/stream', '/health/unregistered'])(
    'does not expose %s as a regular HTTP route',
    async (path) => {
      const response = await app.inject({ method: 'GET', url: '/api/v1' + path });
      expect(response.statusCode).toBe(404);
    },
  );

  it('checks Origin and session-bound CSRF before logout', async () => {
    const origin = 'https://admin.example.test';
    const client = jest.spyOn(app.get(BffClient), 'origin', 'get').mockReturnValue(origin);
    const portalUrl = 'https://iam.example.test/logout';
    const portal = jest
      .spyOn(app.get(BffClient), 'portalLogoutUrl', 'get')
      .mockReturnValue(portalUrl);
    const sessions = app.get(BffSession);
    const profile = jest
      .spyOn(sessions, 'profile')
      .mockResolvedValue({ account_id: 'user', tenant_id: 'tenant', permissions: [] } as never);
    const logout = jest.spyOn(sessions, 'logout').mockResolvedValue(undefined);
    const url = '/api/v1/bff/logout';
    const cookie = '__Host-store-session=' + 'a'.repeat(43);
    try {
      const bootstrap = await app.inject({
        method: 'GET',
        url: '/api/v1/bff/session',
        headers: { cookie },
      });
      const token = bootstrap.headers['x-csrf-token'] as string;
      expect(token).toHaveLength(43);
      const headers = { origin, cookie, 'x-csrf-token': token };
      for (const invalid of [
        { ...headers, origin: 'https://other.example.test' },
        { origin, cookie },
        { ...headers, cookie: '__Host-store-session=' + 'b'.repeat(43) },
      ]) {
        const denied = await app.inject({ method: 'POST', url, headers: invalid });
        expect(denied.statusCode).toBe(403);
        expect(denied.headers['set-cookie']).toBeUndefined();
      }
      expect(logout).not.toHaveBeenCalled();
      const accepted = await app.inject({ method: 'POST', url, headers });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json().data).toEqual({ revoked: true, portal_logout_url: portalUrl });
      expect(accepted.headers['set-cookie']).toEqual([
        expect.stringMatching(/^__Host-store-session=; .*HttpOnly.*Max-Age=0/),
        expect.stringMatching(/^__Host-store-login=; .*HttpOnly.*Max-Age=0/),
      ]);
      expect(logout).toHaveBeenCalledWith('a'.repeat(43));
    } finally {
      portal.mockRestore();
      client.mockRestore();
      logout.mockRestore();
      profile.mockRestore();
    }
  });

  it('does not register a route to reassign a supervisor grant in place', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/v1/supervisor-scopes/' + randomUUID(),
    });
    expect(response.statusCode).toBe(404);
  });

  it('validates env schema defaults and rejects invalid values', () => {
    const valid = validateEnv({});
    expect(valid.APP_PORT).toBe(3000);
    expect(valid.IAM_ISSUER).toBe('');
    for (const issuer of [
      'https://iam.test/?next=x',
      'https://iam.test/#hash',
      'https://user:secret@iam.example.test',
      'ftp://example.test',
    ]) {
      expect(() => validateEnv({ IAM_ISSUER: issuer })).toThrow();
    }
    expect(valid.TZ).toBe('Asia/Shanghai');

    expect(() => validateEnv({ APP_PORT: '99999' })).toThrow('Invalid environment configuration');
  });

  it('uses the shared HTTPS gateway for private files only in development', () => {
    const gateway = { BFF_ORIGIN: 'https://admin.store.test:8444' };
    expect(validateEnv(gateway).PUBLIC_API_BASE_URL).toBe('https://admin.store.test:8444/api/v1');
    expect(validateEnv({ ...gateway, API_PREFIX: '/custom/v1/' }).PUBLIC_API_BASE_URL).toBe(
      'https://admin.store.test:8444/custom/v1',
    );
    const explicit = 'https://mini.example.org/api/v1';
    expect(validateEnv({ ...gateway, PUBLIC_API_BASE_URL: explicit }).PUBLIC_API_BASE_URL).toBe(
      explicit,
    );
    expect(validateEnv({}).PUBLIC_API_BASE_URL).toBeUndefined();
    expect(validateEnv({ ...gateway, NODE_ENV: 'production' }).PUBLIC_API_BASE_URL).toBeUndefined();
  });

  it('returns unified response envelope and echoes x-request-id on /health/live', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/health/live',
      headers: { 'x-request-id': 'req-live-001' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-request-id']).toBe('req-live-001');
    const body = res.json();
    expect(body).toMatchObject({
      code: ErrorCode.SUCCESS,
      message: 'OK',
      requestId: 'req-live-001',
      data: {
        status: 'ok',
      },
    });
    expect(typeof body.timestamp).toBe('string');
  });

  it('reports postgres and redis readiness on /health/ready', async () => {
    const okRes = await app.inject({
      method: 'GET',
      url: '/api/v1/health/ready',
    });

    expect(okRes.statusCode).toBe(200);
    const okBody = okRes.json();
    expect(okBody.code).toBe(ErrorCode.SUCCESS);
    expect(okBody.data.status).toBe('ok');
    expect(okBody.data.info).toMatchObject({
      postgres: { status: 'up' },
      redis: { status: 'up' },
    });

    redisMock.ping.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const failRes = await app.inject({
      method: 'GET',
      url: '/api/v1/health/ready',
    });

    expect(failRes.statusCode).toBe(503);
    const failBody = failRes.json();
    expect(failBody.code).toBe(ErrorCode.INTERNAL_ERROR);
    expect(failBody.data).toBeNull();
  });

  it('validates DTOs, strips/forbids unknown fields, and returns unified validation errors', async () => {
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/skeleton-probe/validate',
      payload: { name: '朝阳店', count: '3' },
    });

    expect(okRes.statusCode).toBe(201);
    const okBody = okRes.json();
    expect(okBody.code).toBe(ErrorCode.SUCCESS);
    expect(okBody.data).toEqual({ name: '朝阳店', count: 3 });

    const badRes = await app.inject({
      method: 'POST',
      url: '/api/v1/skeleton-probe/validate',
      payload: { name: '', count: 0, extraField: 'not-allowed' },
    });

    expect(badRes.statusCode).toBe(400);
    const badBody = badRes.json();
    expect(badBody.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(badBody.data).toBeNull();
    expect(Array.isArray(badBody.details)).toBe(true);
    expect(badBody.details.length).toBeGreaterThanOrEqual(2);
  });

  it('handles BusinessException and unexpected errors uniformly', async () => {
    const bizRes = await app.inject({
      method: 'GET',
      url: '/api/v1/skeleton-probe/business-error',
    });

    expect(bizRes.statusCode).toBe(403);
    expect(bizRes.json()).toMatchObject({
      code: ErrorCode.STORE_SCOPE_DENIED,
      message: '无权访问非管辖门店数据',
      data: null,
    });

    const errRes = await app.inject({
      method: 'GET',
      url: '/api/v1/skeleton-probe/unexpected-error',
    });

    expect(errRes.statusCode).toBe(500);
    expect(errRes.json()).toMatchObject({
      code: ErrorCode.INTERNAL_ERROR,
      data: null,
    });
  });

  it('supports @SkipResponseWrap decorator', async () => {
    const rawRes = await app.inject({
      method: 'GET',
      url: '/api/v1/skeleton-probe/raw',
    });

    expect(rawRes.statusCode).toBe(200);
    expect(rawRes.json()).toEqual({ raw: true });
  });
});

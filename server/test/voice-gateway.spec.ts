import { once } from 'node:events';
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import WebSocket, { WebSocketServer } from 'ws';
import { requestContext } from '../src/common/context/request-context';
import { unavailable } from '../src/infra/base-platform/base-platform.client';
import { expectedContext } from '../src/modules/organization/organization-admin';
import { registerVoiceGateway, voiceConfig } from '../src/modules/voice/voice-gateway';
import { registerVoicePoc } from '../src/modules/voice-poc/voice-poc';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const path = '/api/v1/voice/stream';
const headers = {
  authorization: 'Bearer first',
  'x-store-id': id(3),
  'x-workstream': 'A',
  'x-operation': 'memo.create',
  'x-session-ref': 'a'.repeat(64),
  'x-context-version': '1',
};
const dictionaries = {
  [id(1)]: { major: 'one-major', backup: 'one-backup' },
  [id(2)]: { major: 'two-major', backup: 'two-backup' },
  [id(5)]: { major: 'one-major', backup: 'one-backup' },
};
function config(
  url: string,
  mapping: unknown = dictionaries,
  overrides: Record<string, string> = {},
) {
  return voiceConfig(
    new ConfigService({
      ASR_TENANT_VOCABULARIES: JSON.stringify(mapping),
      DASHSCOPE_WS_URL: url,
      ASR_API_KEY: 'cloud-only',
      ASR_MODEL_MAJOR: 'main',
      ASR_MODEL_FALLBACK: 'backup',
      ...overrides,
    }),
  );
}

it('uses native models for an empty mapping even with POC vocabulary IDs', () => {
  const { tenants, nativeOptions } = config(
    'wss://test',
    {},
    {
      MAJOR_VOCABULARY_ID: 'poc-main',
      FALLBACK_VOCABULARY_ID: 'poc-backup',
    },
  );
  expect(tenants.size).toBe(0);
  expect(nativeOptions?.major).toEqual({ model: 'main' });
  expect(nativeOptions?.backup).toEqual({ model: 'backup' });
});

it.each(['ASR_API_KEY', 'ASR_MODEL_MAJOR', 'ASR_MODEL_FALLBACK'])(
  'keeps ASR unavailable without %s and rejects configured dictionaries',
  (key) => {
    expect(config('wss://test', {}, { [key]: '' }).nativeOptions).toBeUndefined();
    expect(() => config('wss://test', dictionaries, { [key]: '' })).toThrow(/ASR API key/);
  },
);

it('rejects the upgrade with 503 when ASR itself is unavailable', async () => {
  const app = Fastify();
  const authorize = jest.fn(async () => ({
    tenant: id(7),
    expiresAt: Date.now() + 60000,
    context: { ref: headers['x-session-ref'], version: '1' },
  }));
  try {
    await registerVoiceGateway(app, {
      path,
      access: { authorize },
      ...config('wss://test', {}, { ASR_API_KEY: '' }),
    });
    await app.ready();
    await expect(app.injectWS(path, { headers })).rejects.toThrow('response: 503');
    expect(authorize).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

it('allows explicit sharing of both dictionaries or just one model’s dictionary', () => {
  const { tenants } = config('wss://test', {
    ...dictionaries,
    [id(6)]: { major: 'one-major', backup: 'six-backup' },
  });
  expect(tenants.get(id(5))).toEqual(tenants.get(id(1)));
  expect(tenants.get(id(6))?.major.vocabularyId).toBe('one-major');
  expect(tenants.get(id(6))?.backup.vocabularyId).toBe('six-backup');
  expect(tenants.has(id(7))).toBe(false);
});

it('rejects incomplete or blank vocabulary IDs', () => {
  expect(() => config('wss://test', { [id(1)]: { major: 'one' } })).toThrow(/ASR_TENANT/);
  expect(() => config('wss://test', { [id(1)]: { major: ' ', backup: 'one-backup' } })).toThrow(
    /ASR_TENANT/,
  );
});

describe('business voice gateway', () => {
  let app: FastifyInstance;
  let cloud: WebSocketServer;
  let url: string;
  let expires: number;
  let revoked = false;
  const requests: { model: string; parameters: { vocabulary_id?: string } }[] = [];
  const frames: Buffer[] = [];
  const clients: WebSocket[] = [];
  const contexts: string[][] = [];
  const pocToken = 'only-for-poc-not-a-business-token';

  beforeEach(async () => {
    requests.length = frames.length = clients.length = contexts.length = 0;
    revoked = false;
    expires = Math.floor(Date.now() / 1000) + 3600;
    cloud = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(cloud, 'listening');
    cloud.on('connection', (ws, req) => {
      expect(req.headers.authorization).toBe('Bearer cloud-only');
      ws.on('message', (raw, binary) => {
        if (binary) {
          frames.push(Buffer.from(raw as Buffer));
          ws.send(
            JSON.stringify({
              header: { event: 'result-generated' },
              payload: {
                output: {
                  sentence: {
                    begin_time: 0,
                    text: '门店',
                    sentence_end: true,
                    end_time: 1,
                  },
                },
              },
            }),
          );
          return;
        }
        const command = JSON.parse(raw.toString());
        if (command.header.action === 'finish-task') {
          ws.send(JSON.stringify({ header: { event: 'task-finished' } }));
          return;
        }
        const key = command.payload.parameters.vocabulary_id;
        requests.push(command.payload);
        const event = key === 'two-major' ? 'task-failed' : 'task-started';
        ws.send(JSON.stringify({ header: { event } }));
      });
    });
    const address = cloud.address();
    if (!address || typeof address === 'string') throw Error('no port');
    const options = config('ws://127.0.0.1:' + address.port);
    app = Fastify();
    app.addHook('onRequest', (req, _reply, done) =>
      requestContext.run({ requestId: req.id }, done),
    );
    const iam = {
      authenticate: jest.fn(async (token: string) => {
        if (token === 'down') throw unavailable();
        if (token === pocToken || token === 'revoked') throw new UnauthorizedException();
        return {
          tenant_id: token === 'unconfigured' ? id(7) : token === 'second' ? id(2) : id(1),
          sub: token === 'second' ? id(12) : id(11),
          client_type: token === 'web' ? ('WEB' as const) : ('WECHAT_MINI' as const),
          exp: token === 'expired' ? 0 : expires,
          sid: id(9),
          client_id: 'cli_00000000000040008000000000000002',
          iat: 1,
          jti: 'test',
          aud: ['FORM'] as [string],
          account_token_version: 1,
          tenant_version: 1,
          membership_version: 1,
          entitlement_version: 1,
        };
      }),
    };
    const access = {
      authorize: jest.fn(
        async (token: string, req: FastifyRequest, input: { store: string; stream: string }) => {
          if (revoked) throw new ForbiddenException();
          const identity = await iam.authenticate(token);
          if (identity.client_type !== 'WECHAT_MINI' || !identity.exp)
            throw new UnauthorizedException();
          const tenant = identity.tenant_id;
          contexts.push([tenant, identity.sub]);
          if (input.store === id(99)) throw new NotFoundException();
          if (
            input.store !== (tenant === id(2) ? id(4) : id(3)) ||
            (input.stream === 'B' && tenant !== id(2))
          )
            throw new ForbiddenException();
          return { tenant, expiresAt: identity.exp * 1000, context: expectedContext(req) };
        },
      ),
    };
    await registerVoiceGateway(app, { path, access, ...options });
    await registerVoicePoc(app, { ...options.tenants.get(id(1))!, token: pocToken });
    url = (await app.listen({ port: 0, host: '127.0.0.1' })).replace('http:', 'ws:') + path;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const client of clients) client.terminate();
    for (const ws of cloud.clients) ws.terminate();
    await app.close();
    await new Promise<void>((resolve) => cloud.close(() => resolve()));
  });

  it.each([
    [{ authorization: '' }, 401],
    [{ authorization: 'Bearer ' + pocToken }, 401],
    [{ authorization: 'Bearer web' }, 401],
    [{ authorization: 'Bearer expired' }, 401],
    [{ authorization: 'Bearer revoked' }, 401],
    [{ 'x-store-id': 'bad' }, 400],
    [{ 'x-workstream': 'OTHER' }, 400],
    [{ 'x-workstream': 'B' }, 400],
    [{ 'x-operation': 'action.plan.progress' }, 400],
    [{ 'x-operation': 'memo.create', 'x-resource-id': id(8) }, 400],
    [{ 'x-workstream': 'B', 'x-operation': 'inspection.create' }, 403],
    [{ 'x-store-id': id(4), 'x-tenant-id': id(2) }, 403],
    [{ authorization: 'Bearer unconfigured', 'x-store-id': id(4) }, 403],
    [{ authorization: 'Bearer down' }, 503],
  ] as const)('rejects %j before WebSocket upgrade with %d', async (change, status) => {
    await expect(app.injectWS(path, { headers: { ...headers, ...change } })).rejects.toThrow(
      'response: ' + status,
    );
    expect(cloud.clients.size).toBe(0);
    expect(requests).toEqual([]);
  });

  it('retains the IAM unavailable code and reason without revealing the token', async () => {
    const res = await app.inject({
      url: path,
      headers: { ...headers, authorization: 'Bearer down' },
    });
    expect(res.json()).toMatchObject({
      code: 50003,
      details: { reason: 'AUTH_STATE_UNAVAILABLE' },
    });
    expect(res.body).not.toContain('Bearer');
  });

  it('returns 404/10004 before upgrade for a store invisible to the tenant', async () => {
    const missing = { ...headers, 'x-store-id': id(99) };
    await expect(app.injectWS(path, { headers: missing })).rejects.toThrow('response: 404');
    const res = await app.inject({ url: path, headers: missing });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe(10004);
    expect(cloud.clients.size).toBe(0);
  });

  function connect(extra: Record<string, string> = {}) {
    const client = new WebSocket(url, { headers: { ...headers, ...extra } });
    clients.push(client);
    return client;
  }

  it('echoes the verified context on the business 101 but omits it on the POC', async () => {
    const context = { 'x-session-ref': 'b'.repeat(64), 'x-context-version': '17' };
    const business = connect(context);
    const poc = new WebSocket(new URL('/api/poc/voice', url), {
      headers: { ...headers, authorization: 'Bearer ' + pocToken },
    });
    clients.push(poc);
    const [[accepted], [debug]] = await Promise.all([
      once(business, 'upgrade'),
      once(poc, 'upgrade'),
      once(business, 'message'),
      once(poc, 'message'),
    ]);
    expect(accepted.statusCode).toBe(101);
    expect(accepted.headers).toMatchObject(context);
    expect(debug.statusCode).toBe(101);
    expect(debug.headers['x-session-ref']).toBeUndefined();
    expect(debug.headers['x-context-version']).toBeUndefined();
  });

  it.each(['main', 'backup'])('transcribes on %s without a tenant dictionary', async (model) => {
    const client = connect({ authorization: 'Bearer unconfigured', 'x-tenant-id': id(1) });
    const events: object[] = [];
    client.on('message', (raw) => {
      const event = JSON.parse(raw.toString());
      events.push(event);
      if (event.type === 'ready' && model === 'backup') {
        const primary = [...cloud.clients][0];
        primary.send(JSON.stringify({ header: { event: 'task-failed' } }));
      } else if (event.type === 'ready' || event.type === 'fallback') {
        client.send(Buffer.from([1, 0]));
        client.send('{"type":"finish"}');
      }
    });
    await once(client, 'close');
    expect(requests.map((request) => request.model)).toEqual(
      model === 'main' ? ['main'] : ['main', 'backup'],
    );
    for (const request of requests) expect(request.parameters).not.toHaveProperty('vocabulary_id');
    expect(events).toEqual([
      { type: 'ready' },
      ...(model === 'backup' ? [{ type: 'fallback', gap: false }] : []),
      {
        type: 'transcript',
        segmentId: model === 'main' ? '0' : 'backup-0',
        text: '门店',
        final: true,
      },
      { type: 'finished' },
    ]);
  });

  it('uses the verified tenant for both models, isolates scopes and drains the stream', async () => {
    const first = connect({ 'x-tenant-id': id(2) });
    const [ready] = await once(first, 'message');
    expect(JSON.parse(ready.toString())).toEqual({ type: 'ready' });
    const second = connect({
      authorization: 'Bearer second',
      'x-workstream': 'B',
      'x-operation': 'inspection.create',
      'x-store-id': id(4),
    });
    const events: object[] = [];
    second.on('message', (raw) => {
      const event = JSON.parse(raw.toString());
      events.push(event);
      if (event.type === 'ready') {
        second.send(Buffer.from([1, 0, 2, 0]));
        second.send('{"type":"finish"}');
      }
    });
    await once(second, 'close');
    expect(requests.map((request) => request.parameters.vocabulary_id)).toEqual([
      'one-major',
      'two-major',
      'two-backup',
    ]);
    expect(contexts).toEqual([
      [id(1), id(11)],
      [id(2), id(12)],
      [id(2), id(12)],
      [id(2), id(12)],
    ]);
    expect(frames).toEqual([Buffer.from([1, 0, 2, 0])]);
    expect(events).toEqual([
      { type: 'fallback', gap: false },
      { type: 'ready' },
      { type: 'transcript', segmentId: 'backup-0', text: '门店', final: true },
      { type: 'finished' },
    ]);
    expect(first.readyState).toBe(WebSocket.OPEN);
  });

  it('rechecks audio and rejects a reconnect under the revoked context', async () => {
    const client = connect();
    await once(client, 'message');
    revoked = true;
    const closed = once(client, 'close');
    client.send(Buffer.from([1, 0]));
    client.send('{"type":"finish"}');
    await closed;
    expect(frames).toHaveLength(0);
    await expect(app.injectWS(path, { headers })).rejects.toThrow('response: 403');
    expect(requests.map((request) => request.parameters.vocabulary_id)).toEqual(['one-major']);
  });

  it('does not start a backup if the token expires during failover', async () => {
    const client = connect();
    await once(client, 'message');
    const upstream = [...cloud.clients][0];
    jest.spyOn(Date, 'now').mockReturnValue(expires * 1000);
    const closed = once(client, 'close');
    const connections = jest.fn();
    cloud.on('connection', connections);
    upstream.send(JSON.stringify({ header: { event: 'task-failed' } }));
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(connections).not.toHaveBeenCalled();
  });

  it('blocks further audio when the authenticated token expires', async () => {
    const client = connect();
    await once(client, 'message');
    jest.spyOn(Date, 'now').mockReturnValue(expires * 1000);
    const closed = once(client, 'close');
    client.send(Buffer.from([1, 0]));
    const [reply] = await once(client, 'message');
    await closed;
    expect(JSON.parse(reply.toString()).message).toContain('到期');
    expect(frames).toHaveLength(0);
  });
});

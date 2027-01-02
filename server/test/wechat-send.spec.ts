import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  createServer,
  request as localRequest,
  type RequestOptions,
  type IncomingMessage,
} from 'node:http';
import { request } from 'node:https';
import { createServer as createTcpServer, Socket, type AddressInfo } from 'node:net';
import { TLSSocket } from 'node:tls';
import { storeAppId, storeTemplateConfig } from '../src/config/wechat-templates';
import { templates } from '../src/modules/notifications/scenes';
import { renderMessage, WechatSender } from '../src/modules/notifications/wechat-send';

jest.mock('node:https', () => ({ ...jest.requireActual('node:https'), request: jest.fn() }));
const event = { tenantId: randomUUID(), bizId: randomUUID() };
const item = {
  app_id: 'example',
  client_id: 'client',
  environment: 'trial',
  scene: 'VERIFY_PENDING',
  approved: true,
  version: 'v1',
  template_id: 'test-only',
  fields: [
    { key: 'thing1', source: 'summary' },
    { key: 'phrase02', source: 'status' },
    { key: 'time3', source: 'submitted' },
  ],
};
const read = (items: unknown[]) =>
  templates(
    new ConfigService({
      WECHAT_SEND_ENABLED: true,
      WECHAT_SEND_ENABLED_AT: '2020-01-01T00:00:00Z',
      WECHAT_ENV: 'trial',
      WECHAT_APP_ID: item.app_id,
      IAM_MINI_CLIENT_ID: item.client_id,
      WECHAT_SUBSCRIPTION_TEMPLATES: JSON.stringify(items),
    }),
    item.client_id,
  );
const message = renderMessage(read([item])[0], event, {
  submitted: new Date('2026-12-20T01:00:00Z'),
})!;

it('renders only approved summary, status, Beijing time and a fixed, tenant-bound page', () => {
  expect(message).toEqual({
    template_id: 'test-only',
    page: 'pages/todo/detail?id=' + event.bizId + '&tenant=' + event.tenantId,
    data: {
      thing1: { value: '整改已提交，请验收' },
      phrase02: { value: '待验收' },
      time3: { value: '2026-12-20 09:00' },
    },
    miniprogram_state: 'trial',
    lang: 'zh_CN',
  });
  expect(renderMessage(read([item])[0], event)).toBeUndefined();
  expect(renderMessage(read([item])[0], { ...event, bizId: '../other' })).toBeUndefined();
  for (const scene of ['FOOD_SAFETY_DISPATCH', 'OVERDUE_ALERT']) {
    const [valid] = read([{ ...item, scene, fields: [item.fields[0], item.fields[1]] }]);
    expect(renderMessage(valid, event)?.data.phrase02.value).toBe(
      scene === 'OVERDUE_ALERT' ? '已超期' : '待处理',
    );
  }
  for (const fields of [
    undefined,
    [],
    [{ key: 'name1', source: 'summary' }],
    [...item.fields, item.fields[0]],
    [{ key: 'thing1', source: 'title' }],
  ])
    expect(read([{ ...item, fields }])).toEqual([]);
  expect(
    read([{ ...item, page: 'elsewhere' }, { ...item, app_id: 'foreign' }, item, item]),
  ).toEqual([]);
});

const client = 'cli_00000000000040008000000000000001';
function catalog() {
  return new ConfigService({
    WECHAT_SEND_ENABLED: true,
    WECHAT_SEND_ENABLED_AT: '2020-01-01T00:00:00Z',
    WECHAT_ENV: 'developer',
    WECHAT_APP_ID: storeAppId,
    IAM_MINI_CLIENT_ID: client,
    WECHAT_SUBSCRIPTION_TEMPLATES: storeTemplateConfig(client, 'developer'),
  });
}

it('requires a complete, correctly bound field map for each registered template', () => {
  const config = catalog();
  const [dispatch, verify, overdue] = templates(config, client);
  expect(templates(config, 'foreign')).toEqual([]);
  config.set('WECHAT_ENV', 'formal');
  expect(templates(config, client)).toEqual([]);
  config.set('WECHAT_ENV', 'developer');
  for (const invalid of [
    { ...dispatch, fields: dispatch.fields.slice(1) },
    { ...dispatch, scene: 'OVERDUE_ALERT' },
    {
      ...verify,
      fields: verify.fields.map((f) => (f.key === 'time3' ? { ...f, source: 'deadline' } : f)),
    },
    { ...overdue, template_id: 'unknown' },
    { ...overdue, approved: false },
  ]) {
    config.set('WECHAT_SUBSCRIPTION_TEMPLATES', JSON.stringify([invalid]));
    expect(templates(config, client)).toEqual([]);
  }
  config.set('WECHAT_APP_ID', 'other');
  config.set('WECHAT_SUBSCRIPTION_TEMPLATES', JSON.stringify([{ ...verify, app_id: 'other' }]));
  expect(templates(config, client)).toEqual([]);
});

it('limits store names, rejects unsafe content and requires the scene-specific timestamp', () => {
  const [dispatch, verify, overdue] = templates(catalog(), client);
  for (const store of [
    '',
    '   ',
    '西湖店 138-0000-0000',
    '门店'.repeat(11) + 'https://example.com',
  ]) {
    expect(renderMessage(dispatch, event, { store })).toBeUndefined();
  }
  const task = {
    store: '𠮷'.repeat(21),
    actionType: 'ACTION_PLAN' as const,
    deadline: new Date('2026-12-29T16:02:04Z'),
  };
  expect(renderMessage(verify, event, task)).toBeUndefined();
  expect(renderMessage(overdue, event, { ...task, deadline: null })).toBeUndefined();
  expect(renderMessage(overdue, event, task)?.data).toMatchObject({
    thing1: { value: '𠮷'.repeat(20) },
    thing2: { value: '行动计划' },
    time3: { value: '2026-12-30 00:02' },
  });
});

let response = '',
  status = 200,
  calls = 0,
  received: unknown;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    calls++;
    received = JSON.parse(body);
    if (response === 'drop') return req.socket.destroy();
    if (response === 'hang') return;
    res.writeHead(status, { location: '/another' });
    res.end(response);
  });
});
beforeAll(async () => {
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  (request as jest.Mock).mockImplementation(
    (options: RequestOptions, cb: (res: IncomingMessage) => void) =>
      localRequest(
        {
          ...options,
          protocol: 'http:',
          hostname: '127.0.0.1',
          port: (server.address() as AddressInfo).port,
        },
        cb,
      ),
  );
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  calls = 0;
  status = 200;
});
it('uses one fixed POST, strips provider text and returns only explicit codes', async () => {
  const sender = new WechatSender(1000);
  for (const code of [0, 43101, 40001, 42001, 40003, 40037, 47003, 41030, -1]) {
    response = JSON.stringify({ errcode: code, errmsg: 'sensitive' });
    expect(await sender.send(message, 'recipient', 'a&b')).toEqual({ kind: 'RECEIPT', code });
    expect(received).toEqual({ ...message, touser: 'recipient' });
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hostname: 'api.weixin.qq.com',
        method: 'POST',
        protocol: 'https:',
        agent: false,
        path: '/cgi-bin/message/subscribe/send?access_token=a%26b',
      }),
      expect.any(Function),
    );
  }
  expect(calls).toBe(9);
});
it('returns NOT_CALLED when the peer disconnects during the TLS handshake', async () => {
  const https = jest.requireActual<typeof import('node:https')>('node:https');
  let recordType: number | undefined;
  const peer = createTcpServer((socket) => {
    socket.once('data', (chunk) => {
      recordType = chunk[0];
      socket.destroy();
    });
  });
  await new Promise<void>((ok) => peer.listen(0, '127.0.0.1', ok));
  try {
    const { port } = peer.address() as AddressInfo;
    (request as jest.Mock).mockImplementationOnce(
      (options: RequestOptions, cb: (res: IncomingMessage) => void) =>
        https.request({ ...options, hostname: '127.0.0.1', port }, cb),
    );
    const outcome = await new WechatSender(1000).send(message, 'user', 'token');
    expect(recordType).toBe(22); // TLS handshake record
    expect(outcome).toEqual({ kind: 'NOT_CALLED' });
  } finally {
    await new Promise<void>((ok) => peer.close(() => ok()));
  }
});
it.each(['aborted', 'stale', 'cancelled', 'written'])(
  'checks after secureConnect and releases only on POST (%s)',
  async (scenario) => {
    const req = Object.assign(new EventEmitter(), { end: jest.fn(), destroy: jest.fn() });
    (request as jest.Mock).mockReturnValueOnce(req);
    const socket = new TLSSocket(new Socket());
    let complete!: (valid: boolean) => void;
    const beforeWrite = jest.fn(() => new Promise<boolean>((ok) => (complete = ok)));
    const onWrite = jest.fn();
    try {
      const receipt = new WechatSender(1000).send(message, 'user', 'token', {
        beforeWrite,
        onWrite,
      });
      req.emit('socket', socket);
      socket.emit('connect');
      expect(beforeWrite).not.toHaveBeenCalled();
      if (scenario === 'aborted') {
        req.emit('error', new Error('handshake failed'));
        socket.emit('secureConnect');
        expect(await receipt).toEqual({ kind: 'NOT_CALLED' });
        expect(beforeWrite).not.toHaveBeenCalled();
        expect(req.end).not.toHaveBeenCalled();
        expect(onWrite).not.toHaveBeenCalled();
        return;
      }
      socket.emit('secureConnect');
      expect(beforeWrite).toHaveBeenCalledTimes(1);
      expect(req.end).not.toHaveBeenCalled();
      expect(onWrite).not.toHaveBeenCalled();
      if (scenario === 'cancelled') req.emit('error', new Error('timeout'));
      complete(scenario !== 'stale');
      await Promise.resolve();
      if (scenario === 'written') {
        expect(req.end).toHaveBeenCalledTimes(1);
        expect(onWrite).toHaveBeenCalledTimes(1);
        expect(onWrite.mock.invocationCallOrder[0]).toBeGreaterThan(
          req.end.mock.invocationCallOrder[0],
        );
        req.emit('error', new Error('disconnected'));
        expect(await receipt).toEqual({ kind: 'UNKNOWN' });
      } else {
        if (scenario === 'cancelled') expect(await receipt).toEqual({ kind: 'NOT_CALLED' });
        else expect(await receipt).toEqual({ kind: 'NOT_CALLED', deferred: true });
        expect(req.end).not.toHaveBeenCalled();
        expect(onWrite).not.toHaveBeenCalled();
        expect(req.destroy).toHaveBeenCalledTimes(1);
      }
    } finally {
      socket.destroy();
    }
  },
);
it('prioritizes a closed socket over a stale lease before the error event arrives', async () => {
  const req = Object.assign(new EventEmitter(), { end: jest.fn(), destroy: jest.fn() });
  (request as jest.Mock).mockReturnValueOnce(req);
  const socket = { connecting: false, destroyed: false };
  const onWrite = jest.fn();
  const receipt = new WechatSender(1000).send(message, 'user', 'token', {
    beforeWrite: async () => {
      socket.destroyed = true;
      return false;
    },
    onWrite,
  });
  req.emit('socket', socket);
  expect(await receipt).toEqual({ kind: 'NOT_CALLED' });
  expect(req.end).not.toHaveBeenCalled();
  expect(onWrite).not.toHaveBeenCalled();
  expect(req.destroy).toHaveBeenCalledTimes(1);
});
it('counts disconnects during the guard and never writes after a late decision', async () => {
  const sender = new WechatSender(1000);
  const onWrite = jest.fn();
  for (let i = 0; i < 5; i++) {
    const req = Object.assign(new EventEmitter(), { end: jest.fn(), destroy: jest.fn() });
    (request as jest.Mock).mockReturnValueOnce(req);
    let complete!: (valid: boolean) => void;
    const beforeWrite = jest.fn(() => new Promise<boolean>((ok) => (complete = ok)));
    const receipt = sender.send(message, 'user', 'token', { beforeWrite, onWrite });
    req.emit('socket', { connecting: false, destroyed: false });
    expect(beforeWrite).toHaveBeenCalledTimes(1);
    req.emit('error', new Error('disconnected'));
    expect(await receipt).toEqual({ kind: 'NOT_CALLED' });
    complete(true);
    await Promise.resolve();
    expect(req.end).not.toHaveBeenCalled();
    expect(onWrite).not.toHaveBeenCalled();
  }
  const attempts = (request as jest.Mock).mock.calls.length;
  expect(await sender.send(message, 'user', 'token')).toEqual({ kind: 'NOT_CALLED' });
  expect(request).toHaveBeenCalledTimes(attempts);
});
it.each([
  'drop',
  'hang',
  'bad',
  '{"errcode":0,"errcode":43101,"errmsg":"x"}',
  '{"errcode":0}',
  'x'.repeat(17000),
  'redirect',
])('keeps broken or ambiguous responses unknown %#', async (raw) => {
  response = raw;
  if (raw === 'redirect') status = 302;
  expect(await new WechatSender(300).send(message, 'user', 'token')).toEqual({ kind: 'UNKNOWN' });
  expect(calls).toBe(1);
});
it('opens the send circuit after five outages and probes only on a new call', async () => {
  let now = 0;
  const timer = jest.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const sender = new WechatSender(1000);
    response = 'drop';
    const send = () => sender.send(message, 'user', 'token');
    for (let i = 0; i < 5; i++) expect(await send()).toEqual({ kind: 'UNKNOWN' });
    expect(await send()).toEqual({ kind: 'NOT_CALLED' });
    expect(calls).toBe(5);
    now = 30001;
    response = '{"errcode":0,"errmsg":"ok"}';
    const onWrite = jest.fn();
    const cancelled = await sender.send(message, 'user', 'token', {
      beforeWrite: async () => false,
      onWrite,
    });
    expect(cancelled).toEqual({ kind: 'NOT_CALLED', deferred: true });
    expect(onWrite).not.toHaveBeenCalled();
    expect(calls).toBe(5);
    const probe = send();
    expect(await send()).toEqual({ kind: 'NOT_CALLED' });
    expect(await probe).toEqual({ kind: 'RECEIPT', code: 0 });
    expect(calls).toBe(6);
  } finally {
    timer.mockRestore();
  }
});

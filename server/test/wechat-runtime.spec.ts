import { DependencyCircuit, WechatRuntime } from '../src/modules/notifications/wechat-runtime';
import { WechatIamError } from '../src/modules/notifications/wechat-iam';

function fixture() {
  let now = 0;
  const token = { app_id: 'example', token_version: 'v1', access_token: 'private', expires_in: 10 };
  const iam = {
    accessToken: jest.fn(async (_version?: string) => token),
    resolveRecipients: jest.fn(async () => new Map()),
    verifyConsent: jest.fn(async () => ({ membership_id: 'm', status: 'UNAVAILABLE' as const })),
  };
  const runtime = new WechatRuntime({ appId: token.app_id, clientId: 'client' }, iam, () => now);
  return {
    runtime,
    token,
    iam,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

it('preserves the failure streak and releases only the probe slot on cancellation', () => {
  let now = 0;
  const circuit = new DependencyCircuit(() => now);
  for (let i = 0; i < 4; i++) circuit.enter()(true);
  circuit.enter()('cancelled');
  circuit.enter()(true);
  expect(() => circuit.enter()).toThrow('UNAVAILABLE');
  now = 30000;
  circuit.enter()('cancelled');
  const probe = circuit.enter();
  expect(() => circuit.enter()).toThrow('UNAVAILABLE');
  probe(true);
  now = 59999;
  expect(() => circuit.enter()).toThrow('UNAVAILABLE');
  now = 60000;
  circuit.enter()(false);
  const first = circuit.enter();
  const second = circuit.enter();
  first(false);
  second(false);
});

it('coalesces requests, refreshes early and ignores stale rejections', async () => {
  const { runtime, iam, token, advance } = fixture();
  const [a, b] = await Promise.all([runtime.credential(), runtime.credential()]);
  expect(a).toBe(b);
  expect(iam.accessToken).toHaveBeenCalledTimes(1);
  advance(5000);
  expect(runtime.current(a)).toBe(false);
  await runtime.credential();
  runtime.reject(a.version);
  await expect(runtime.credential()).rejects.toThrow('UNAVAILABLE');
  iam.accessToken.mockResolvedValue({ ...token, token_version: 'v2', expires_in: 7200 });
  const fresh = await runtime.credential();
  expect(iam.accessToken).toHaveBeenLastCalledWith('v1');
  runtime.reject(a.version);
  expect(await runtime.credential()).toBe(fresh);
  advance(60000);
  expect(runtime.current(fresh)).toBe(false);
  await runtime.credential();
  expect(iam.accessToken).toHaveBeenLastCalledWith(undefined);
  runtime.close();
  await expect(runtime.credential()).rejects.toThrow('UNAVAILABLE');
});

it('rejects expiry during transport, mismatched apps and responses after shutdown', async () => {
  const { runtime, iam, token, advance } = fixture();
  iam.accessToken.mockImplementationOnce(async () => {
    advance(6000);
    return token;
  });
  await expect(runtime.credential()).rejects.toThrow('UNAVAILABLE');
  iam.accessToken.mockResolvedValueOnce({ ...token, app_id: 'other' });
  await expect(runtime.credential()).rejects.toThrow('CONFIGURATION');
  const pending = runtime.credential();
  runtime.close();
  await expect(pending).rejects.toThrow('UNAVAILABLE');
});

it('isolates app and operation, serializes half-open probes, reopens on failure', async () => {
  const { runtime, iam, advance } = fixture();
  iam.resolveRecipients.mockRejectedValue(new Error('private'));
  const call = () => runtime.resolveRecipients(['m']);
  for (let i = 0; i < 5; i++) await expect(call()).rejects.toThrow('UNAVAILABLE');
  await expect(runtime.verifyConsent('m', 'ref')).rejects.toMatchObject({ retryAfter: 30 });
  expect(await runtime.credential()).toBeDefined();
  expect(await fixture().runtime.resolveRecipients(['m'])).toBeDefined();
  advance(30000);
  await Promise.allSettled([call(), call()]);
  expect(iam.resolveRecipients).toHaveBeenCalledTimes(6);
  await expect(call()).rejects.toMatchObject({ retryAfter: 30 });
  advance(30000);
  iam.resolveRecipients.mockResolvedValue(new Map());
  await call();
  await call();
  expect(iam.resolveRecipients).toHaveBeenCalledTimes(8);
});

it('honors rate limits and excludes business refusals from fault counts', async () => {
  const { runtime, iam, advance } = fixture();
  iam.resolveRecipients.mockRejectedValue(new WechatIamError('PRODUCT_NOT_SUBSCRIBED'));
  for (let i = 0; i < 6; i++)
    await expect(runtime.resolveRecipients(['m'])).rejects.toThrow('PRODUCT_NOT_SUBSCRIBED');
  iam.resolveRecipients.mockRejectedValueOnce(new WechatIamError('RATE_LIMITED', 9));
  await expect(runtime.resolveRecipients(['m'])).rejects.toThrow('RATE_LIMITED');
  await expect(runtime.verifyConsent('m', 'ref')).rejects.toMatchObject({ retryAfter: 9 });
  advance(9000);
  expect((await runtime.verifyConsent('m', 'ref')).status).toBe('UNAVAILABLE');
});

it('retains the newer local refusal when an older pending retry resumes', async () => {
  const { runtime, iam, token } = fixture();
  try {
    await runtime.credential();
    runtime.reject('v1');
    iam.accessToken.mockImplementation(async (version) => ({
      ...token,
      token_version: version === 'v2' ? 'v3' : 'v2',
    }));
    const replacement = await runtime.credential('v1');
    expect(replacement.version).toBe('v2');
    runtime.reject(replacement.version);
    const retry = await runtime.credential('v1');
    expect(iam.accessToken).toHaveBeenLastCalledWith('v2');
    expect(retry.version).toBe('v3');
    expect(runtime.current(replacement)).toBe(false);
  } finally {
    runtime.close();
  }
});

it('advances an older local rejection when IAM confirms the pending version is current', async () => {
  const { runtime, iam, token } = fixture();
  try {
    await runtime.credential();
    runtime.reject('v1');
    iam.accessToken.mockImplementation(async (version) => ({
      ...token,
      token_version: version === 'v2' ? 'v3' : 'v2',
    }));
    await expect(runtime.credential('v2')).rejects.toThrow('UNAVAILABLE');
    expect(iam.accessToken).toHaveBeenLastCalledWith('v1');
    const retry = await runtime.credential('v2');
    expect(iam.accessToken).toHaveBeenLastCalledWith('v2');
    expect(retry.version).toBe('v3');
    expect(runtime.current(retry)).toBe(true);
  } finally {
    runtime.close();
  }
});

it('never replaces a concurrent rejection with a late IAM result', async () => {
  const { runtime, iam, token } = fixture();
  try {
    runtime.reject('v1');
    iam.accessToken.mockImplementationOnce(async () => {
      runtime.reject('v3');
      return { ...token, token_version: 'v2' };
    });
    await expect(runtime.credential('v2')).rejects.toThrow('UNAVAILABLE');
    iam.accessToken.mockResolvedValueOnce({ ...token, token_version: 'v4' });
    expect((await runtime.credential('v2')).version).toBe('v4');
    expect(iam.accessToken).toHaveBeenLastCalledWith('v3');
  } finally {
    runtime.close();
  }
});

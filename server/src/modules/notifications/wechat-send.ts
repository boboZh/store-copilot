import { request } from 'node:https';
import { TLSSocket } from 'node:tls';
import { shanghaiTime } from '../../common/time/shanghai';
import { iamId, parseWire } from '../../infra/base-platform/wire';
import type { Outcome } from './delivery';
import type { Template } from './scenes';
import { DependencyCircuit } from './wechat-runtime';

const labels = {
  FOOD_SAFETY_DISPATCH: { summary: '食安红线任务，请及时处理', status: '待处理' },
  VERIFY_PENDING: { summary: '整改已提交，请验收', status: '待验收' },
  OVERDUE_ALERT: { summary: '待办已超期，请跟进', status: '已超期' },
};

// Never interpolate user-authored task titles, descriptions or external links.
export function renderMessage(
  item: Template,
  event: { tenantId: string; bizId: string },
  times: { deadline?: Date | null; submitted?: Date } = {},
) {
  if (!iamId.safeParse(event.tenantId).success || !iamId.safeParse(event.bizId).success) return;
  const data: Record<string, { value: string }> = {};
  for (const { key, source } of item.fields) {
    let value: string;
    if (source === 'summary' || source === 'status') {
      value = labels[item.scene][source];
      if (source === 'status' ? !/^\p{Script=Han}{1,5}$/u.test(value) : [...value].length > 20)
        return;
    } else {
      const time = times[source];
      if (!time || !Number.isFinite(+time)) return;
      value = shanghaiTime(time).slice(0, 16).replace('T', ' ');
    }
    data[key] = { value };
  }
  return {
    template_id: item.template_id,
    page: 'pages/todo/detail?id=' + event.bizId + '&tenant=' + event.tenantId,
    data,
    miniprogram_state: item.environment,
    lang: 'zh_CN',
  };
}
export type Rendered = NonNullable<ReturnType<typeof renderMessage>>;

const unknown: Outcome = { kind: 'UNKNOWN' };
const notCalled: Outcome = { kind: 'NOT_CALLED' };
const deferred = { kind: 'NOT_CALLED', deferred: true } as const;
type SendOutcome = Outcome | typeof deferred;

interface WriteGuard {
  beforeWrite(): Promise<boolean>;
  onWrite(): void;
}

export class WechatSender {
  private readonly circuit = new DependencyCircuit();
  constructor(private readonly timeoutMs: number) {}

  async send(
    message: Rendered,
    openid: string,
    token: string,
    guard?: WriteGuard,
  ): Promise<SendOutcome> {
    if (!openid.trim() || !token.trim()) return notCalled;
    let finish;
    try {
      finish = this.circuit.enter();
    } catch {
      return notCalled;
    }
    const outcome = await this.post(message, openid, token, guard).catch(() => unknown);
    if (outcome === deferred) finish('cancelled');
    else finish(outcome.kind !== 'RECEIPT' || outcome.code === -1);
    return outcome;
  }

  private post(
    message: Rendered,
    openid: string,
    token: string,
    guard?: WriteGuard,
  ): Promise<SendOutcome> {
    return new Promise((resolve) => {
      // No redirect, shared proxy, transport retries or propagation of native errors.
      const body = JSON.stringify({ ...message, touser: openid });
      const signal = AbortSignal.timeout(this.timeoutMs);
      let failure: SendOutcome = notCalled;
      let cancelled = false;
      const req = request(
        {
          hostname: 'api.weixin.qq.com',
          protocol: 'https:',
          method: 'POST',
          agent: false,
          path: '/cgi-bin/message/subscribe/send?access_token=' + encodeURIComponent(token),
          headers: { 'Content-Type': 'application/json' },
          signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('error', () => resolve(unknown));
          res.on('aborted', () => resolve(unknown));
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > 16384) res.destroy(new Error('回复过长'));
            else chunks.push(chunk);
          });
          res.on('end', () => {
            if (!res.complete || res.statusCode !== 200) return resolve(unknown);
            try {
              const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
              const response = parseWire(raw) as { errcode?: number; errmsg?: string };
              const code = response.errcode;
              if (
                typeof code === 'number' &&
                Number.isSafeInteger(code) &&
                typeof response.errmsg === 'string'
              )
                return resolve({ kind: 'RECEIPT', code });
            } catch {
              /* Damaged response. Never retry. */
            }
            resolve(unknown);
          });
        },
      );
      req.on('error', () => {
        cancelled = true;
        resolve(failure);
      });
      // With agent: false every TLS socket is new. Keep the POST out of its
      // write queue until the handshake succeeds, even after TCP connects.
      req.once('socket', (socket) => {
        const stopped = () => cancelled || signal.aborted || req.destroyed || socket.destroyed;
        const write = async () => {
          if (stopped()) return resolve(notCalled);
          if (guard) {
            const allowed = await guard.beforeWrite();
            // Transport failure takes precedence over a concurrent loss of eligibility.
            if (stopped()) {
              resolve(notCalled);
              req.destroy();
              return;
            }
            if (!allowed) {
              resolve(deferred);
              req.destroy();
              return;
            }
          }
          failure = unknown;
          try {
            req.end(body);
          } finally {
            guard?.onWrite();
          }
        };
        const connected = () => {
          void write().catch(() => {
            resolve(failure);
            req.destroy();
          });
        };
        if (socket instanceof TLSSocket) socket.once('secureConnect', connected);
        else if (socket.connecting) socket.once('connect', connected);
        else connected();
      });
    });
  }
}

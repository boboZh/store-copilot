import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { RedisService } from '../../infra/redis/redis.service';
import type { Outcome } from '../../infra/redis/model-health';
import type { AiRuntime } from './ai-processor';

type Slot = 'primary' | 'backup';
type Channel = { id: string; provider: string; model: string; url: string; secret: string };
type Generate = Parameters<AiRuntime['generate']>;
const count = z.number().int().nonnegative().safe();
const usage = z.object({
  prompt_tokens: count,
  completion_tokens: count,
  total_tokens: count.optional(),
});
const completion = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.literal('stop'),
        message: z.object({ content: z.string().trim().min(1) }),
      }),
    )
    .length(1),
});

export class RouteUnavailable extends Error {
  constructor(readonly retryable: boolean) {
    super('模型暂不可用');
  }
}

@Injectable()
export class LlmRouterService {
  private readonly log = new Logger(LlmRouterService.name);
  private readonly channels: Record<Slot, Channel | null>;
  private readonly samples = new Map<string, number[]>();

  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
  ) {
    this.channels = { primary: this.channel('primary'), backup: this.channel('backup') };
  }

  private channel(slot: Slot): Channel | null {
    const get = (name: string) => this.config.get<string>(name)?.trim();
    const backup = slot === 'backup';
    const model = backup
      ? get('TEXT_MODEL_FALLBACK_1') || get('TEXT_MODEL_FALLBACK')
      : get('TEXT_MODEL_MAJOR');
    const base = get('TEXT_BASE_URL');
    const override = backup && get('TEXT_BACKUP_BASE_URL');
    // Never forward the primary credential to a separately configured endpoint.
    const secret = (backup && get('TEXT_BACKUP_API_KEY')) || (!override && get('TEXT_API_KEY'));
    if (!secret || !model || !/^[\w./:-]+$/.test(model)) return null;
    try {
      const endpoint = new URL(override || base || '');
      if (
        endpoint.protocol !== 'https:' ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash ||
        endpoint.href.includes(secret) ||
        model.includes(secret)
      )
        return null;
      const url = endpoint.href.replace(/\/+$/, '') + '/chat/completions';
      const provider = endpoint.host;
      const id = createHash('sha256')
        .update(JSON.stringify([provider, model, secret]))
        .digest('hex');
      return { id, provider, model, url, secret };
    } catch {
      return null;
    }
  }

  async generate(
    request: Generate[0],
    validate: Generate[1],
    deadline = Infinity,
    beforeCall?: Generate[2],
  ) {
    const health = this.redis.modelHealth;
    const preferred =
      (await health.preferred()) ?? this.config.get<Slot>('TEXT_PREFERRED', 'primary');
    const order: Slot[] = preferred === 'backup' ? ['backup', 'primary'] : ['primary', 'backup'];
    let retryable = false;
    const seen = new Set<string>();
    for (const slot of order) {
      if (Date.now() >= deadline) break;
      const channel = this.channels[slot];
      if (!channel) {
        this.log.warn({ event: 'llm_config_missing', slot });
        continue;
      }
      if (seen.has(channel.id)) continue;
      seen.add(channel.id);
      await beforeCall?.();
      const permit = await health.acquire(channel.id);
      if (!permit) continue;
      const budget = Math.min(10_000, deadline - Date.now());
      if (budget <= 0) {
        await health.record(channel.id, permit, 'neutral');
        break;
      }
      const call = await this.invoke(channel, request, validate, budget);
      // An observation failure must not discard validated output or bypass the
      // next channel's independent admission check. Probe leases expire in Redis.
      const change = await health.record(channel.id, permit, call.outcome).catch(() => {
        this.log.warn({ event: 'llm_health_write_failed', slot });
      });
      if (change === 'opened' || change === 'closed') {
        this.log.warn({
          event: 'llm_circuit',
          provider: channel.provider,
          model: channel.model,
          change,
        });
      }
      if (call.result) return call.result;
      if (call.outcome === 'failure') retryable = true;
    }
    throw new RouteUnavailable(retryable && Date.now() < deadline);
  }

  private async invoke(
    channel: Channel,
    request: Generate[0],
    validate: Generate[1],
    budget: number,
  ) {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    let reason = 'network';
    let tokens: z.infer<typeof usage> | undefined;
    let outcome: Outcome = 'failure';
    try {
      const response = await fetch(channel.url, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { Authorization: 'Bearer ' + channel.secret, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...request, model: channel.model, stream: false }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        reason = 'http_' + response.status;
        if (response.status < 500 && ![408, 429].includes(response.status)) outcome = 'neutral';
        return { outcome };
      }
      reason = 'invalid_output';
      const raw = await response.json();
      const parsedUsage = usage.safeParse(raw?.usage);
      if (parsedUsage.success) tokens = parsedUsage.data;
      const text = completion.parse(raw).choices[0].message.content;
      const result = validate(text);
      if (Date.now() - started >= budget) throw new Error('timeout');
      reason = 'ok';
      outcome = 'success';
      return { outcome, result };
    } catch {
      if (controller.signal.aborted || Date.now() - started >= budget) {
        reason = 'timeout';
        // A batch running out of time is not a provider outage.
        if (budget < 10_000) outcome = 'neutral';
      }
      return { outcome };
    } finally {
      clearTimeout(timer);
      const latency = Date.now() - started;
      const history = this.samples.get(channel.id) ?? [];
      history.push(latency);
      if (history.length > 100) history.shift();
      this.samples.set(channel.id, history);
      const p95 = [...history].sort((a, b) => a - b)[Math.ceil(history.length * 0.95) - 1];
      this.log.log({
        event: 'llm_call',
        provider: channel.provider,
        model: channel.model,
        latency_ms: latency,
        tokens: tokens
          ? (tokens.total_tokens ?? tokens.prompt_tokens + tokens.completion_tokens)
          : null,
        input_tokens: tokens?.prompt_tokens ?? null,
        output_tokens: tokens?.completion_tokens ?? null,
        parse_success: outcome === 'success',
        reason,
        p95_ms: p95,
        p95_over_target: p95 > 8000,
      });
    }
  }
}

import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { clearSocketTimeoutOnClose } from '../redis/socket-timeout';
import { parseWire } from './wire';
import { AuthStateQuery } from './base-platform.client';

@Injectable()
export class IamCache implements OnModuleDestroy {
  private readonly client?: Redis;

  constructor(config: ConfigService) {
    const url = config.get<string>('IAM_REDIS_URL');
    if (!url) return;
    const timeoutMs = config.getOrThrow<number>('IAM_TIMEOUT_MS');
    // Dedicated ACL user. Never use the business connection or its key prefix.
    this.client = new Redis(url, {
      lazyConnect: true,
      enableReadyCheck: false,
      maxRetriesPerRequest: 0,
      autoResendUnfulfilledCommands: false,
      commandTimeout: timeoutMs,
      connectTimeout: timeoutMs,
      // A command timeout alone leaves sent MGETs queued on a silent socket.
      socketTimeout: timeoutMs,
    });
    clearSocketTimeoutOnClose(this.client);
    this.client.on('error', () => {
      /* Read failures trigger authoritative recovery. */
    });
  }

  async read(
    { accountId, tenantId, membershipId, productCode, sid }: AuthStateQuery,
    productId?: string,
  ): Promise<unknown[]> {
    if (!this.client) return [];
    const values = await this.client.mget(
      'iam:account:ver:' + accountId,
      'iam:tenant:' + tenantId,
      'iam:membership:' + accountId + ':' + tenantId + ':' + membershipId,
      'iam:entitlement:' + tenantId + ':' + productCode,
      'iam:session:state:' + sid,
      ...(productId
        ? [
            'iam:org:authz:' + tenantId,
            'iam:authz:' + tenantId + ':' + membershipId + ':' + productId,
          ]
        : []),
    );
    return values.map((raw) => {
      try {
        if (raw === 'BLOCKED') return { status: 'BLOCKED' };
        return raw ? parseWire(raw) : null;
      } catch {
        return null;
      }
    });
  }

  onModuleDestroy() {
    this.client?.disconnect();
  }
}

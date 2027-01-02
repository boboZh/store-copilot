import { sessionRef } from '../auth/role-session';
import { storeSet } from '../../infra/prisma/v2-scope';
import { Injectable } from '@nestjs/common';
import { RuntimeV2, fail } from '../../infra/base-platform/runtime-v2';
import { V2Request, V2Response } from '../../infra/base-platform/platform-v2';
import { V2Identity } from '../auth/iam.service';
import { live, V2SessionStore } from '../auth/v2-session-store';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

// 仅核对发布目录中的客户端和资格标志。任职是否有权始终由 IAM 裁决。
const catalog = z
  .object({
    permissions: z.array(
      z.object({
        permission_code: z.string(),
        qualification: z.boolean(),
        clients: z.array(z.string()),
      }),
    ),
  })
  .parse(
    JSON.parse(readFileSync(join(__dirname, '../../../prisma/platform-v2-catalog.json'), 'utf8')),
  );
const operations = new Map(catalog.permissions.map((op) => [op.permission_code, op]));

export function versioned(id: V2Identity) {
  return {
    subject: {
      account_id: id.sub,
      client_id: id.client_id,
      sid: id.sid,
      membership_id: id.membership_id,
    },
    authz_version: id.authz_version,
    org_authz_version: id.org_authz_version,
  };
}
export function current(
  id: V2Identity,
  answer: { org_authz_version: number; authz_version?: number },
) {
  live(id);
  if (answer.authz_version !== undefined && answer.authz_version !== id.authz_version)
    fail('REAUTH_REQUIRED');
  if (answer.org_authz_version !== id.org_authz_version) fail('VERSION_CONFLICT');
}
export type Context = V2Request<'checkAccess'>['context'];
type Purpose = V2Request<'checkAccess'>['purpose'];

export function interactive(id: V2Identity, code: string) {
  const op = operations.get(code);
  return op && !op.qualification && op.clients.some((client) => client === id.client_type);
}

@Injectable()
export class V2AuthorizationService {
  constructor(
    private readonly iam: RuntimeV2,
    private readonly sessions: V2SessionStore,
  ) {}
  async actions(
    id: V2Identity,
    context: Context,
    input: V2Request<'checkMyActions'>,
  ): Promise<V2Response<'checkMyActions'>> {
    const targets = input.store_ids ?? (context.view.kind === 'STORE' ? [context.view.id] : []);
    const result = await this.iam.call(id.tenant_id, 'checkAccess', {
      ...versioned(id),
      context,
      operations: input.operations,
      store_ids: targets,
      purpose: input.purpose ?? 'OPEN',
    });
    current(id, result);
    const indexed = new Map(result.operation_results.map((item) => [item.operation, item]));
    if (indexed.size !== input.operations.length) fail('AUTH_STATE_UNAVAILABLE');
    const operation_results = input.operations.map((operation) => {
      const item = indexed.get(operation);
      if (!item || (item.allowed && !interactive(id, operation))) fail('AUTH_STATE_UNAVAILABLE');
      return item;
    });
    if (result.allowed !== operation_results.every((r) => r.allowed))
      fail('AUTH_STATE_UNAVAILABLE');
    return {
      operation_results,
      available_actions: operation_results.filter((r) => r.allowed).map((r) => r.operation),
    };
  }

  async scope(id: V2Identity, context: Context, operation: string, purpose: Purpose) {
    if (!interactive(id, operation)) fail('ACCESS_DENIED');
    const request = { ...versioned(id), context, operation, purpose };
    const result = await this.iam.call(id.tenant_id, 'resolveScope', request);
    current(id, result);
    if (!result.allowed) fail('SCOPE_DENIED');
    const expected = { ref: sessionRef(id.sid), version: context.context_version };
    const row = await this.sessions.read(id, expected);
    const view = context.view;
    if (
      row.role_id !== context.role_id ||
      row.grant_id !== context.grant_id ||
      row.view_kind !== view.kind ||
      row.node_id !== (view.kind === 'TENANT' ? null : view.id)
    )
      fail('ROLE_CONTEXT_CHANGED');
    const version = await this.sessions.replicaVersion(id.tenant_id);
    if (version !== BigInt(id.org_authz_version)) fail('AUTH_STATE_UNAVAILABLE');
    let filtered: string[] | undefined;
    if (result.mode === 'FILTER_REQUIRED') {
      // 只有超过 200 家离散授权店才使用分批过滤。先处理完整集合，再交业务分页。
      filtered = [];
      const ids = await this.sessions.replicaIds(id.tenant_id);
      for (let offset = 0; offset < ids.length; offset += 200) {
        const store_ids = ids.slice(offset, offset + 200);
        const batch = await this.iam.call(id.tenant_id, 'filterStores', { ...request, store_ids });
        current(id, batch);
        if (
          batch.restriction !== result.restriction ||
          batch.included.some((key) => !store_ids.includes(key))
        )
          fail('AUTH_STATE_UNAVAILABLE');
        filtered.push(...batch.included);
      }
      await this.sessions.read(id, expected);
      if ((await this.sessions.replicaVersion(id.tenant_id)) !== version)
        fail('AUTH_STATE_UNAVAILABLE');
    }
    return storeSet(id.tenant_id, result, purpose, filtered);
  }
}

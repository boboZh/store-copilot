import { entry, identity } from './identity-entry';
import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { requestContext } from '../../common/context/request-context';
import { iamId } from '../../infra/base-platform/wire';
import { ProtectedTransactions } from '../organization/write-transaction';
import { changed, denied } from './authorization-errors';
import { Operation, operations } from './catalog';

import { WebIdentity } from '../organization/organization-admin';
const probe = Symbol('health');
export const PublicProbe = (): MethodDecorator => SetMetadata(entry, probe);
export const RequireOperation = (operation: Operation): MethodDecorator =>
  SetMetadata(entry, operation);

type FieldActions = Record<string, Operation>;
export const RequireFieldOperation = (fields: FieldActions): MethodDecorator =>
  SetMetadata(entry, fields);

// Before DTO validation these IDs describe the attempted operation only.
function entryTarget(action: Operation, pathId: string | undefined, body: unknown) {
  if (pathId || !body || typeof body !== 'object') return { id: pathId };
  const fields = body as Record<string, unknown>;
  if (action === 'grant.create') {
    return {
      id: iamId.safeParse(fields.role_id).data,
      membershipId: iamId.safeParse(fields.membership_id).data,
    };
  }
  if (action === 'store.create') return { id: iamId.safeParse(fields.region_id).data };
  if (action === 'tag.create') return { id: iamId.safeParse(fields.category_id).data };
  if (action === 'region.create')
    return {
      id:
        fields.parent_id === null
          ? requestContext.requireTenant()
          : iamId.safeParse(fields.parent_id).data,
    };
  if (action === 'role.create' || action === 'rule.update')
    return { id: requestContext.requireTenant() };
  return { id: undefined };
}

@Injectable()
export class OperationGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly transactions: ProtectedTransactions,
    private readonly web: WebIdentity,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') denied();
    const declaration = this.reflector.get<
      Operation | FieldActions | typeof probe | typeof identity | undefined
    >(entry, context.getHandler());
    if (declaration === probe) return true;
    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const response = http.getResponse<FastifyReply>();
    response.header('Cache-Control', 'no-store');
    if (declaration === identity) return true;
    if (!declaration || (typeof declaration !== 'object' && !operations.has(declaration))) denied();
    if (!requestContext.hasSubject()) await this.web.bind(context);
    const actor = requestContext.requireSubject();
    const ref = request.headers['x-session-ref'];
    const version = request.headers['x-context-version'];
    if (typeof ref !== 'string' || !/^[a-f0-9]{64}$/.test(ref) || ref !== actor.sessionRef)
      changed('SESSION_CHANGED');
    if (
      typeof version !== 'string' ||
      !/^[0-9]+$/.test(version) ||
      version !== actor.contextVersion.toString()
    )
      changed();
    const params = request.params as { id?: string } | undefined;
    const actions =
      typeof declaration === 'object'
        ? Object.entries(declaration)
            .filter(([field]) => Object.prototype.hasOwnProperty.call(request.body ?? {}, field))
            .map(([, op]) => op)
        : [declaration];
    if (!actions.length) throw new BadRequestException('缺少需要修改的字段');
    for (const action of new Set(actions)) {
      if (!operations.has(action)) denied();
      const target = entryTarget(action, params?.id, request.body);
      await this.transactions.checkEntry(action, request.method, target.id, target.membershipId);
    }
    response.header('X-Session-Ref', ref);
    response.header('X-Context-Version', version);
    return true;
  }
}

import { entry, identity } from './identity-entry';
import {
  BadRequestException,
  UnauthorizedException,
  CanActivate,
  ExecutionContext,
  Injectable,
  HttpException,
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

type OperationSelector = (request: FastifyRequest) => Operation;
export const RequireSelectedOperation = (select: OperationSelector): MethodDecorator =>
  SetMetadata(entry, select);

export const RequireAnyRead = (...operations: Operation[]): MethodDecorator =>
  SetMetadata(entry, operations);
// Shared write endpoints resolve the exact operation again against the locked record.
class WriteAlternatives {
  constructor(readonly codes: Operation[]) {}
}
export const RequireAnyWrite = (...codes: Operation[]): MethodDecorator =>
  SetMetadata(entry, new WriteAlternatives(codes));
export const RequireContext = (): MethodDecorator => SetMetadata(entry, contextOnly);
const contextOnly = Symbol('contextOnly');
const miniSubject = Symbol('miniSubject');
export const RequireMiniSubject = (): MethodDecorator => SetMetadata(entry, miniSubject);
type FieldActions = Record<string, Operation>;
export const RequireFieldOperation = (fields: FieldActions): MethodDecorator =>
  SetMetadata(entry, fields);

// Before DTO validation these IDs describe the attempted operation only.
function entryTarget(action: Operation, pathId: string | undefined, body: unknown, route: string) {
  if (pathId || !body || typeof body !== 'object') return { id: pathId };
  const fields = body as Record<string, unknown>;
  if (action === 'departure.start') {
    return { membershipId: iamId.safeParse(fields.membership_id).data };
  }
  if (action === 'handover.submit') {
    if (route.endsWith('/work/handover')) {
      return {
        id: iamId.safeParse(fields.storeId).data,
        membershipId: iamId.safeParse(fields.targetMembershipId).data,
      };
    }
    return { membershipId: iamId.safeParse(fields.target_membership_id).data };
  }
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
    const metadata = this.reflector.get<
      | Operation
      | Operation[]
      | WriteAlternatives
      | typeof contextOnly
      | typeof miniSubject
      | FieldActions
      | OperationSelector
      | typeof probe
      | typeof identity
      | undefined
    >(entry, context.getHandler());
    if (metadata === probe) return true;
    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const response = http.getResponse<FastifyReply>();
    response.header('Cache-Control', 'no-store');
    if (metadata === identity) return true;
    // Invalid static route declarations fail closed even before binding a subject.
    if (!metadata || (typeof metadata === 'string' && !operations.has(metadata))) denied();
    if (metadata === contextOnly) {
      if (request.method !== 'GET') denied();
      const expected = await this.web.bindProduct(context);
      response.header('X-Session-Ref', expected.ref);
      response.header('X-Context-Version', expected.version);
      return true;
    }
    if (!requestContext.hasSubject()) {
      if (metadata === miniSubject && !request.headers.authorization)
        throw new UnauthorizedException();
      await this.web.bind(context);
    }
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
    response.header('X-Session-Ref', ref);
    response.header('X-Context-Version', version);

    if (metadata === miniSubject) {
      if (request.method !== 'POST' || actor.clientType !== 'WECHAT_MINI') denied();
      return true;
    }
    const declaration = typeof metadata === 'function' ? metadata(request) : metadata;
    if (!declaration) denied();
    if (Array.isArray(declaration) || declaration instanceof WriteAlternatives) {
      const write = declaration instanceof WriteAlternatives;
      if (request.method !== (write ? 'POST' : 'GET')) denied();
      for (const op of write ? declaration.codes : declaration) {
        try {
          await this.transactions.checkEntry(op, request.method);
          return true;
        } catch (error) {
          if (!(error instanceof HttpException && error.getStatus() === 403)) throw error;
        }
      }
      denied();
    }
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
      const target = entryTarget(action, params?.id, request.body, request.routeOptions?.url ?? '');
      await this.transactions.checkEntry(action, request.method, target.id, target.membershipId);
    }
    return true;
  }
}

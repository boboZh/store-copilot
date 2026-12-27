import { entry, identity } from './identity-entry';
import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { requestContext } from '../../common/context/request-context';
import { ProtectedTransactions } from '../organization/write-transaction';
import { changed, denied } from './authorization-errors';
import { Operation, operations } from './catalog';

import { WebIdentity } from '../organization/organization-admin';
const probe = Symbol('health');
export const PublicProbe = (): MethodDecorator => SetMetadata(entry, probe);
export const RequireOperation = (operation: Operation): MethodDecorator =>
  SetMetadata(entry, operation);

@Injectable()
export class OperationGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly transactions: ProtectedTransactions,
    private readonly web: WebIdentity,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') denied();
    const declaration = this.reflector.get<Operation | typeof probe | typeof identity | undefined>(
      entry,
      context.getHandler(),
    );
    if (declaration === probe) return true;
    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const response = http.getResponse<FastifyReply>();
    response.header('Cache-Control', 'no-store');
    if (declaration === identity) return true;
    if (!declaration || !operations.has(declaration)) denied();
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
    await this.transactions.checkEntry(declaration, request.method, params?.id);
    response.header('X-Session-Ref', ref);
    response.header('X-Context-Version', version);
    return true;
  }
}

import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { iamId } from '../../infra/base-platform/wire';
import { RequireOperation, RequireFieldOperation } from '../permissions/operation.guard';
import {
  delegationInput,
  filterInput,
  patchInput,
  permissionInput,
  roleInput,
  validated,
} from './inputs';
import { RolesService } from './roles.service';

function check(req: FastifyRequest) {
  if (
    Object.keys(req.query ?? {}).length ||
    (['DELETE', 'GET'].includes(req.method) && req.body !== undefined)
  )
    throw new BadRequestException();
}
function id(req: FastifyRequest) {
  check(req);
  return validated(iamId, (req.params as { id: string }).id);
}
function match(req: FastifyRequest) {
  const value = req.headers['if-match'];
  return typeof value === 'string' ? value : undefined;
}
function key(req: FastifyRequest) {
  return validated(iamId, req.headers['idempotency-key']);
}

@Controller()
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  @Get('permissions')
  @RequireOperation('role.read')
  catalog(@Req() req: FastifyRequest) {
    check(req);
    return this.roles.catalog();
  }
  @Get('roles')
  @RequireOperation('role.read')
  list(@Req() req: FastifyRequest) {
    return this.roles.list(validated(filterInput, req.query));
  }
  @Get('roles/:id')
  @RequireOperation('role.read')
  detail(@Req() req: FastifyRequest) {
    return this.roles.detail(id(req));
  }
  @Post('roles')
  @HttpCode(200)
  @RequireOperation('role.create')
  create(@Req() req: FastifyRequest) {
    check(req);
    return this.roles.create(validated(roleInput, req.body), key(req));
  }
  @Post('roles/:id/copy')
  @HttpCode(200)
  @RequireOperation('role.copy')
  copy(@Req() req: FastifyRequest) {
    return this.roles.create(validated(roleInput, req.body), key(req), id(req), match(req));
  }
  @Patch('roles/:id')
  @RequireFieldOperation({ name: 'role.update', status: 'role.disable' })
  patch(@Req() req: FastifyRequest) {
    return this.roles.change(id(req), match(req), validated(patchInput, req.body));
  }
  @Delete('roles/:id')
  @RequireOperation('role.delete')
  remove(@Req() req: FastifyRequest) {
    return this.roles.change(id(req), match(req), { remove: true });
  }
  @Put('roles/:id/permissions')
  @RequireOperation('role.permissions.update')
  permissions(@Req() req: FastifyRequest) {
    return this.roles.change(id(req), match(req), validated(permissionInput, req.body));
  }
  @Put('roles/:id/delegation')
  @RequireOperation('delegation.update')
  delegate(@Req() req: FastifyRequest) {
    return this.roles.delegate(id(req), match(req), validated(delegationInput, req.body));
  }
}

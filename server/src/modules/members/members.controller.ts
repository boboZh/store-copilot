import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { grantCreate, grantQuery, grantUpdate, parse, uuid } from '../organization/inputs';
import { RequireOperation } from '../permissions/operation.guard';
import { MembersService } from './members.service';

function target(req: FastifyRequest) {
  if (Object.keys(req.query ?? {}).length || (req.method === 'DELETE' && req.body !== undefined))
    throw new BadRequestException();
  return parse(uuid, (req.params as { id: string }).id);
}
function match(req: FastifyRequest) {
  const value = req.headers['if-match'];
  if (typeof value !== 'string' || !/^"[0-9]+"$/.test(value))
    throw new BadRequestException('需要带引号的 If-Match 版本');
  return value;
}
@Controller()
export class MembersController {
  constructor(private readonly members: MembersService) {}
  @Get('members')
  @RequireOperation('member.read')
  search(@Req() req: FastifyRequest) {
    return this.members.search(req.query);
  }
  @Get('grants')
  @RequireOperation('grant.read')
  list(@Req() req: FastifyRequest) {
    return this.members.list(parse(grantQuery, req.query));
  }
  @Post('grants')
  @HttpCode(200)
  @RequireOperation('grant.create')
  create(@Req() req: FastifyRequest) {
    if (Object.keys(req.query ?? {}).length) throw new BadRequestException();
    return this.members.save({
      op: 'grant.create',
      input: parse(grantCreate, req.body),
      key: parse(uuid, req.headers['idempotency-key']),
    });
  }
  @Put('grants/:id')
  @RequireOperation('grant.update')
  update(@Req() req: FastifyRequest) {
    return this.members.save({
      op: 'grant.update',
      id: target(req),
      ifMatch: match(req),
      input: parse(grantUpdate, req.body),
    });
  }
  @Delete('grants/:id')
  @RequireOperation('grant.revoke')
  revoke(@Req() req: FastifyRequest) {
    return this.members.save({ op: 'grant.revoke', id: target(req), ifMatch: match(req) });
  }
}

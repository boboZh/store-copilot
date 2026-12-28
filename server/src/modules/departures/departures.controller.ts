import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { memberQuery, parse, uuid } from '../organization/inputs';
import { RequireOperation } from '../permissions/operation.guard';
import { DeparturesService } from './departures.service';
const member = z.object({ membership_id: uuid }).strict();
const search = z.union([member, memberQuery]);
const empty = z.object({}).strict();
@Controller('departures')
export class DeparturesController {
  constructor(private readonly service: DeparturesService) {}
  @Get()
  @RequireOperation('departure.preview')
  preview(@Query() input: unknown) {
    const query = parse(search, input);
    return 'membership_id' in query
      ? this.service.preview(query.membership_id)
      : this.service.list(query);
  }
  @Post()
  @HttpCode(200)
  @RequireOperation('departure.start')
  start(@Query() query: unknown, @Body() input: unknown) {
    parse(empty, query);
    return this.service.start(parse(member, input).membership_id);
  }
  @Post(':id/complete')
  @HttpCode(200)
  @RequireOperation('departure.complete')
  complete(
    @Param('id') id: string,
    @Headers('if-match') version: string | undefined,
    @Query() query: unknown,
    @Body() input: unknown,
  ) {
    parse(empty, query);
    if (input !== undefined) parse(empty, input);
    return this.service.complete(parse(uuid, id), version);
  }
}

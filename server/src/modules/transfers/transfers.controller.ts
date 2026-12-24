import { Body, Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { parse } from '../organization/inputs';
import { TransferAdmin } from './transfer-admin';
import {
  handoverBody,
  handoverQuery,
  memberQuery,
  previewQuery,
  submission,
} from './transfer-inputs';
import { TransferPeople } from './transfer-people.service';
import { TransfersService } from './transfers.service';

@Controller()
@ApiBearerAuth()
@UseGuards(TransferAdmin)
export class TransfersController {
  constructor(
    private readonly service: TransfersService,
    private readonly people: TransferPeople,
  ) {}

  @Get('transfers')
  async preview(@Query() query: unknown) {
    const input = parse(previewQuery, query);
    const { ids, version } = await this.service.preview({
      source: input.source_user_id,
      storeId: input.store_id,
      kind: input.kind,
    });
    return { ids, version };
  }

  @Post('transfers')
  @HttpCode(200)
  commit(@Body() body: unknown) {
    const { version, kind, ids, target_user_id } = parse(submission, body);
    return this.service.commit({ version, kind, ids, target: target_user_id });
  }

  @Get('work/members')
  members(@Query() query: unknown) {
    return this.people.members(parse(memberQuery, query));
  }

  @Get('work/handover')
  async handover(@Query() query: unknown) {
    const { ids, version, options } = await this.service.preview(parse(handoverQuery, query), true);
    return { count: ids.length, options, version };
  }

  @Post('work/handover')
  @HttpCode(200)
  submitHandover(@Body() body: unknown) {
    return this.service.commit(parse(handoverBody, body));
  }
}

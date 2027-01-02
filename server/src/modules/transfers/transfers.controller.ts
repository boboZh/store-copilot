import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { z } from 'zod';
import { parse } from '../organization/inputs';
import { RequireOperation } from '../permissions/operation.guard';
import {
  handoverBody,
  handoverQuery,
  memberQuery,
  previewQuery,
  submission,
} from './transfer-inputs';
import { TransferPeople } from './transfer-people.service';
import { TransfersService } from './transfers.service';

const empty = z.object({}).strict();

@Controller()
@ApiBearerAuth()
export class TransfersController {
  constructor(
    private readonly service: TransfersService,
    private readonly people: TransferPeople,
  ) {}

  @RequireOperation('handover.preview')
  @Get('transfers')
  async preview(@Query() query: unknown) {
    const input = parse(previewQuery, query);
    const { ids, version } = await this.service.preview({
      sourceMembershipId: input.source_membership_id,
      storeId: input.store_id,
      kind: input.kind,
    });
    return { ids, version };
  }

  @RequireOperation('handover.submit')
  @Post('transfers')
  @HttpCode(200)
  commit(@Query() query: unknown, @Body() body: unknown) {
    parse(empty, query);
    const { version, kind, ids, target_membership_id } = parse(submission, body);
    return this.service.commit({ version, kind, ids, targetMembershipId: target_membership_id });
  }

  @RequireOperation('handover.preview')
  @Get('work/handover')
  async handover(@Query() query: unknown) {
    const { ids, version, options } = await this.service.preview(parse(handoverQuery, query), true);
    return { count: ids.length, options, version };
  }

  @RequireOperation('handover.submit')
  @Post('work/handover')
  @HttpCode(200)
  submitHandover(@Query() query: unknown, @Body() body: unknown) {
    parse(empty, query);
    return this.service.commit(parse(handoverBody, body));
  }
}

@Controller()
@ApiBearerAuth()
export class LegacyWorkController {
  constructor(private readonly people: TransferPeople) {}
  @RequireOperation('handover.preview')
  @Get('work/members')
  members(@Query() query: unknown) {
    return this.people.members(parse(memberQuery, query));
  }
}

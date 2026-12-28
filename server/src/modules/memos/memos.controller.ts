import { Body, Controller, Get, Header, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { z } from 'zod';
import { RequireOperation, RequireAnyRead, RequireContext } from '../permissions/operation.guard';
import { TagsService } from '../tags/tags.service';
import { MemoPeople } from './memo-people';
import { confirmedMemo } from '../actions/confirmation-input';
import { parse, uuid } from '../organization/inputs';
import { MemoActions } from './memo-actions';

import { manualCard, memoQuery, submission } from './memo-inputs';
import { MemoReader, memoReads } from './memo-reader';
import { MemosService } from './memos.service';

const emptyBody = z.object({}).strict().optional();

@ApiBearerAuth()
@Controller()
export class MemosController {
  constructor(
    private readonly memos: MemosService,
    private readonly actions: MemoActions,
    private readonly people: MemoPeople,
    private readonly tags: TagsService,
    private readonly reader: MemoReader,
  ) {}

  @Get('memo-cards/:id/action-options')
  @RequireOperation('memo.convert')
  @Header('Cache-Control', 'no-store')
  options(@Param('id') id: string) {
    return this.actions.options(parse(uuid, id));
  }

  @Post('memo-cards/:id/actions')
  @RequireOperation('memo.convert')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  createAction(@Param('id') id: string, @Body() body: unknown) {
    return this.actions.create(parse(uuid, id), parse(confirmedMemo, body));
  }

  @RequireContext()
  @Get('report/tags')
  @Header('Cache-Control', 'no-store')
  async dictionary(@Query() query: unknown) {
    const { workstream } = parse(z.object({ workstream: z.enum(['A', 'B']) }).strict(), query);
    const categories = await this.tags.list(workstream, true);
    return categories.map(({ id, code, name, items }) => ({
      id,
      code,
      name,
      items: items.map((t) => ({ id: t.id, name: t.name })),
    }));
  }
  @Get('stores/:id/handover-options')
  @RequireOperation('memo.handover.assign')
  handover(@Param('id') id: string) {
    return this.people.options(parse(uuid, id));
  }
  @Post('memos/:id/retry')
  @RequireOperation('memo.ai.retry')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  retry(@Param('id') id: string, @Body() body: unknown) {
    parse(z.object({}).strict().optional(), body);
    return this.memos.retry(parse(uuid, id));
  }

  @Post('memos')
  @RequireOperation('memo.create')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  submit(@Body() body: unknown) {
    return this.memos.submit(parse(submission, body));
  }

  @RequireAnyRead(...memoReads)
  @Get('memos')
  @Header('Cache-Control', 'no-store')
  list(@Query() input: unknown) {
    return this.reader.list(parse(memoQuery, input));
  }

  @RequireAnyRead(...memoReads)
  @Get('memos/:id')
  @Header('Cache-Control', 'no-store')
  detail(@Param('id') id: string) {
    return this.reader.detail(parse(uuid, id));
  }

  @Post('memos/:id/cards')
  @RequireOperation('memo.card.create')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  classify(@Param('id') id: string, @Body() body: unknown) {
    return this.memos.classify(parse(uuid, id), parse(manualCard, body));
  }

  @Post('memo-cards/:id/ack')
  @RequireOperation('memo.handover.ack')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  acknowledge(@Param('id') id: string, @Body() body: unknown) {
    parse(emptyBody, body);
    return this.memos.acknowledge(parse(uuid, id));
  }
}

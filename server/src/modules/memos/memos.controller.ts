import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { z } from 'zod';
import { IamGuard } from '../auth/me.controller';
import { parse, uuid } from '../organization/inputs';
import { MemoActions } from './memo-actions';
import { ActionReader } from '../actions/action-reader';
import { memoAction, manualCard, memoQuery, submission } from './memo-inputs';
import { MemoReader } from './memo-reader';
import { MemosService } from './memos.service';

const emptyBody = z.object({}).strict().optional();

@ApiBearerAuth()
@Controller()
@UseGuards(IamGuard)
export class MemosController {
  constructor(
    private readonly memos: MemosService,
    private readonly actions: MemoActions,
    private readonly actionReader: ActionReader,
    private readonly reader: MemoReader,
  ) {}

  @Get('memo-cards/:id/action-options')
  @Header('Cache-Control', 'no-store')
  options(@Param('id') id: string) {
    return this.actions.options(parse(uuid, id));
  }

  @Post('memo-cards/:id/actions')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  createAction(@Param('id') id: string, @Body() body: unknown) {
    return this.actions.create(parse(uuid, id), parse(memoAction, body));
  }

  @Get('actions/:id')
  @Header('Cache-Control', 'no-store')
  action(@Param('id') id: string) {
    return this.actionReader.detail(parse(uuid, id));
  }

  @Post('memos')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  submit(@Body() body: unknown) {
    return this.memos.submit(parse(submission, body));
  }

  @Get('memos')
  @Header('Cache-Control', 'no-store')
  list(@Query() input: unknown) {
    return this.reader.list(parse(memoQuery, input));
  }

  @Get('memos/:id')
  @Header('Cache-Control', 'no-store')
  detail(@Param('id') id: string) {
    return this.reader.detail(parse(uuid, id));
  }

  @Post('memos/:id/retry')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  retry(@Param('id') id: string, @Body() body: unknown) {
    parse(emptyBody, body);
    return this.memos.retry(parse(uuid, id));
  }

  @Post('memos/:id/cards')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  classify(@Param('id') id: string, @Body() body: unknown) {
    return this.memos.classify(parse(uuid, id), parse(manualCard, body));
  }

  @Post('memo-cards/:id/ack')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  acknowledge(@Param('id') id: string, @Body() body: unknown) {
    parse(emptyBody, body);
    return this.memos.acknowledge(parse(uuid, id));
  }
}

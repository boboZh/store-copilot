import { RequireAnyRead } from '../permissions/operation.guard';
import { ActionPlan } from './action-plan';
import { ResponsibilityChanges } from './responsibility-changes';
import { confirmedPlan } from './confirmation-input';
import { transferInput, deferInput } from './inputs';
import { ActionsService } from './actions.service';
import { progressInput, completeInput, submitInput, prepInput } from './inputs';
import { Body, HttpCode, Post, Controller, Get, Header, Param, Query } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import {
  RequireAnyWrite,
  RequireOperation,
  RequireSelectedOperation,
} from '../permissions/operation.guard';
import { parse, query, uuid } from '../organization/inputs';
import { actionQuery } from './inputs';
import { ActionReader } from './action-reader';
@ApiBearerAuth()
@Controller()
export class ActionsController {
  constructor(
    private readonly reader: ActionReader,
    private readonly plans: ActionPlan,
    private readonly changes: ResponsibilityChanges,
    private readonly actions: ActionsService,
  ) {}
  @Get('actions')
  @RequireSelectedOperation((req) =>
    parse(actionQuery, req.query).view === 'MINE' ? 'action.read' : 'action.attention.read',
  )
  @Header('Cache-Control', 'no-store')
  list(@Query() value: unknown) {
    return this.reader.list(parse(actionQuery, value));
  }
  @Get('actions/:id')
  @RequireOperation('action.read')
  @Header('Cache-Control', 'no-store')
  detail(@Param('id') id: string) {
    return this.reader.detail(parse(uuid, id));
  }
  @Get('actions/:id/logs')
  @RequireOperation('action.read')
  @Header('Cache-Control', 'no-store')
  logs(@Param('id') id: string, @Query() value: unknown) {
    return this.reader.logs(parse(uuid, id), parse(query, value));
  }
  @RequireOperation('action.prep.execute')
  @Post('actions/:id/submit-prep')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  submitPrep(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), {
      type: 'SUBMIT_PREP',
      ...parse(prepInput, input),
    });
  }

  @RequireAnyWrite('action.prep.complete', 'action.plan.review')
  @Post('actions/:id/complete')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  complete(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), {
      type: 'COMPLETE',
      ...parse(completeInput, input),
    });
  }

  @RequireOperation('action.prep.close')
  @Post('actions/:id/close')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  close(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), { type: 'CLOSE', ...parse(progressInput, input) });
  }

  @RequireOperation('action.rectify.execute')
  @Post('actions/:id/submit-verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  submit(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), {
      type: 'SUBMIT_VERIFY',
      ...parse(submitInput, input),
    });
  }

  @RequireAnyWrite('action.rectify.review', 'action.prep.review')
  @Post('actions/:id/approve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  approve(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), {
      type: 'APPROVE',
      ...parse(progressInput, input),
    });
  }

  @RequireAnyWrite('action.rectify.review', 'action.prep.review')
  @Post('actions/:id/reject')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  reject(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), { type: 'REJECT', ...parse(progressInput, input) });
  }

  @Get('stores/:id/action-plan-options')
  @RequireOperation('action.plan.create')
  planOptions(@Param('id') id: string) {
    return this.plans.options(parse(uuid, id));
  }
  @Post('actions')
  @HttpCode(200)
  @RequireOperation('action.plan.create')
  create(@Body() body: unknown) {
    return this.plans.create(parse(confirmedPlan, body));
  }
  @Get('actions/:id/transfer-options')
  @RequireAnyRead('action.transfer', 'action.received.transfer')
  options(@Param('id') id: string) {
    return this.changes.options(parse(uuid, id));
  }
  @Post('actions/:id/transfer')
  @HttpCode(200)
  @RequireAnyWrite('action.transfer', 'action.received.transfer')
  transfer(@Param('id') id: string, @Body() body: unknown) {
    return this.changes.change(parse(uuid, id), parse(transferInput, body));
  }
  @Post('actions/:id/defer')
  @HttpCode(200)
  @RequireOperation('action.defer')
  defer(@Param('id') id: string, @Body() body: unknown) {
    return this.changes.change(parse(uuid, id), parse(deferInput, body));
  }
  @Post('actions/:id/progress')
  @HttpCode(200)
  @RequireOperation('action.plan.progress')
  progress(@Param('id') id: string, @Body() body: unknown) {
    return this.actions.progress(parse(uuid, id), parse(progressInput, body).content_text);
  }
}

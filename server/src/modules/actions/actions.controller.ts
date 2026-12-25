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
import { IamGuard } from '../auth/me.controller';
import { parse, query, uuid } from '../organization/inputs';
import { ActionsService } from './actions.service';
import {
  actionQuery,
  progressInput,
  submitInput,
  transferInput,
  deferInput,
  completeInput,
  prepInput,
  planInput,
} from './inputs';

@ApiBearerAuth()
@Controller()
@UseGuards(IamGuard)
export class ActionsController {
  constructor(private readonly actions: ActionsService) {}

  @Get('stores/:id/action-plan-options')
  @Header('Cache-Control', 'no-store')
  planOptions(@Param('id') id: string) {
    return this.actions.planOptions(parse(uuid, id));
  }

  @Post('actions')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  create(@Body() input: unknown) {
    return this.actions.create(parse(planInput, input));
  }

  @Post('actions/:id/submit-prep')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  submitPrep(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), {
      type: 'SUBMIT_PREP',
      ...parse(prepInput, input),
    });
  }

  @Post('actions/:id/complete')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  complete(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), {
      type: 'COMPLETE',
      ...parse(completeInput, input),
    });
  }

  @Post('actions/:id/close')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  close(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), { type: 'CLOSE', ...parse(progressInput, input) });
  }

  @Get('actions')
  @Header('Cache-Control', 'no-store')
  list(@Query() input: unknown) {
    return this.actions.list(parse(actionQuery, input));
  }

  @Get('actions/:id/logs')
  @Header('Cache-Control', 'no-store')
  logs(@Param('id') id: string, @Query() input: unknown) {
    return this.actions.logs(parse(uuid, id), parse(query, input));
  }

  @Get('actions/:id/transfer-options')
  @Header('Cache-Control', 'no-store')
  options(@Param('id') id: string) {
    return this.actions.options(parse(uuid, id));
  }

  @Post('actions/:id/transfer')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  transfer(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.change(parse(uuid, id), parse(transferInput, input));
  }

  @Post('actions/:id/defer')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  defer(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.change(parse(uuid, id), parse(deferInput, input));
  }

  @Post('actions/:id/submit-verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  submit(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), {
      type: 'SUBMIT_VERIFY',
      ...parse(submitInput, input),
    });
  }

  @Post('actions/:id/approve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  approve(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), {
      type: 'APPROVE',
      ...parse(progressInput, input),
    });
  }

  @Post('actions/:id/reject')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  reject(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.verify(parse(uuid, id), { type: 'REJECT', ...parse(progressInput, input) });
  }

  @Post('actions/:id/progress')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  progress(@Param('id') id: string, @Body() input: unknown) {
    return this.actions.progress(parse(uuid, id), parse(progressInput, input).content_text);
  }
}

import { z } from 'zod';
import { Body, Controller, Get, Header, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import {
  RequireAnyRead,
  RequireOperation,
  RequireSelectedOperation,
} from '../permissions/operation.guard';

import { parse, uuid } from '../organization/inputs';
import { peopleQuery, confirmation, submission, filters, cardInput, cardPatch } from './inputs';
import { InspectionsService } from './inspections.service';
import { InspectionConfirmation } from './inspection-confirmation';
import { InspectionReader } from './inspection-reader';
import { reads, InspectionAccess } from './inspection-access';
import { InspectionEditor } from './inspection-editor';

const updateOperation = RequireSelectedOperation((req) =>
  parse(cardPatch, req.body).card_status ? 'inspection.card.discard' : 'inspection.card.update',
);
@ApiBearerAuth()
@Controller()
export class InspectionsController {
  constructor(
    private readonly service: InspectionsService,
    private readonly confirmation: InspectionConfirmation,
    private readonly reader: InspectionReader,
    private readonly access: InspectionAccess,
    private readonly editor: InspectionEditor,
  ) {}
  @RequireSelectedOperation((req) =>
    parse(peopleQuery, req.query).action_type ? 'inspection.confirm' : 'inspection.evaluate',
  )
  @Get('inspections/:id/people')
  @Header('Cache-Control', 'no-store')
  people(@Param('id') id: string, @Query() query: unknown) {
    return this.access.people(parse(uuid, id), parse(peopleQuery, query).action_type);
  }
  @Get('inspections')
  @RequireAnyRead(...reads)
  @Header('Cache-Control', 'no-store')
  list(@Query() q: unknown) {
    return this.reader.list(parse(filters, q));
  }
  @Post('inspections/:id/retry')
  @RequireOperation('inspection.ai.retry')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  retry(@Param('id') id: string, @Body() body: unknown) {
    parse(z.object({}).strict().optional(), body);
    return this.service.retry(parse(uuid, id));
  }

  @Post('inspections')
  @RequireOperation('inspection.create')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  submit(@Body() body: unknown) {
    return this.service.submit(parse(submission, body));
  }
  @Get('inspections/pending-confirm-summary')
  @RequireAnyRead(...reads)
  @Header('Cache-Control', 'no-store')
  summary() {
    return this.reader.summary();
  }
  @Get('inspections/:id')
  @RequireAnyRead(...reads)
  @Header('Cache-Control', 'no-store')
  detail(@Param('id') id: string) {
    return this.reader.detail(parse(uuid, id));
  }
  @Post('inspections/:id/confirm')
  @RequireOperation('inspection.confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  confirm(@Param('id') id: string, @Body() body: unknown) {
    return this.confirmation.confirm(parse(uuid, id), parse(confirmation, body));
  }
  @Post('inspections/:id/cards')
  @RequireOperation('inspection.card.create')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  add(@Param('id') id: string, @Body() body: unknown) {
    return this.editor.add(parse(uuid, id), parse(cardInput, body));
  }
  @updateOperation
  @Post('inspections/:id/cards/:cardId')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  updateFromMiniapp(
    @Param('id') id: string,
    @Param('cardId') cardId: string,
    @Body() body: unknown,
  ) {
    return this.update(id, cardId, body);
  }

  @HttpCode(200)
  @updateOperation
  @Patch('inspections/:id/cards/:cardId')
  @Header('Cache-Control', 'no-store')
  update(@Param('id') id: string, @Param('cardId') cardId: string, @Body() body: unknown) {
    return this.editor.update(parse(uuid, id), parse(uuid, cardId), parse(cardPatch, body));
  }
}

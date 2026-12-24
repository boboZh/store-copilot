import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { z } from 'zod';
import { IamGuard } from '../auth/me.controller';
import { TagsService } from '../tags/tags.service';
import { parse, uuid } from '../organization/inputs';
import { submission, filters, cardInput, cardPatch } from './inputs';
import { InspectionsService } from './inspections.service';
import { InspectionConfirmation } from './inspection-confirmation';
import { InspectionReader } from './inspection-reader';
import { InspectionAccess } from './inspection-access';
import { InspectionEditor } from './inspection-editor';

const empty = z.object({}).strict().optional();
@ApiBearerAuth()
@Controller()
@UseGuards(IamGuard)
export class InspectionsController {
  constructor(
    private readonly service: InspectionsService,
    private readonly confirmation: InspectionConfirmation,
    private readonly reader: InspectionReader,
    private readonly access: InspectionAccess,
    private readonly editor: InspectionEditor,
    private readonly tags: TagsService,
  ) {}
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
  @Header('Cache-Control', 'no-store')
  handover(@Param('id') id: string) {
    return this.access.handover(parse(uuid, id));
  }
  @Get('inspections/:id/people')
  @Header('Cache-Control', 'no-store')
  people(@Param('id') id: string) {
    return this.access.people(parse(uuid, id));
  }
  @Get('inspections')
  @Header('Cache-Control', 'no-store')
  list(@Query() q: unknown) {
    return this.reader.list(parse(filters, q));
  }
  @Post('inspections')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  submit(@Body() body: unknown) {
    return this.service.submit(parse(submission, body));
  }
  @Get('inspections/pending-confirm-summary')
  @Header('Cache-Control', 'no-store')
  summary() {
    return this.reader.summary();
  }
  @Get('inspections/:id')
  @Header('Cache-Control', 'no-store')
  detail(@Param('id') id: string) {
    return this.reader.detail(parse(uuid, id));
  }
  @Post('inspections/:id/confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  confirm(@Param('id') id: string, @Body() body: unknown) {
    parse(empty, body);
    return this.confirmation.confirm(parse(uuid, id));
  }
  @Post('inspections/:id/retry')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  retry(@Param('id') id: string, @Body() body: unknown) {
    parse(empty, body);
    return this.service.retry(parse(uuid, id));
  }
  @Post('inspections/:id/cards')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  add(@Param('id') id: string, @Body() body: unknown) {
    return this.editor.add(parse(uuid, id), parse(cardInput, body));
  }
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

  @Patch('inspections/:id/cards/:cardId')
  @Header('Cache-Control', 'no-store')
  update(@Param('id') id: string, @Param('cardId') cardId: string, @Body() body: unknown) {
    return this.editor.update(parse(uuid, id), parse(uuid, cardId), parse(cardPatch, body));
  }
}

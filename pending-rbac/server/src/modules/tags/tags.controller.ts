import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { Stream, TagStatus } from '@prisma/client';
import { z } from 'zod';
import { parse, patch, uuid, query } from '../organization/inputs';
import { TagAdmin } from './tag-admin';
import { TagsService } from './tags.service';

const text = z.string().trim().min(1);
const tag = z
  .object({
    name: text,
    prompt_hint: text.nullable(),
    sort_order: z.number().int().min(0).max(2147483647),
    status: z.nativeEnum(TagStatus),
  })
  .strict();
const configurableTag = tag.extend({ counts_as_loss: z.boolean().optional() });
const category = { category_id: uuid };
const stream = z.object({ workstream: z.nativeEnum(Stream).optional() }).strict();

@Controller()
@ApiBearerAuth()
@UseGuards(TagAdmin)
export class TagsController {
  constructor(private readonly service: TagsService) {}
  @Get('tags')
  list(@Query() input: unknown) {
    return this.service.list(parse(stream, input).workstream);
  }
  @Post('tag-items')
  @HttpCode(200)
  create(@Body() body: unknown) {
    const { category_id, ...data } = parse(configurableTag.extend(category), body);
    return this.service.create(category_id, data);
  }
  @Patch('tag-items/:id')
  update(@Param('id') id: string, @Body() body: unknown) {
    return this.service.update(parse(uuid, id), patch(configurableTag, body));
  }
  @Get('free-keywords')
  keywords(@Query() input: unknown) {
    return this.service.keywords(parse(query.extend({ category_id: uuid.optional() }), input));
  }
  @Post('free-keywords/:id/promote')
  @HttpCode(200)
  promote(@Param('id') id: string, @Body() body: unknown) {
    return this.service.promote(parse(uuid, id), parse(tag, body));
  }
}

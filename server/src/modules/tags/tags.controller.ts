import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { Stream, TagStatus } from '@prisma/client';
import { z } from 'zod';
import { parse, patch, uuid, query } from '../organization/inputs';
import { RequireFieldOperation, RequireOperation } from '../permissions/operation.guard';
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
export class TagsController {
  constructor(private readonly service: TagsService) {}
  @RequireOperation('tag.read')
  @Get('tags')
  list(@Query() input: unknown) {
    return this.service.directory(parse(stream, input).workstream);
  }
  @RequireOperation('tag.create')
  @Post('tag-items')
  @HttpCode(200)
  create(@Body() body: unknown) {
    const { category_id, ...data } = parse(configurableTag.extend(category), body);
    return this.service.create(category_id, data);
  }
  @RequireFieldOperation({
    name: 'tag.update',
    sort_order: 'tag.update',
    prompt_hint: 'tag.update',
    counts_as_loss: 'tag.update',
    status: 'tag.status',
  })
  @Patch('tag-items/:id')
  update(@Param('id') id: string, @Body() body: unknown) {
    return this.service.update(parse(uuid, id), patch(configurableTag, body));
  }
  @RequireOperation('keyword.read')
  @Get('free-keywords')
  keywords(@Query() input: unknown) {
    return this.service.keywords(parse(query.extend({ category_id: uuid.optional() }), input));
  }
  @RequireOperation('keyword.promote')
  @Post('free-keywords/:id/promote')
  @HttpCode(200)
  promote(@Param('id') id: string, @Body() body: unknown) {
    return this.service.promote(parse(uuid, id), parse(tag, body));
  }
}

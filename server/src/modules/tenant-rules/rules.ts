import {
  Body,
  ConflictException,
  Controller,
  Get,
  Injectable,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { TenantRule } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { parse } from '../organization/inputs';
import { TagAdmin } from '../tags/tag-admin';

const positive = z.number().int().positive().max(2147483647);
const rules = z
  .object({
    loss_days: positive,
    loss_count: positive,
    sop_days: positive,
    sop_stores: positive,
    sop_count: positive,
    tag_limit: positive.max(20),
  })
  .strict();

function present(row: TenantRule) {
  return {
    loss_days: row.lossDays,
    loss_count: row.lossCount,
    sop_days: row.sopDays,
    sop_stores: row.sopStores,
    sop_count: row.sopCount,
    tag_limit: row.tagLimit,
  };
}

@Injectable()
export class TenantRulesService {
  constructor(private readonly db: PrismaService) {}

  async current() {
    const tenantId = requestContext.requireTenant();
    return present(await this.db.tenantRule.findUniqueOrThrow({ where: { tenantId } }));
  }

  async replace(input: unknown) {
    const data = parse(rules, input);
    const tenantId = requestContext.requireTenant();
    return this.db.$transaction(
      async () => {
        const previous = await this.db.lockTagConfiguration();
        if (data.tag_limit < previous) {
          const counts = await this.db.tagItem.groupBy({
            by: ['categoryId'],
            where: { status: 'ENABLED' },
            _count: { _all: true },
          });
          if (counts.some((row) => row._count._all > data.tag_limit))
            throw new ConflictException('已有大类的启用标签数超过新上限');
        }
        return present(
          await this.db.tenantRule.update({
            where: { tenantId },
            data: {
              lossDays: data.loss_days,
              lossCount: data.loss_count,
              sopDays: data.sop_days,
              sopStores: data.sop_stores,
              sopCount: data.sop_count,
              tagLimit: data.tag_limit,
            },
          }),
        );
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }
}

@Controller('rules')
@ApiBearerAuth()
@UseGuards(TagAdmin)
export class RulesController {
  constructor(private readonly service: TenantRulesService) {}
  @Get()
  get() {
    return this.service.current();
  }
  @Put()
  put(@Body() body: unknown) {
    return this.service.replace(body);
  }
}

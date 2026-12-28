import { Param, Body, HttpCode, Post, Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { ReportWork } from '../memos/report-work';
import { parse, uuid } from '../organization/inputs';
import { RequireOperation } from '../permissions/operation.guard';
import { AuthorizationService } from '../permissions/store-access.service';
import { exportInput, SopExports } from './export';
import { alertQuery, alerts } from './frequency';
import { confirmedPromotion, Promotion } from './promotion';
import { sopScope } from './scope';
import { pool, poolQuery, reviewInput, reviewSuggestion } from './suggestions';

@ApiBearerAuth()
@Controller('sop')
export class SopController {
  constructor(
    private readonly db: PrismaService,
    private readonly auth: AuthorizationService,
    private readonly work: ReportWork,
    private readonly promotion: Promotion,
    private readonly files: SopExports,
  ) {}
  @Post('export')
  @HttpCode(200)
  @RequireOperation('sop.export')
  export(@Body() body: unknown) {
    return this.files.export(parse(exportInput, body));
  }
  @Get('suggestions')
  @RequireOperation('sop.read')
  suggestions(@Query() query: unknown) {
    const input = parse(poolQuery, query);
    return this.db.$transaction(() => pool(this.db, this.auth, input), {
      isolationLevel: 'RepeatableRead',
    });
  }
  @Post(':id/review')
  @HttpCode(200)
  @RequireOperation('sop.review')
  review(@Param('id') id: string, @Body() body: unknown) {
    return reviewSuggestion(
      this.db,
      this.auth,
      this.work,
      parse(uuid, id),
      parse(reviewInput, body),
    );
  }
  @Post('promote')
  @HttpCode(200)
  @RequireOperation('sop.promote')
  promote(@Body() body: unknown) {
    return this.promotion.submit(confirmedPromotion(body));
  }
  @Get('high-frequency-alerts')
  @RequireOperation('sop.frequency.read')
  highFrequency(@Query() query: unknown) {
    const input = parse(alertQuery, query);
    return this.db.$transaction(
      async () => {
        const scope = await sopScope(this.db, this.auth, 'sop.frequency.read');
        return alerts(this.db, scope.stores, input);
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}

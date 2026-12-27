import {
  Param,
  Body,
  HttpCode,
  Post,
  Controller,
  Get,
  Header,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { ActionReader } from '../actions/action-reader';
import { exportInput, exportSuggestions, SopFiles } from './export';
import { promote, promotion } from './promotion';
import { IamGuard } from '../auth/me.controller';
import { pool, poolQuery, reviewInput, reviewSuggestion } from './suggestions';
import { parse, uuid } from '../organization/inputs';
import { StoreAccessService } from '../permissions/store-access.service';
import { alertQuery, alerts } from './frequency';
import { supervisor } from './scope';

@ApiBearerAuth()
@Controller('sop')
@UseGuards(IamGuard)
export class SopController {
  constructor(
    private readonly db: PrismaService,
    private readonly access: StoreAccessService,
    private readonly reader: ActionReader,
    private readonly files: SopFiles,
  ) {}

  @Post('export')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  export(@Body() input: unknown) {
    return exportSuggestions(this.db, this.access, this.files, parse(exportInput, input));
  }

  @Get('suggestions')
  @Header('Cache-Control', 'no-store')
  suggestions(@Query() input: unknown) {
    const filters = parse(poolQuery, input);
    return this.db.$transaction(() => pool(this.db, this.access, filters), {
      isolationLevel: 'RepeatableRead',
    });
  }

  @Post(':id/review')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  review(@Param('id') id: string, @Body() input: unknown) {
    return reviewSuggestion(this.db, this.access, parse(uuid, id), parse(reviewInput, input));
  }

  @Post('promote')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  promote(@Body() input: unknown) {
    return promote(this.db, this.access, this.reader, parse(promotion, input));
  }

  @Get('high-frequency-alerts')
  @Header('Cache-Control', 'no-store')
  highFrequency(@Query() input: unknown) {
    const filters = parse(alertQuery, input);
    return this.db.$transaction(
      async () => {
        const { supervised } = await supervisor(this.access);
        return alerts(this.db, supervised, filters);
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}

import { SkipResponseWrap } from '../../common/decorators/skip-response-wrap.decorator';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  StreamableFile,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { RequireAnyRead, RequireSelectedOperation } from '../permissions/operation.guard';
import { parse, uuid } from '../organization/inputs';
import { ticket } from './image';
import { FilesService } from './files.service';

@ApiBearerAuth()
@Controller('files')
export class FilesController {
  constructor(private readonly files: FilesService) {}
  @Post('presign')
  @RequireSelectedOperation((req) => parse(ticket, req.body).operation)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  presign(@Body() body: unknown) {
    return this.files.presign(parse(ticket, body));
  }

  @Get(':ref')
  @SkipResponseWrap()
  @RequireAnyRead(
    'memo.own.read',
    'inspection.read',
    'inspection.received.read',
    'action.read',
    'sop.export',
  )
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async read(@Param('ref') ref: string) {
    const { stream, type } = await this.files.read(parse(uuid, ref));
    return new StreamableFile(stream, { type });
  }
}

import { Body, Controller, Header, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { IamGuard } from '../auth/me.controller';
import { parse } from '../organization/inputs';
import { upload } from './image';
import { FilesService } from './files.service';

@ApiBearerAuth()
@Controller('files')
@UseGuards(IamGuard)
export class FilesController {
  constructor(private readonly files: FilesService) {}
  @Post('presign')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async presign(@Body() body: unknown) {
    const input = parse(upload, body);
    return this.files.presign(input);
  }
}

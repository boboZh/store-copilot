import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { parse, uuid, roleInput, scopeInput } from '../organization/inputs';
import { OrganizationAdmin } from '../organization/organization-admin';
import { MembersService } from './members.service';
import { MemberDirectory } from './member-directory';

@Controller()
@ApiBearerAuth()
@UseGuards(OrganizationAdmin)
export class MembersController {
  constructor(
    private readonly service: MembersService,
    private readonly directory: MemberDirectory,
  ) {}

  @Get('members')
  members(@Query() query: unknown) {
    return this.directory.search(query);
  }

  @Get('user-store-roles')
  roles(@Query() query: unknown) {
    return this.service.roles(query);
  }

  @Post('user-store-roles')
  @HttpCode(200)
  bind(@Body() data: unknown) {
    return this.service.saveRole(parse(roleInput, data));
  }

  @Patch('user-store-roles/:id')
  updateRole(@Param('id') id: string, @Body() data: unknown) {
    return this.service.saveRole(parse(roleInput.pick({ status: true }), data), parse(uuid, id));
  }

  @Get('supervisor-scopes')
  scopes(@Query() query: unknown) {
    return this.service.scopes(query);
  }

  @Post('supervisor-scopes')
  @HttpCode(200)
  grant(@Body() data: unknown) {
    return this.service.saveScope(parse(scopeInput, data));
  }

  @Delete('supervisor-scopes/:id')
  deleteScope(@Param('id') id: string) {
    return this.service.deleteScope(parse(uuid, id));
  }
}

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
import { parse, patch, uuid, regionEditInput, regionInput, storeInput } from './inputs';
import { OrganizationAdmin } from './organization-admin';
import { OrganizationService } from './organization.service';

// Old forms can contain stale protected fields. Only dedicated actions may write them.
function profileFields(data: unknown, ignored: string[]) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  return Object.fromEntries(Object.entries(data).filter(([key]) => !ignored.includes(key)));
}

@Controller()
@ApiBearerAuth()
@UseGuards(OrganizationAdmin)
export class OrganizationController {
  constructor(private readonly service: OrganizationService) {}

  @Get('regions')
  regions(@Query() query: unknown) {
    return this.service.regions(query);
  }

  @Post('regions')
  @HttpCode(200)
  createRegion(@Body() data: unknown) {
    return this.service.createRegion(parse(regionInput, data));
  }

  @Patch('regions/:id')
  updateRegion(@Param('id') id: string, @Body() data: unknown) {
    return this.service.updateRegion(
      parse(uuid, id),
      patch(regionEditInput.omit({ status: true }), profileFields(data, ['status'])),
    );
  }

  @Delete('regions/:id')
  deleteRegion(@Param('id') id: string) {
    return this.service.deleteRegion(parse(uuid, id));
  }

  @Get('stores')
  stores(@Query() query: unknown) {
    return this.service.stores(query);
  }

  @Post('stores')
  @HttpCode(200)
  createStore(@Body() data: unknown) {
    return this.service.createStore(parse(storeInput, data));
  }

  @Patch('stores/:id')
  updateStore(@Param('id') id: string, @Body() data: unknown) {
    return this.service.updateStore(
      parse(uuid, id),
      patch(
        storeInput.omit({ status: true, region_id: true }),
        profileFields(data, ['id', 'status', 'region_id']),
      ),
    );
  }

  @Patch('regions/:id/status')
  setRegionStatus(@Param('id') id: string, @Body() data: unknown) {
    return this.service.updateRegion(
      parse(uuid, id),
      parse(regionInput.pick({ status: true }), data),
    );
  }

  @Patch('stores/:id/status')
  setStoreStatus(@Param('id') id: string, @Body() data: unknown) {
    return this.service.updateStore(
      parse(uuid, id),
      parse(storeInput.pick({ status: true }), data),
    );
  }

  @Patch('stores/:id/region')
  moveStore(@Param('id') id: string, @Body() data: unknown) {
    return this.service.updateStore(
      parse(uuid, id),
      parse(storeInput.pick({ region_id: true }), data),
    );
  }
}

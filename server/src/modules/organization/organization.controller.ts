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
  BadRequestException,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { parse, patch, uuid, regionEditInput, regionInput, storeInput } from './inputs';
import { RequireOperation } from '../permissions/operation.guard';
import { OrganizationService } from './organization.service';

// Old forms can contain stale protected fields. Only dedicated actions may write them.
function profileFields(data: unknown, ignored: string[]) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  return Object.fromEntries(Object.entries(data).filter(([key]) => !ignored.includes(key)));
}

@Controller()
@ApiBearerAuth()
export class OrganizationController {
  constructor(private readonly service: OrganizationService) {}

  @RequireOperation('region.read')
  @Get('regions')
  regions(@Query() query: unknown) {
    return this.service.regions(query);
  }

  @RequireOperation('region.create')
  @Post('regions')
  @HttpCode(200)
  createRegion(@Body() data: unknown) {
    return this.service.createRegion(parse(regionInput, data));
  }

  @RequireOperation('region.update')
  @Patch('regions/:id')
  updateRegion(@Param('id') id: string, @Body() data: unknown) {
    return this.service.updateRegion(
      parse(uuid, id),
      patch(regionEditInput.omit({ status: true }), profileFields(data, ['status'])),
    );
  }

  @RequireOperation('region.delete')
  @Delete('regions/:id')
  deleteRegion(@Param('id') id: string, @Body() body?: unknown) {
    if (body !== undefined) throw new BadRequestException();
    return this.service.deleteRegion(parse(uuid, id));
  }

  @RequireOperation('store.read')
  @Get('stores')
  stores(@Query() query: unknown) {
    return this.service.stores(query);
  }

  @RequireOperation('store.create')
  @Post('stores')
  @HttpCode(200)
  createStore(@Body() data: unknown) {
    return this.service.createStore(parse(storeInput, data));
  }

  @RequireOperation('store.update')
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

  @RequireOperation('region.status')
  @Patch('regions/:id/status')
  setRegionStatus(@Param('id') id: string, @Body() data: unknown) {
    return this.service.updateRegion(
      parse(uuid, id),
      parse(regionInput.pick({ status: true }), data),
    );
  }

  @RequireOperation('store.status')
  @Patch('stores/:id/status')
  setStoreStatus(@Param('id') id: string, @Body() data: unknown) {
    return this.service.updateStore(
      parse(uuid, id),
      parse(storeInput.pick({ status: true }), data),
    );
  }

  @RequireOperation('store.move')
  @Patch('stores/:id/region')
  moveStore(@Param('id') id: string, @Body() data: unknown) {
    return this.service.updateStore(
      parse(uuid, id),
      parse(storeInput.pick({ region_id: true }), data),
    );
  }
}

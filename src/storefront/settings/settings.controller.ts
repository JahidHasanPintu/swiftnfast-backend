import { Controller, Get, Param } from '@nestjs/common';
import { Public } from 'src/common/decorators/public.decorator';
import { SettingsService } from './settings.service';

@Public()
@Controller('api/v1/settings')
export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  /** Public site settings only (rates, contact, social). Secrets are never returned. */
  @Get()
  async findAll() {
    return this.settingsService.findAllPublic();
  }

  @Get(':key')
  async findByKey(@Param('key') key: string) {
    return this.settingsService.findPublicByKey(key);
  }
}

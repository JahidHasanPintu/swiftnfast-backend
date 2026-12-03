import { HttpException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  PUBLIC_SETTING_KEYS,
  isPublicSettingKey,
  maskSetting,
} from './settings.security';

const SETTING_FIELDS = 'key value label updated_at createdAt updatedAt -_id';

@Injectable()
export class SettingsService {
  constructor(
    @InjectModel('Setting') private readonly settingModel: Model<any>,
  ) {}

  /** Public (unauthenticated) listing: allowlisted keys only. */
  async findAllPublic() {
    return this.settingModel
      .find({ key: { $in: [...PUBLIC_SETTING_KEYS] } })
      .sort({ updated_at: -1 })
      .select(SETTING_FIELDS)
      .lean()
      .exec();
  }

  /** Public (unauthenticated) single lookup: 404 for anything not allowlisted. */
  async findPublicByKey(key: string) {
    const setting = isPublicSettingKey(key)
      ? await this.settingModel.findOne({ key }).select(SETTING_FIELDS).lean().exec()
      : null;
    if (!setting) {
      throw new HttpException({ message: 'Setting not found' }, 404);
    }
    return setting;
  }

  /** Admin listing: every key, secret values masked. */
  async findAllMasked() {
    const docs = await this.settingModel
      .find({})
      .sort({ updated_at: -1 })
      .select(SETTING_FIELDS)
      .lean()
      .exec();
    return docs.map((d) => maskSetting(d));
  }

  async getByKey(key: string): Promise<any | null> {
    return this.settingModel.findOne({ key }).exec();
  }

  async upsert(key: string, value: string, label?: string) {
    const now = new Date();
    const existing = await this.settingModel.findOne({ key }).exec();
    if (existing) {
      existing.value = value;
      existing.label = label ?? existing.label;
      existing.updated_at = now;
      await existing.save();
      return existing;
    }
    return this.settingModel.create({
      key,
      value,
      label: label ?? key,
      updated_at: now,
    });
  }

  async remove(key: string) {
    return this.settingModel.deleteOne({ key }).exec();
  }
}

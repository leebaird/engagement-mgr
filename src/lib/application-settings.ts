import { db } from '@/lib/db';
import {
  APPLICATION_SETTING_ID,
  isHighlightColor,
  type HighlightColor,
} from '@/lib/highlight-color';

export async function getHighlightColor(): Promise<HighlightColor> {
  const settings = await db.orm.public.ApplicationSetting.where({ id: APPLICATION_SETTING_ID })
    .select('highlightColor')
    .first();

  return isHighlightColor(settings?.highlightColor) ? settings.highlightColor : 'Pink';
}

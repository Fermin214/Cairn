import { targetLabel } from '@cairn/shared';
import type { EditTarget, Locale } from '@cairn/shared';
import { currentRequest } from './request.ts';

export function editable(target: EditTarget, displayedLocale?: Locale) {
  if (!currentRequest().previewMode) return {};
  const displayed = displayedLocale ? { ...target, locale: displayedLocale } : target;
  return {
    'data-cairn-field': JSON.stringify({ target: displayed, labels: { zh: targetLabel(displayed, 'zh'), en: targetLabel(displayed, 'en') } }),
  };
}

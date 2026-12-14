import { targetLabel } from '@cairn/shared';
import type { EditTarget, Locale } from '@cairn/shared';
import { currentRequest } from './request.ts';

export function editable(target: EditTarget, displayedLocale: Locale = 'locale' in target ? target.locale : 'zh') {
  if (!currentRequest().previewMode) return {};
  const displayed = 'locale' in target ? { ...target, locale: displayedLocale } : target;
  return {
    'data-cairn-field': JSON.stringify({ target: displayed, labels: { zh: targetLabel(displayed, 'zh'), en: targetLabel(displayed, 'en') } }),
  };
}

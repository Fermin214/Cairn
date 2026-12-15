import { targetLabel } from '@cairn/shared/operations';
import type { EditTarget } from '@cairn/shared/operations';
import type { Locale } from '@cairn/shared';
import { currentRequest } from './request.ts';

export function editable(target: EditTarget, displayedLocale?: Locale) {
  if (!currentRequest().previewMode) return {};
  const displayed = displayedLocale ? { ...target, locale: displayedLocale } : target;
  return {
    'data-cairn-field': JSON.stringify({ target: displayed, labels: { zh: targetLabel(displayed, 'zh'), en: targetLabel(displayed, 'en') } }),
  };
}

export function editableText(target: EditTarget, text: Partial<Record<Locale, string>>, locale: Locale) {
  const displayed = text[locale] ? locale : text.zh ? 'zh' : text.en ? 'en' : undefined;
  return displayed ? editable(target, displayed) : {};
}

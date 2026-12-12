import { fieldRevision } from '@cairn/shared';
import type { EditTarget } from '@cairn/shared';
import { includeDrafts } from './content.ts';
import { previewRequest } from './preview-request.ts';

export function editable(target: EditTarget, value = '', displayedLocale = target.locale) {
  if (!includeDrafts) return {};
  return { 'data-cairn-field': JSON.stringify({ target, baseRevision: fieldRevision(target, value), displayedLocale }) };
}

export function previewValue(target: EditTarget, rawValue: string | undefined, displayed: string, fallback: string) {
  const changes = includeDrafts ? previewRequest.getStore() : undefined;
  if (!changes) return displayed;
  const revision = fieldRevision(target, rawValue ?? '');
  const change = changes.find(item => item.baseRevision === revision);
  return change ? change.value || fallback : displayed;
}

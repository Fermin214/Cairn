import type { Locale } from '@cairn/shared';
import { strings } from './strings.ts';

export const copy = (locale: Locale) => strings[locale];
export const translated = (locale: Locale, zh: string, en: string) => locale === 'zh' ? zh : en;
export const otherLocale = (locale: Locale): Locale => locale === 'zh' ? 'en' : 'zh';

export function href(locale: Locale, route = ''): string {
  const path = [locale === 'en' ? 'en' : '', route].filter(Boolean).join('/');
  return path ? `/${path}/` : '/';
}

export function clipTime(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

export function tally(locale: Locale, count: number, suffix: string) {
  return `${count} ${locale === 'en' && count === 1 && suffix.endsWith('s') ? suffix.slice(0, -1) : suffix}`;
}

import english from './en.json' with { type: 'json' };
import chinese from './zh-CN.json' with { type: 'json' };
import { invalid } from '../protocol/errors.ts';

export type Locale = 'en' | 'zh-CN';
export type MessageKey = keyof typeof english;
export type MessageParameters = Readonly<Record<string, string | number | boolean | null>>;

const catalogs: Record<Locale, Record<MessageKey, string>> = { en: english, 'zh-CN': chinese };

export function isMessageKey(value: unknown): value is MessageKey {
  return typeof value === 'string' && Object.hasOwn(english, value);
}

export function message(locale: Locale, key: MessageKey, parameters: MessageParameters): string {
  if (!Object.hasOwn(catalogs, locale) || !Object.hasOwn(catalogs[locale], key)) {
    invalid('Unknown message language or key.');
  }
  return catalogs[locale][key].replace(/\{([A-Za-z_]\w*)\}/g, (_match, name: string) => {
    if (!Object.hasOwn(parameters, name)) invalid('Missing message parameter: ' + name);
    return String(parameters[name]);
  });
}

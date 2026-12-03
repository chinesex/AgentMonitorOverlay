import { getTranslationsSnapshot } from "gt-react";

import {
  ensureClientSettingsHydrated,
  getClientSettings,
  subscribeClientSettings,
  updateClientSettings,
} from "../hooks/useSettings";
import { initializeI18n } from "./initializeI18n";
import { DEFAULT_LOCALE, resolveWebLocaleSelection } from "./locales";
import { setActiveLocale } from "./messages";

type LocaleTranslations = Awaited<ReturnType<typeof getTranslationsSnapshot>>;

export interface I18nSnapshot {
  readonly locale: string;
  readonly formattingLocale: string | undefined;
  readonly translations: LocaleTranslations;
}

const loadedTranslations: LocaleTranslations = { [DEFAULT_LOCALE]: {} };
const pendingLoads = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let snapshot: I18nSnapshot = {
  locale: DEFAULT_LOCALE,
  formattingLocale: undefined,
  translations: { ...loadedTranslations },
};
let requestedLocale: ReturnType<typeof resolveWebLocaleSelection> = {
  catalogLocale: DEFAULT_LOCALE,
  formattingLocale: undefined,
};

function loadLocale(locale: string): Promise<void> {
  if (locale in loadedTranslations) return Promise.resolve();
  let load = pendingLoads.get(locale);
  if (!load) {
    // GT resolves a failed load to an empty catalog. Leave it uncached: English renders now
    // and the next request retries.
    load = getTranslationsSnapshot(locale).then((loaded) => {
      pendingLoads.delete(locale);
      const translations = loaded[locale];
      if (translations && Object.keys(translations).length > 0) {
        loadedTranslations[locale] = translations;
      }
    });
    pendingLoads.set(locale, load);
  }
  return load;
}

function activateLocale(locale: string): void {
  if (requestedLocale.catalogLocale !== locale) return;
  const { formattingLocale } = requestedLocale;
  if (
    snapshot.locale === locale &&
    snapshot.formattingLocale === formattingLocale &&
    snapshot.translations[locale] === loadedTranslations[locale]
  ) {
    return;
  }
  snapshot = { locale, formattingLocale, translations: { ...loadedTranslations } };
  setActiveLocale(locale);
  document.documentElement.lang = locale;
  for (const listener of listeners) listener();
}

function loadLanguageSetting(): Promise<void> {
  // Not desktopBridge.getSystemLocale(): that is the regional/time locale, not the UI language.
  requestedLocale = resolveWebLocaleSelection(getClientSettings().language, navigator.languages);
  const locale = requestedLocale.catalogLocale;
  return loadLocale(locale).then(() => activateLocale(locale));
}

function applyLanguageSetting(): void {
  void loadLanguageSetting();
}

/** GT's own locale setters write the saved setting, which stays the only source of truth. */
export function persistGTLocale(locale: string): void {
  void updateClientSettings({ language: locale });
}

export function startI18n(): void {
  initializeI18n(persistGTLocale);
  subscribeClientSettings(applyLanguageSetting);
  void whenLocaleReady();
}

/** Resolve the saved language before rendering, including when settings arrive through desktop IPC. */
export function whenLocaleReady(): Promise<void> {
  return ensureClientSettingsHydrated()
    .catch(() => undefined)
    .then(loadLanguageSetting);
}

export function subscribeI18n(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getI18nSnapshot(): I18nSnapshot {
  return snapshot;
}

export function getFormattingLocale(): string | undefined {
  return snapshot.formattingLocale;
}

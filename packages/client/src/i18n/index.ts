/**
 * i18next setup: fi + en bundled resources, Finnish fallback, language
 * detected from the address (/en…), then a persisted toggle (localStorage) and otherwise defaulting
 * to Finnish. All server/engine codes (error.*, event.*) are i18n keys per
 * CLAUDE.md conventions.
 */
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './en.json';
import fi from './fi.json';

export type Language = 'fi' | 'en';
export const LANGUAGES: readonly Language[] = ['fi', 'en'];

const STORAGE_KEY = 'hp:lang';

/** The English landing pages (/en, /en/rules) — found through search. */
export function isEnglishPath(pathname: string): boolean {
  return pathname === '/en' || pathname.startsWith('/en/');
}

export function detectLanguage(): Language {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (typeof window !== 'undefined' && isEnglishPath(window.location.pathname)) {
      // Someone who arrives in English stays in English, unless they already
      // made a choice of their own — then it only applies to this visit.
      if (stored === null) localStorage.setItem(STORAGE_KEY, 'en');
      return 'en';
    }
    if (stored === 'fi' || stored === 'en') return stored;
  } catch {
    // localStorage unavailable — go by the address alone.
    if (typeof window !== 'undefined' && isEnglishPath(window.location.pathname)) return 'en';
  }
  // Finnish is the default; users can switch to English via the toggle (persisted).
  return 'fi';
}

/** Change + persist the UI language (the Home screen toggle calls this). */
export function setLanguage(lang: Language): void {
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // Not persisted; still switches for this session.
  }
  void i18next.changeLanguage(lang);
}

i18next.use(initReactI18next).init({
  resources: {
    fi: { translation: fi },
    en: { translation: en },
  },
  lng: detectLanguage(),
  fallbackLng: 'fi',
  interpolation: { escapeValue: false }, // React already escapes
  returnEmptyString: false,
});

export default i18next;

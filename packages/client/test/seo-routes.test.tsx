import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import App from '../src/App';
import i18n, { detectLanguage } from '../src/i18n';

describe('public SEO routes', () => {
  afterEach(() => cleanup());

  it('renders /saannot with route-specific metadata', async () => {
    await i18n.changeLanguage('fi');
    window.history.pushState({}, '', '/saannot');
    render(<App />);

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Huutopussin säännöt' }),
    ).toBeTruthy();
    await waitFor(() => {
      expect(document.title).toMatch(/^Huutopussin säännöt/);
      expect(document.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(
        'https://huutopussi.online/saannot',
      );
      expect(document.querySelector('meta[name="robots"]')?.getAttribute('content')).toMatch(
        /^index/,
      );
    });
  });

  it('renders /opettele with route-specific metadata', async () => {
    await i18n.changeLanguage('fi');
    window.history.pushState({}, '', '/opettele');
    render(<App />);

    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'Opettele pelaamaan Huutopussia',
      }),
    ).toBeTruthy();
    await waitFor(() => {
      expect(document.title).toMatch(/^Opettele Huutopussi/);
      expect(document.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(
        'https://huutopussi.online/opettele',
      );
    });
  });

  it('shows English at the English addresses, and Finnish again at the root', async () => {
    await i18n.changeLanguage('fi');
    window.history.pushState({}, '', '/en');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'What is Huutopussi?' })).toBeTruthy();
    await waitFor(() => {
      expect(document.documentElement.lang).toBe('en');
      expect(document.querySelector('link[hreflang="fi"]')?.getAttribute('href')).toBe(
        'https://huutopussi.online/',
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'FI' }));
    expect(await screen.findByRole('heading', { name: 'Mikä Huutopussi on?' })).toBeTruthy();
    expect(window.location.pathname).toBe('/');
  });

  it('lets an English address decide the language without undoing a saved choice', () => {
    localStorage.setItem('hp:lang', 'fi');
    window.history.pushState({}, '', '/en/rules');
    expect(detectLanguage()).toBe('en');
    expect(localStorage.getItem('hp:lang')).toBe('fi');

    localStorage.removeItem('hp:lang');
    expect(detectLanguage()).toBe('en');
    window.history.pushState({}, '', '/');
    expect(detectLanguage()).toBe('en'); // a first-time visitor stays in English
    localStorage.removeItem('hp:lang');
  });
});

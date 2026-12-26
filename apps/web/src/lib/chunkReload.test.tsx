import { act, render, screen } from '@testing-library/react';
import { Toaster } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

const language = vi.hoisted(() => {
  const listeners: (() => void)[] = [];
  return {
    current: 'en',
    missing: new Set<string>(),
    choose(next: string) {
      this.current = next;
      listeners.forEach((listener) => listener());
    },
    listeners,
  };
});
vi.mock('@/i18n', () => ({ i18nReady: Promise.resolve() }));
vi.mock('@tracearr/translations', () => ({
  i18n: {
    t: (key: string, values?: { item: string }) => (values ? `${key}:${values.item}` : key),
    hasResourceBundle: (lang: string) => !language.missing.has(lang),
    on: (_event: string, listener: () => void) => language.listeners.push(listener),
  },
  getCurrentLanguage: () => language.current,
  getLanguageDisplayName: (lang: string) => lang,
}));

import { down, health, missingFile, reload, up, useOldTab, wait } from '@/test/oldTab';
import { claimChunkError, dismissMissingFileNotice } from './chunkErrors';
import { installChunkReload } from './chunkReload';

const GERMAN = 'common:errors.failedToLoad:de-DE';
const SOMETHING = 'common:errors.somethingWentWrong';

installChunkReload();

/** What Vite does when an import() cannot be fetched, minus the rejection. */
function failImport(file: string): Error {
  const payload = missingFile(file);
  window.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload }));
  return payload;
}

/** The files of a language fail one after the other, and the first of them ends the load. */
async function chooseLanguage(lang: string, { fails = false } = {}) {
  if (fails) {
    language.missing.add(lang);
    failImport('common-1.js');
  }
  await act(async () => language.choose(lang));
  if (fails) for (const ns of ['nav', 'pages', 'settings']) failImport(`${ns}-1.js`);
  await wait(100);
  await wait(100);
}

describe('a failed import that nothing on the page answers for', () => {
  useOldTab();
  afterEach(async () => {
    dismissMissingFileNotice();
    await wait(1000);
    language.missing.clear();
    language.current = 'en';
  });

  it('reloads once for a language whose files are gone', async () => {
    render(<Toaster />);
    await chooseLanguage('de-DE', { fails: true });

    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(SOMETHING)).toBeNull();
  });

  it('names the language and leaves the reload to the person when one did not help', async () => {
    render(<Toaster />);
    await chooseLanguage('de-DE', { fails: true });
    await wait(3_600_000);
    await chooseLanguage('de-DE', { fails: true });

    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByText(GERMAN)).toBeInTheDocument();
    screen.getByRole('button', { name: 'common:actions.reload' }).click();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does not reload for a language while the server is down, then or later', async () => {
    health.mockImplementation(down);
    render(<Toaster />);
    await chooseLanguage('de-DE', { fails: true });
    expect(screen.getByText(GERMAN)).toBeInTheDocument();

    await wait(60_000);
    expect(health).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not reload for a language when the server took long to answer', async () => {
    health.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => void up().then(resolve), 1500))
    );
    render(<Toaster />);
    await chooseLanguage('de-DE', { fails: true });
    await wait(1500);
    await wait(100);

    expect(screen.getByText(GERMAN)).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });

  it('takes the notice away for good once a language has loaded', async () => {
    health.mockImplementation(down);
    render(<Toaster />);
    await chooseLanguage('de-DE', { fails: true });
    await chooseLanguage('fr-FR');
    await wait(1000);
    expect(screen.queryByText(GERMAN)).toBeNull();

    await chooseLanguage('en');
    await wait(1000);
    expect(screen.queryByText(GERMAN)).toBeNull();
    expect(screen.queryByText(SOMETHING)).toBeNull();
  });

  it('never reloads by itself for any other file', async () => {
    render(<Toaster />);
    failImport('viewer-1.js');
    await wait(100);
    await wait(100);

    expect(screen.getByText(SOMETHING)).toBeInTheDocument();
    expect(health).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('says nothing about a file whose failure is shown in its own place', async () => {
    render(<Toaster />);
    claimChunkError(failImport('History-1.js'));
    await wait(100);
    await wait(100);

    expect(screen.queryByText(SOMETHING)).toBeNull();
  });
});

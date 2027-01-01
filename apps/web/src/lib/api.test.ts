import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { api, AUTH_STATE_CHANGE_EVENT } from './api';

function mockFetch401() {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })
  );
}

describe('api client 401 handling', () => {
  let authEvents: number;
  const onAuthChange = () => {
    authEvents += 1;
  };

  beforeEach(() => {
    authEvents = 0;
    window.addEventListener(AUTH_STATE_CHANGE_EVENT, onAuthChange);
  });

  afterEach(() => {
    window.removeEventListener(AUTH_STATE_CHANGE_EVENT, onAuthChange);
    vi.restoreAllMocks();
  });

  it('does not fire the auth-state event when /auth/me 401s (expected while logged out)', async () => {
    mockFetch401();

    await expect(api.auth.me()).rejects.toThrow();
    expect(authEvents).toBe(0);
  });

  it('fires the auth-state event when a data endpoint 401s (lost session)', async () => {
    mockFetch401();

    await expect(api.destinations.list()).rejects.toThrow();
    expect(authEvents).toBe(1);
  });
});

describe('api.destinations', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockJson(body: unknown, status = 200) {
    return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    );
  }

  function callArgs(fetchSpy: ReturnType<typeof mockJson>) {
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    return { url: String(url), init };
  }

  it('lists from /destinations', async () => {
    const fetchSpy = mockJson([]);

    await api.destinations.list();

    expect(callArgs(fetchSpy).url).toContain('/destinations');
  });

  it('creates with a POST carrying the input body', async () => {
    const fetchSpy = mockJson({ id: 'd1' });
    const input = {
      name: 'Discord',
      type: 'discord' as const,
      config: { webhookUrl: 'https://discord.com/api/webhooks/x' },
      events: ['violation_detected' as const],
      enabled: true,
    };

    await api.destinations.create(input);

    const { url, init } = callArgs(fetchSpy);
    expect(url).toMatch(/\/destinations$/);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual(input);
  });

  it('updates with a PATCH to the destination id', async () => {
    const fetchSpy = mockJson({ id: 'd1' });

    await api.destinations.update('d1', { enabled: false });

    const { url, init } = callArgs(fetchSpy);
    expect(url).toMatch(/\/destinations\/d1$/);
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({ enabled: false });
  });

  it('removes with a DELETE and tolerates the 204', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    await expect(api.destinations.remove('d1')).resolves.toBeUndefined();

    const { url, init } = callArgs(fetchSpy);
    expect(url).toMatch(/\/destinations\/d1$/);
    expect(init?.method).toBe('DELETE');
  });

  it('carries the 409 body so a blocked delete can name the rules', async () => {
    mockJson({ message: 'Used by 1 rule(s)', rules: ['No 4K transcodes'] }, 409);

    await expect(api.destinations.remove('d1')).rejects.toMatchObject({
      status: 409,
      body: { rules: ['No 4K transcodes'] },
    });
  });

  it('tests a saved destination by id and an unsaved one by config', async () => {
    const savedSpy = mockJson({ success: true });
    await api.destinations.test('d1');
    expect(callArgs(savedSpy).url).toMatch(/\/destinations\/d1\/test$/);
    vi.restoreAllMocks();

    const unsavedSpy = mockJson({ success: true });
    await api.destinations.testUnsaved({ type: 'ntfy', config: { url: 'https://ntfy.sh/' } });
    const { url, init } = callArgs(unsavedSpy);
    expect(url).toMatch(/\/destinations\/test$/);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      type: 'ntfy',
      config: { url: 'https://ntfy.sh/' },
    });
  });
});

describe('api.violations.list query params', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends serverUserId, not userId, so a single account is scoped by the server', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [], page: 1, pageSize: 10, total: 0, totalPages: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    const accountId = 'abc-123';
    await api.violations.list({ serverUserId: accountId, page: 2, pageSize: 10 });

    const requestedUrl = new URL(fetchSpy.mock.calls[0]?.[0] as string, 'http://localhost');
    expect(requestedUrl.searchParams.get('serverUserId')).toBe(accountId);
    expect(requestedUrl.searchParams.has('userId')).toBe(false);
  });
});

describe('api.library watch page', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends the browser timezone with everything that counts plays', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({})));
    const range = { period: '7d' } as const;

    await api.library.watch(['a'], undefined, range);
    await api.library.patterns(['a'], undefined, range);
    await api.library.topMovies(['a'], '7d');
    await api.library.topShows(['a'], '7d');

    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    const zones = fetchSpy.mock.calls.map(([url]) =>
      new URL(String(url), 'http://localhost').searchParams.get('timezone')
    );
    expect(zones).toEqual([timeZone, timeZone, timeZone, timeZone]);
  });
});

describe('api.sessions history filters', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends devices, formats and hidden short plays, a comma in a name escaped', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({})));
    const filters = {
      deviceKeys: ['["Den, 2", null]', 'den-id'],
      platforms: ['TV, 2019'],
      videoCodecs: ['HEVC', 'H264'],
      excludeShortSessions: true,
    };

    await api.sessions.history(filters);
    await api.sessions.historyAggregates(filters);

    for (const [url] of fetchSpy.mock.calls) {
      const sent = new URL(String(url), 'http://localhost').searchParams;
      expect(Object.fromEntries(sent)).toMatchObject({
        deviceKeys: '["Den%2C 2"%2C null],den-id',
        platforms: 'TV%2C 2019',
        videoCodecs: 'HEVC,H264',
        excludeShortSessions: 'true',
      });
    }
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('api.stats platforms and quality', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ask for music, as the charts beside them do', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json({ data: [] })));

    await api.stats.platforms({ period: 'month' });
    await api.stats.quality({ period: 'month' });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    for (const [url] of fetchSpy.mock.calls) {
      const sent = new URL(String(url), 'http://localhost').searchParams;
      expect(sent.get('includeMusic')).toBe('true');
    }
  });
});

describe('api.import.jellystat.upload', () => {
  class FakeXhr {
    static last: FakeXhr;
    upload: { onprogress?: (event: object) => void } = {};
    onload?: () => void;
    onerror?: () => void;
    status = 0;
    responseText = '';
    open = vi.fn();
    send = vi.fn();
    abort = vi.fn();
    getResponseHeader = () => 'application/json';
    constructor() {
      FakeXhr.last = this;
    }
    answer(status: number, body: unknown) {
      this.status = status;
      this.responseText = JSON.stringify(body);
      this.onload?.();
    }
  }

  const start = () => {
    const controller = new AbortController();
    const onProgress = vi.fn();
    const answer = api.import.jellystat.upload(new File(['[]'], 'backup.json'), {
      signal: controller.signal,
      onProgress,
    });
    return { controller, onProgress, answer, xhr: FakeXhr.last };
  };

  beforeEach(() => vi.stubGlobal('XMLHttpRequest', FakeXhr));
  afterEach(() => vi.unstubAllGlobals());

  it('reports whole percents and answers with the upload id', async () => {
    const { answer, onProgress, xhr } = start();
    expect(xhr.open).toHaveBeenCalledWith('POST', expect.stringMatching(/\/jellystat\/uploads$/));

    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 3 });
    xhr.answer(201, { uploadId: 'upload-1' });

    expect(onProgress).toHaveBeenCalledWith(33);
    await expect(answer).resolves.toEqual({ uploadId: 'upload-1' });
  });

  it('rejects a refused upload with its status and message', async () => {
    const { answer, xhr } = start();
    xhr.answer(413, { message: 'Backup file is larger than 500 MB' });

    await expect(answer).rejects.toMatchObject({
      name: 'ApiError',
      status: 413,
      message: 'Backup file is larger than 500 MB',
    });
  });

  it('stops sending when canceled, and rejects when the connection breaks', async () => {
    const { answer, controller, xhr } = start();
    controller.abort();
    expect(xhr.abort).toHaveBeenCalled();

    xhr.onerror?.();
    await expect(answer).rejects.toBeInstanceOf(TypeError);
  });
});

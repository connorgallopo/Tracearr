import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pickRestoreVersion } from '../restoreVersions.js';

describe('pickRestoreVersion', () => {
  const image = ['2.28.0', '2.28.1', '2.28.2', '2.28.3', '2.29.0', '2.29.1'];

  it('loads at the exact version when the server has it', () => {
    expect(pickRestoreVersion('2.28.3', image)).toEqual({ ok: true, loadAt: '2.28.3' });
  });

  it('loads at the nearest lower version with the same internal tables', () => {
    expect(pickRestoreVersion('2.28.5', image)).toEqual({ ok: true, loadAt: '2.28.3' });
  });

  it('loads at the nearest higher version when the group has no lower one', () => {
    expect(pickRestoreVersion('2.28.0', ['2.28.5', '2.28.2', '2.29.1'])).toEqual({
      ok: true,
      loadAt: '2.28.2',
    });
  });

  it('refuses a neighbor whose internal tables may differ', () => {
    expect(pickRestoreVersion('2.20.3', ['2.20.2', '2.29.1'])).toEqual({
      ok: false,
      reason: 'not_loadable',
      newest: '2.29.1',
    });
  });

  it('says when the backup is newer than anything the server has', () => {
    expect(pickRestoreVersion('2.28.3', ['2.9.0', '2.25.0', '2.24.0'])).toEqual({
      ok: false,
      reason: 'too_new',
      newest: '2.25.0',
    });
  });

  it('refuses a version it cannot read', () => {
    expect(pickRestoreVersion('unknown', image)).toEqual({
      ok: false,
      reason: 'unreadable',
      newest: '2.29.1',
    });
  });

  it('ignores development builds on the server', () => {
    expect(pickRestoreVersion('2.30.0', ['2.29.1', '2.30.0-dev'])).toEqual({
      ok: false,
      reason: 'too_new',
      newest: '2.29.1',
    });
  });

  it('refuses everything when the server has no TimescaleDB', () => {
    expect(pickRestoreVersion('2.28.3', [])).toEqual({
      ok: false,
      reason: 'not_loadable',
      newest: null,
    });
  });
});

describe('the all-in-one image', () => {
  const dockerfile = readFileSync(
    new URL('../../../../docker/Dockerfile.supervised', import.meta.url),
    'utf8'
  );
  const shipped = /^ARG TIMESCALEDB_VERSION=([\d.]+)/m.exec(dockerfile)?.[1] ?? '';
  const kept = /^ARG KEEP_TIMESCALEDB="(.*)"$/m.exec(dockerfile)?.[1]?.split(' ') ?? [];

  // Every version the image has had since Tracearr makes backups
  const everShipped = (
    '2.25.2 2.26.0 2.26.1 2.26.2 2.26.3 2.26.4 2.27.0 2.27.1 2.27.2 ' +
    '2.28.0 2.28.1 2.28.2 2.28.3 2.28.5 2.32.3'
  ).split(' ');

  it.each(everShipped)('loads a backup made at %s', (backup) => {
    expect(pickRestoreVersion(backup, [...kept, shipped])).toMatchObject({ ok: true });
  });

  it.each(['2.29.0', '2.29.1', '2.29.2', '2.29.3'])(
    'loads a backup that a Compose install made at %s',
    (backup) => {
      expect(pickRestoreVersion(backup, [...kept, shipped])).toEqual({
        ok: true,
        loadAt: '2.29.3',
      });
    }
  );

  it('ships a version that is in this list, so that its backups still load after the next one', () => {
    expect(everShipped).toContain(shipped);
  });
});

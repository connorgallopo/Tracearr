import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  NOTIFICATION_ONLY_TRIGGERS,
  TRIGGERS,
  TRIGGER_GROUPS,
  TRIGGER_INTRODUCED_IN,
  TRIGGER_TYPES,
  contextOf,
  contextSupplies,
  mediaAddedWaitMinutes,
  resolveVariable,
  triggerNodeSchema,
  variablesFor,
  VARIABLE_SAMPLES,
  type TriggerNode,
} from '../index.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const started = { id: id(1), type: 'session.started', enabled: true } as const;
const down = { id: id(2), type: 'server.down', enabled: true } as const;
const added = { id: id(3), type: 'media.added', enabled: true } as const;
const upgraded = { id: id(4), type: 'media.upgraded', enabled: true } as const;
const newDevice = { id: id(5), type: 'account.new_device', enabled: true } as const;
const trustChanged = { id: id(6), type: 'account.trust_changed', enabled: true } as const;

describe('trigger contexts', () => {
  it('walks the parent chain to say what a context supplies', () => {
    expect(contextSupplies('media', 'server')).toBe(true);
    expect(contextSupplies('media', 'account')).toBe(false);
    expect(contextSupplies('session', 'media')).toBe(false);
    expect(contextSupplies('session', 'account')).toBe(true);
    expect(contextSupplies('server', 'server')).toBe(true);
    expect(contextSupplies('install', 'server')).toBe(false);
  });

  it('meets a media trigger and a session one at the server they share', () => {
    expect(contextOf([started, added])).toBe('server');
    expect(contextOf([added, upgraded])).toBe('media');
    expect(contextOf([added])).toBe('media');
    expect(contextOf([started, down])).toBe('server');
  });

  it('meets a new-device trigger with the account it sits under and the server beyond it', () => {
    expect(contextOf([newDevice])).toBe('session');
    expect(contextOf([newDevice, trustChanged])).toBe('account');
    expect(contextOf([newDevice, added])).toBe('server');
  });

  it('lists every catalog key', () => {
    expect(TRIGGER_TYPES).toEqual(Object.keys(TRIGGERS));
  });

  it('ignores disabled triggers', () => {
    expect(contextOf([started, { ...down, enabled: false }])).toBe('session');
    expect(contextOf([{ ...started, enabled: false }])).toBeNull();
    expect(variablesFor([started, { ...down, enabled: false }])).toContain('user.username');
  });

  it('offers no variables when nothing is enabled', () => {
    expect(variablesFor([])).toEqual([]);
  });

  it('offers the stream variables only where a whole stream is in hand', () => {
    expect(variablesFor([started])).toContain('session.sourceDynamicRange');
    expect(variablesFor([started])).toContain('session.episodeNumber');
    expect(variablesFor([newDevice])).not.toContain('session.sourceDynamicRange');
    // An automation on both renders whichever fired, so it keeps only the shared names
    expect(variablesFor([started, newDevice])).not.toContain('session.episodeNumber');
    expect(variablesFor([started, newDevice])).toContain('session.mediaTitle');
  });
});

describe('server triggers', () => {
  it('offers how long the server was down once it is back, never while it is down', () => {
    const up = { id: id(7), type: 'server.up', enabled: true } as const;
    expect(variablesFor([up])).toContain('server.downFor');
    expect(variablesFor([down])).not.toContain('server.downFor');
    expect(variablesFor([down, up])).not.toContain('server.downFor');
  });
});

describe('download trigger', () => {
  it('sits in the account context under accounts and may record a violation', () => {
    expect(TRIGGER_TYPES).toContain('account.media_downloaded');
    expect(TRIGGERS['account.media_downloaded'].context).toBe('account');
    expect(TRIGGERS['account.media_downloaded'].group).toBe('accounts');
    expect(TRIGGERS['account.media_downloaded'].variables).toContain('download.last24h');
    expect(NOTIFICATION_ONLY_TRIGGERS).not.toContain('account.media_downloaded');
  });
});

describe('played for trigger', () => {
  const node = { id: randomUUID(), enabled: true, type: 'session.played_for' };

  it('accepts a played_for node and bounds its minutes', () => {
    expect(
      triggerNodeSchema.safeParse({ ...node, params: { minutes: 240, pauseResets: true } }).success
    ).toBe(true);
    expect(
      triggerNodeSchema.safeParse({ ...node, params: { minutes: 0, pauseResets: true } }).success
    ).toBe(false);
    expect(
      triggerNodeSchema.safeParse({ ...node, params: { minutes: 1441, pauseResets: false } })
        .success
    ).toBe(false);
    expect(triggerNodeSchema.safeParse({ ...node, params: { minutes: 240 } }).success).toBe(false);
    expect(triggerNodeSchema.safeParse(node).success).toBe(false);
  });

  it('offers the stream variables and minutes, and dates the trigger to 3.4.0', () => {
    expect(TRIGGERS['session.played_for'].variables).toContain('minutes');
    expect(TRIGGERS['session.played_for'].context).toBe('session');
    expect(TRIGGER_INTRODUCED_IN['session.played_for']).toBe('3.4.0');
  });
});

describe('newsletter triggers', () => {
  it('sit in the install context under the notifications group and offer the send variables', () => {
    expect(TRIGGERS['newsletter.sent']).toEqual({
      context: 'install',
      group: 'notifications',
      variables: [
        'newsletter.name',
        'newsletter.outcome',
        'newsletter.recipientCount',
        'newsletter.error',
      ],
    });
    expect(TRIGGERS['newsletter.failed'].context).toBe('install');
    expect(TRIGGER_GROUPS).toContain('notifications');
    expect(contextOf([{ id: id(7), type: 'newsletter.failed', enabled: true }])).toBe('install');
  });
});

describe('template variables', () => {
  it('names the tracearr update versions like the other update triggers', () => {
    expect(TRIGGERS['tracearr.update_available'].variables).toEqual([
      'installedVersion',
      'latestVersion',
      'releaseUrl',
    ]);
  });

  it('resolves the old names to the new ones and leaves the rest alone', () => {
    expect(resolveVariable('current')).toBe('installedVersion');
    expect(resolveVariable('latest')).toBe('latestVersion');
    expect(resolveVariable('toString')).toBe('toString');
    expect(resolveVariable('user.username')).toBe('user.username');
  });

  it('has a non-empty sample for every variable a trigger offers', () => {
    for (const type of TRIGGER_TYPES) {
      for (const name of TRIGGERS[type].variables) {
        expect(VARIABLE_SAMPLES[name]).not.toBe('');
      }
    }
  });
});

describe('media added wait', () => {
  const withWait = (waitMinutes: number) => ({ ...added, params: { waitMinutes } });

  it('takes a trigger with no params or a wait from 0 to 5 minutes', () => {
    expect(triggerNodeSchema.safeParse(added).success).toBe(true);
    expect(triggerNodeSchema.safeParse(withWait(0)).success).toBe(true);
    expect(triggerNodeSchema.safeParse(withWait(5)).success).toBe(true);
  });

  it('rejects a wait outside the range, a fraction, or a stray param', () => {
    for (const waitMinutes of [-1, 6, 1.5]) {
      expect(triggerNodeSchema.safeParse(withWait(waitMinutes)).success).toBe(false);
    }
    expect(
      triggerNodeSchema.safeParse({ ...added, params: { waitMinutes: 2, extra: 1 } }).success
    ).toBe(false);
  });

  it('reads two minutes when the trigger carries no wait', () => {
    const bare: Extract<TriggerNode, { type: 'media.added' }> = added;
    expect(mediaAddedWaitMinutes(bare)).toBe(2);
    expect(mediaAddedWaitMinutes(withWait(0))).toBe(0);
    expect(mediaAddedWaitMinutes(withWait(5))).toBe(5);
  });
});

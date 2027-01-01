import { describe, it, expect } from 'vitest';
import {
  describeViolationFinding,
  formatEvidenceDescription,
  formatUserList,
  getViolationDescription,
} from '../violations.js';
import type { GroupEvidence, ViolationWithDetails } from '../types.js';

describe('formatUserList', () => {
  it('returns "no users" for empty input', () => {
    expect(formatUserList([], {})).toBe('no users');
  });

  it('joins resolved names with ", "', () => {
    const names = { 'id-1': 'Alice', 'id-2': 'Bob' };
    expect(formatUserList(['id-1', 'id-2'], names)).toBe('Alice, Bob');
  });

  it('falls back to "unknown user" for missing id', () => {
    expect(formatUserList(['id-missing'], {})).toBe('unknown user');
  });

  it('mixes resolved and unresolved names', () => {
    const names = { 'id-1': 'Alice' };
    expect(formatUserList(['id-1', 'id-missing'], names)).toBe('Alice, unknown user');
  });

  it('shows all names when count is at the max', () => {
    const names = { a: 'A', b: 'B', c: 'C' };
    expect(formatUserList(['a', 'b', 'c'], names, { max: 3 })).toBe('A, B, C');
  });

  it('truncates with "+N more" when count exceeds max', () => {
    const names = { a: 'A', b: 'B', c: 'C', d: 'D' };
    expect(formatUserList(['a', 'b', 'c', 'd'], names, { max: 2 })).toBe('A, B +2 more');
  });

  it('works with a single id', () => {
    expect(formatUserList(['x'], { x: 'Xavier' })).toBe('Xavier');
  });
});

describe('formatEvidenceDescription (count behavior preserved)', () => {
  it('emits count text for user_id not_in condition', () => {
    const evidence: GroupEvidence[] = [
      {
        groupIndex: 0,
        matched: true,
        conditions: [
          {
            field: 'user_id',
            operator: 'not_in',
            threshold: ['id-1', 'id-2', 'id-3'],
            actual: 'some-id',
            matched: true,
          },
        ],
      },
    ];

    const result = formatEvidenceDescription(evidence);
    expect(result).toContain('3 excluded users');
    expect(result).not.toContain('id-1');
  });

  it('emits singular for one excluded user', () => {
    const evidence: GroupEvidence[] = [
      {
        groupIndex: 0,
        matched: true,
        conditions: [
          {
            field: 'user_id',
            operator: 'in',
            threshold: ['id-1'],
            actual: 'other-id',
            matched: true,
          },
        ],
      },
    ];

    const result = formatEvidenceDescription(evidence);
    expect(result).toContain('1 excluded user');
  });
});

describe('formatEvidenceDescription', () => {
  const describeAll = (
    conditions: Pick<
      GroupEvidence['conditions'][number],
      'field' | 'operator' | 'threshold' | 'actual'
    >[],
    unitSystem?: 'metric' | 'imperial'
  ) =>
    formatEvidenceDescription(
      [
        {
          groupIndex: 0,
          matched: true,
          conditions: conditions.map((condition) => ({ ...condition, matched: true })),
        },
      ],
      unitSystem
    );

  it('says what happened and what the limit was', () => {
    expect(
      describeAll([
        { field: 'concurrent_streams', operator: 'gt', threshold: 2, actual: 4 },
        { field: 'is_local_network', operator: 'eq', threshold: false, actual: false },
      ])
    ).toBe('4 streams at once (limit 2), Not on the local network');
  });

  it('gives the limit in the same unit as the value', () => {
    const travel = [
      { field: 'travel_speed_kmh', operator: 'gt', threshold: 900, actual: 2140 },
    ] as const;
    expect(describeAll([...travel])).toBe('Traveled at 2140 km/h (limit 900 km/h)');
    expect(describeAll([...travel], 'imperial')).toBe('Traveled at 1330 mph (limit 559 mph)');
  });

  it('names a value without repeating a list of allowed ones', () => {
    expect(
      describeAll([{ field: 'country', operator: 'not_in', threshold: ['US', 'CA'], actual: 'MY' }])
    ).toBe('Country: MY');
  });
});

describe('describeViolationFinding', () => {
  const hit = (type: string | null, data: Record<string, unknown>) =>
    ({ rule: { id: 'r', name: 'My rule', type }, data }) as ViolationWithDetails;
  const evidence = (matched: boolean): GroupEvidence[] => [
    {
      groupIndex: 0,
      matched,
      conditions: [
        { field: 'travel_speed_kmh', operator: 'gt', threshold: 500, actual: 912.35, matched },
      ],
    },
  ];

  it.each<[string, string | null, Record<string, unknown>, string | null]>([
    ['evidence', null, { evidence: evidence(true) }, 'Traveled at 567 mph (limit 311 mph)'],
    ['a message', null, { message: 'Paused too long' }, 'Paused too long'],
    ['no matched condition', null, { evidence: evidence(false) }, null],
    ['nothing measured', null, {}, null],
    [
      'travel by an old rule',
      'impossible_travel',
      {
        previousLocation: { lat: 51.5, lon: -0.13 },
        currentLocation: { lat: 40.71, lon: -74.01 },
        calculatedSpeed: 912.35,
      },
      'Traveled from 51.50°, -0.13° to 40.71°, -74.01° at 567 mph',
    ],
    [
      'locations of an old rule',
      'simultaneous_locations',
      {
        locations: [
          { lat: 51.5, lon: -0.13 },
          { city: 'Oslo', country: 'NO' },
        ],
      },
      'Active from 2 locations: 51.50°, -0.13°, Oslo, NO',
    ],
    [
      'streams of an old rule',
      'concurrent_streams',
      { activeStreamCount: 3, maxAllowedStreams: 2 },
      '3 concurrent streams (limit: 2)',
    ],
    [
      'addresses of an old rule',
      'device_velocity',
      { uniqueIpCount: 6, windowHours: 24 },
      '6 different IPs used in 24h window',
    ],
  ])('tells %s', (_name, type, data, text) => {
    expect(describeViolationFinding(hit(type, data), 'imperial')).toBe(text);
  });

  it('names the people of a user list when their names are known', () => {
    const ids = Array.from({ length: 200 }, (_, i) => `id-${i}`);
    const listed = hit(null, {
      evidence: [
        {
          groupIndex: 0,
          matched: true,
          conditions: [
            { field: 'user_id', operator: 'not_in', threshold: ids, actual: 'Ann', matched: true },
          ],
        },
      ],
    });
    const names = Object.fromEntries(ids.map((id, i) => [id, `P${i}`]));
    const first = Array.from({ length: 15 }, (_, i) => `P${i}`).join(', ');

    expect(describeViolationFinding(listed, 'metric', { userNames: names })).toBe(
      `User: Ann (not in ${first} +185 more)`
    );
    expect(describeViolationFinding(listed)).toBe('User: Ann (200 excluded users)');
  });

  type Compared = Pick<
    GroupEvidence['conditions'][number],
    'field' | 'operator' | 'threshold' | 'actual'
  >;
  const uuid = '0b9f6a52-5c1e-4a63-9d0e-2f4f4d1c7a10';
  const many = Array.from({ length: 18 }, (_, i) => `C${i}`);

  it.each<[Compared, string]>([
    [
      { field: 'country', operator: 'not_in', threshold: ['US', 'CA'], actual: 'BR' },
      'Country: BR (not in US, CA)',
    ],
    [
      { field: 'platform', operator: 'in', threshold: many, actual: 'C0' },
      `Platform: C0 (in ${many.slice(0, 15).join(', ')} +3 more)`,
    ],
    [
      { field: 'ip_in_range', operator: 'eq', threshold: '10.0.0.0/8', actual: '10.1.2.3' },
      'IP Range: 10.1.2.3 (= 10.0.0.0/8)',
    ],
    [
      { field: 'media_type', operator: 'eq', threshold: 'movie', actual: 'movie' },
      'Media Type: movie',
    ],
    [{ field: 'server_id', operator: 'in', threshold: [uuid], actual: uuid }, 'Server: Basement'],
    [
      {
        field: 'download_bytes_in_window',
        operator: 'gt',
        threshold: 50,
        actual: 52.34567890123,
      },
      'Downloaded 52.3 GB (limit 50 GB)',
    ],
    [
      { field: 'file_size_after', operator: 'gte', threshold: 40, actual: 41.06 },
      'File Size 41.1 GB (40 GB or more)',
    ],
  ])('says what a value was compared with when asked: %j', (condition, text) => {
    const compared = {
      ...hit(null, {
        evidence: [{ groupIndex: 0, matched: true, conditions: [{ ...condition, matched: true }] }],
      }),
      server: { id: uuid, name: 'Basement', type: 'plex' as const },
    };
    expect(describeViolationFinding(compared, 'metric', { withLists: true })).toBe(text);
  });

  it('leaves the rule name to the page when there is nothing to tell', () => {
    expect(getViolationDescription(hit(null, {}))).toBe('Triggered rule: My rule');
    expect(getViolationDescription(hit(null, { evidence: [] }))).toBe('Rule conditions matched');
    expect(getViolationDescription(hit('unknown_type', {}))).toBe('Rule violation detected');
  });
});

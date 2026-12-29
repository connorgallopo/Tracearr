import { describe, expect, it } from 'vitest';
import { historyQuerySchema, joinListParam, splitListParam } from '../index.js';

describe('list params', () => {
  it.each([
    [['den', 'attic'], 'den,attic'],
    [['["Den, 2", null]', '50%2C'], '["Den%2C 2"%2C null],50%252C'],
  ])('keeps %j apart', (values, param) => {
    expect(joinListParam(values)).toBe(param);
    expect(splitListParam(param)).toEqual(values);
  });

  it('leaves a value alone that nobody escaped', () => {
    expect(splitListParam('100%,Android TV')).toEqual(['100%', 'Android TV']);
  });
});

describe('historyQuerySchema', () => {
  it('reads devices, platforms and formats as lists', () => {
    expect(
      historyQuerySchema.parse({
        deviceKeys: '["Den%2C 2"%2C null],den-id',
        platforms: 'TV%2C 2019',
        videoCodecs: 'HEVC,H264',
      })
    ).toMatchObject({
      deviceKeys: ['["Den, 2", null]', 'den-id'],
      platforms: ['TV, 2019'],
      videoCodecs: ['HEVC', 'H264'],
    });
  });
});

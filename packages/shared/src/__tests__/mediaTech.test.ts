import { describe, expect, it } from 'vitest';
import { formatAudioChannels, formatMediaTech } from '../constants.js';

const CODEC_NAMES: Record<string, string[]> = {
  HEVC: ['hevc', 'H265', 'x265', 'hev1'],
  'H.264': ['H264', 'avc', 'avc1', 'x264'],
  AV1: ['av1', 'av01'],
  'MPEG-4': ['mpeg4', 'mp4v', 'xvid'],
  'MPEG-2': ['mpeg2video', 'h262'],
  'VC-1': ['vc1', 'wmv3'],
  WMV: ['wmv2'],
  ProRes: ['prores_ks'],
  AAC: ['aac', 'aac_latm', 'he-aac'],
  AC3: ['AC3', 'ac-3', 'a52'],
  EAC3: ['EAC3', 'EC-3', 'e-ac-3', 'ddp'],
  TrueHD: ['TRUEHD', 'mlp'],
  DTS: ['dts', 'dca'],
  'DTS-HD': ['DTS-HD', 'dtshd'],
  'DTS-HD MA': ['dts-hd ma', 'DCA-MA', 'dtshd_ma'],
  'DTS-HD HRA': ['dts-hd hra', 'dtshd_hra'],
  PCM: ['pcm_s24le', 'pcm_bluray', 'lpcm'],
  WMA: ['wmav2'],
  'WMA Pro': ['wmapro'],
  COOK: ['cook'],
};

describe('formatMediaTech', () => {
  it.each(Object.entries(CODEC_NAMES))('gives every spelling of %s one name', (name, spellings) => {
    expect(spellings.map(formatMediaTech)).toEqual(spellings.map(() => name));
    expect(formatMediaTech(name)).toBe(name);
  });
});

describe('formatAudioChannels', () => {
  it.each([
    [null, null],
    [0, null],
    [1, 'Mono'],
    [2, 'Stereo'],
    [3, '2.1'],
    [6, '5.1'],
    [7, '6.1'],
    [8, '7.1'],
    [12, '7.1.4'],
    [14, '14ch'],
  ])('names %s channels %s', (channels, name) => {
    expect(formatAudioChannels(channels)).toBe(name);
  });
});

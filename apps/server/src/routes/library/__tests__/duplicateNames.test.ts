import { describe, it, expect } from 'vitest';
import { readFilmName } from '../duplicateNames.js';

const YEAR = 2023;
const key = (title: string) => readFilmName(title, YEAR).key;

describe('readFilmName', () => {
  it.each([
    ['Amber Coast', 'Amber.Coast.2023.720p.x264'],
    ['Amber Coast (2023)', 'amber coast - 1080p BluRay'],
    ['Amber Coast 4K', 'Amber Coast WEB-DL 2160p HEVC'],
    ["Harbor's End", 'Harbors End'],
    ['Café Orpheus', 'Cafe Orpheus'],
    ['Søren in Łódź', 'Soren in Lodz'],
    ['Αθήνα', 'Αθηνα'],
  ])('%s and %s are equal', (first, second) => {
    expect(key(second)).toBe(key(first));
  });

  it.each([
    // Words behind the year or a release word
    ['Harbor Conference 2023 Web Security', 'Harbor Conference 2023 Web Design'],
    ['Harbor Conference 2023 3D Printing', 'Harbor Conference 2023 3D Scanning'],
    ['Festival 2023 German Poetry', 'Festival 2023 German Cinema'],
    ['Lake Band 2023 1080p Oslo', 'Lake Band 2023 1080p Bergen'],
    ['Kochkurs 2023 HD Teil 1', 'Kochkurs 2023 HD Teil 2'],
    ['Garden Tour 2023 HD - Roses', 'Garden Tour 2023 HD - Tulips'],
    // Marks and signs
    ['ハハ', 'パパ'],
    ['かき', 'がき'],
    ['दिन', 'दान'],
    ['ปา', 'ป่า'],
    ['Мой город', 'Мои город'],
    ['Learn C', 'Learn C++'],
    ['Learn C', 'Learn C#'],
    ['Party 🎂', 'Party 🎉'],
    ['Här', 'Haer'],
    // Different words of one sort
    ['Camera Test HDR', 'Camera Test SDR'],
    ['Camera Test 30fps', 'Camera Test 60fps'],
    ['Kurs HD Web', 'Kurs HD English'],
    ['Learn Modeling', 'Learn Modeling 3D'],
    // Articles, editions, numbers
    ['Plan A', 'Plan'],
    ['Man', 'A Man'],
    ['No One', 'No 1'],
    ['Amber Coast', 'Amber Coast Extended'],
    ['Winter War Part 1', 'Winter War Part 2'],
    ['Version 2.5', 'Version 25'],
    ['Recording 2023-07-14 08-30', 'Recording 2023-07-14 20-15'],
    // 4 July or 7 April
    ['Clip 2023-07-04', 'Clip 07.04.2023'],
    ['Copper Sky 2019', 'Copper Sky'],
  ])('%s and %s differ', (first, second) => {
    expect(key(second)).not.toBe(key(first));
  });

  it.each([
    'IMG_1234',
    'MVI_0001',
    'PXL_20230714_083011123',
    'VID-20230714-WA0001',
    '20230714_083011',
    'Clip 14.07.2023',
    'Chapter 3',
    'Part 2 (2023)',
    'Teil eins',
    '1080p',
    '...',
  ])('%s says nothing', (title) => {
    expect(readFilmName(title, YEAR).saysSomething).toBe(false);
  });

  it.each(['Orpheus', 'दिन', '2023-07-14 Birthday', 'Scene of the Harbor'])(
    '%s says something',
    (title) => {
      expect(readFilmName(title, YEAR).saysSomething).toBe(true);
    }
  );
});

import { describe, expect, it } from 'vitest';
import { COMPANY_DIRECTORY_MAX_AGE_MS, formatDirectoryAge, isCompanyDirectoryFresh } from './company-directory-freshness';
import { companyNameWords } from './company-name';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');

describe('isCompanyDirectoryFresh', () => {
  it('is false when the directory was never refreshed', () => {
    expect(isCompanyDirectoryFresh(null, NOW)).toBe(false);
  });
  it('is false for an unparseable timestamp', () => {
    expect(isCompanyDirectoryFresh('not a date', NOW)).toBe(false);
  });
  it('is true within the max age', () => {
    expect(isCompanyDirectoryFresh(new Date(NOW - 60 * 60 * 1000).toISOString(), NOW)).toBe(true);
  });
  it('is false past the max age', () => {
    expect(isCompanyDirectoryFresh(new Date(NOW - COMPANY_DIRECTORY_MAX_AGE_MS - 1).toISOString(), NOW)).toBe(false);
  });
});

describe('formatDirectoryAge', () => {
  it('formats each range', () => {
    expect(formatDirectoryAge(null, NOW)).toBe('never');
    expect(formatDirectoryAge(new Date(NOW - 10_000).toISOString(), NOW)).toBe('just now');
    expect(formatDirectoryAge(new Date(NOW - 5 * 60_000).toISOString(), NOW)).toBe('5m ago');
    expect(formatDirectoryAge(new Date(NOW - 3 * 3_600_000).toISOString(), NOW)).toBe('3h ago');
    expect(formatDirectoryAge(new Date(NOW - 50 * 3_600_000).toISOString(), NOW)).toBe('2d ago');
  });
});

describe('companyNameWords', () => {
  it('splits the raw name, not the separator-free normalized key', () => {
    expect(companyNameWords('Santos Bakeshop')).toEqual(['santos', 'bakeshop']);
  });
  it('drops common business words and short words', () => {
    expect(companyNameWords('ABC Trading Corp.')).toEqual(['abc']);
    expect(companyNameWords('JM Hardware & Supply')).toEqual([]);
  });
  it('de-duplicates', () => {
    expect(companyNameWords('Oracle Oracle Petroleum')).toEqual(['oracle', 'petroleum']);
  });
});

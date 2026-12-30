import { describe, it, expect } from 'vitest';
import {
  abhaProblem,
  formatAbha,
  idNumberProblem,
  maskIdNumber,
  normaliseIdNumber,
  passesVerhoeff,
} from '../../../src/shared/identity-documents';

describe('identity documents', () => {
  it('normalises what people type between groups', () => {
    expect(normaliseIdNumber(' abcde 1234f ')).toBe('ABCDE1234F');
    expect(normaliseIdNumber('2341-2341-2346')).toBe('234123412346');
    expect(normaliseIdNumber('MH-12/2011.0012345')).toBe('MH1220110012345');
  });

  describe('Aadhaar', () => {
    it('accepts a number with a valid check digit', () => {
      expect(passesVerhoeff('234123412346')).toBe(true);
      expect(idNumberProblem('aadhaar', '234123412346')).toBeNull();
    });

    // The check digit is what lets the desk catch a slip before it is filed.
    it('catches a single mistyped digit', () => {
      expect(idNumberProblem('aadhaar', '234123412345')).toMatch(/mistyped digit/);
    });

    it('catches two neighbouring digits swapped', () => {
      expect(idNumberProblem('aadhaar', '243123412346')).toMatch(/mistyped digit/);
    });

    it('refuses the wrong length and a leading 0 or 1', () => {
      expect(idNumberProblem('aadhaar', '23412341234')).toMatch(/12 digits/);
      expect(idNumberProblem('aadhaar', '134123412346')).toMatch(/never start with 0 or 1/);
    });
  });

  it.each([
    ['pan', 'ABCDE1234F', 'ABCD1234F'],
    ['passport', 'K1234567', 'K123456'],
    ['voter_id', 'ABC1234567', 'AB12345678'],
    ['driving_licence', 'MH1220110012345', '1220110012345'],
    ['other', 'EMP42', 'X'],
  ] as const)('checks the shape of a %s number', (type, good, bad) => {
    expect(idNumberProblem(type, good)).toBeNull();
    expect(idNumberProblem(type, bad)).not.toBeNull();
  });

  it('asks for the number when the type is chosen but the number is blank', () => {
    expect(idNumberProblem('pan', '')).toBe('Enter the PAN card number');
  });

  describe('ABHA', () => {
    it('takes 14 digits however they are grouped, and prints them the standard way', () => {
      expect(abhaProblem('12 3456 7890 1234')).toBeNull();
      expect(formatAbha('12345678901234')).toBe('12-3456-7890-1234');
      expect(formatAbha(' 12-3456-7890-1234 ')).toBe('12-3456-7890-1234');
    });

    it('refuses anything that is not 14 digits', () => {
      expect(abhaProblem('12-3456-7890-123')).toMatch(/14 digits/);
      expect(abhaProblem('name@abdm')).toMatch(/14 digits/);
    });
  });

  it('masks all but the last four characters for logs', () => {
    expect(maskIdNumber('234123412346')).toBe('••••2346');
    expect(maskIdNumber('12-3456-7890-1234')).toBe('••••1234');
    expect(maskIdNumber(null)).toBeNull();
  });
});

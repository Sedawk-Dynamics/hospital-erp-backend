import { describe, it, expect } from 'vitest';
import {
  editDistance,
  looksLikeSamePerson,
  nameMatch,
  rankMatches,
  scoreMatch,
  soundKey,
  wordMatchScore,
} from '../../../src/shared/patient-name-match';

// Gap 031: the desk types names the way they sound.

describe('soundKey', () => {
  it.each([
    ['verma', 'varma'],
    ['sharma', 'sarma'],
    ['das', 'dass'],
    ['lakshmi', 'laxmi'],
    ['jyoti', 'jyothi'],
    ['chaudhary', 'choudhury'],
    ['zaheer', 'jaheer'],
    ['vikram', 'wikram'],
  ])('gives %s and %s the same key', (a, b) => {
    expect(soundKey(a)).toBe(soundKey(b));
  });

  it('keeps different names apart', () => {
    expect(soundKey('ravi')).not.toBe(soundKey('rupa'));
    expect(soundKey('mohan')).not.toBe(soundKey('sohan'));
  });
});

describe('editDistance', () => {
  it('counts a swapped pair of letters as one edit', () => {
    expect(editDistance('mohna', 'mohan')).toBe(1);
  });

  it('stops counting past the limit', () => {
    expect(editDistance('abcdefgh', 'zyxwvuts', 2)).toBeGreaterThan(2);
  });
});

describe('wordMatchScore', () => {
  it('ranks exact over the start of a word over a sound-alike over a typo', () => {
    expect(wordMatchScore('verma', 'verma')).toBe(1);
    expect(wordMatchScore('ver', 'verma')).toBe(0.9);
    expect(wordMatchScore('varma', 'verma')).toBe(0.8);
    expect(wordMatchScore('sunila', 'sunita')).toBe(0.75);
  });

  it('does not treat short names that only share consonants as the same', () => {
    // ram and rima both reduce to "rm".
    expect(wordMatchScore('ram', 'rima')).toBe(0);
  });

  it('accepts one typo in a word still being typed', () => {
    expect(wordMatchScore('mohn', 'mohan')).toBeGreaterThan(0);
  });

  it('rejects an unrelated word', () => {
    expect(wordMatchScore('kumar', 'verma')).toBe(0);
  });
});

describe('nameMatch', () => {
  it('finds Priya Verma when Priya Varma is typed', () => {
    expect(nameMatch('priya varma', 'Priya', 'Verma').kind).toBe('similar');
  });

  it('finds Mohan Das when Mohan Dass is typed', () => {
    expect(nameMatch('mohan dass', 'Mohan', 'Das').kind).toBe('similar');
  });

  it('does not care about word order', () => {
    expect(nameMatch('verma priya', 'Priya', 'Verma').kind).toBe('prefix');
  });

  it('says exact only for the whole name', () => {
    expect(nameMatch('priya verma', 'Priya', 'Verma').kind).toBe('exact');
    expect(nameMatch('priya', 'Priya', 'Verma').kind).toBe('prefix');
  });

  it('needs every typed word to match', () => {
    expect(nameMatch('priya kumar', 'Priya', 'Verma').kind).toBe('none');
  });
});

const row = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  mrn: 'MRN-20261209-0002',
  firstName: 'Priya',
  lastName: 'Verma',
  phone: '+91 98100 28002',
  abhaNumber: '12-3456-7890-1234',
  ...over,
});

describe('scoreMatch', () => {
  it('matches the MRN exactly, ahead of everything', () => {
    expect(scoreMatch('mrn-20261209-0002', row())).toMatchObject({ matchedBy: 'mrn', tier: 0 });
  });

  it('finds a record by the MRN of a duplicate merged into it', () => {
    const r = scoreMatch('MRN-OLD-1', row({ oldMrns: ['MRN-OLD-1'] }));
    expect(r).toMatchObject({ matchedBy: 'old_mrn', tier: 0, oldMrn: 'MRN-OLD-1' });
  });

  it('matches a phone number with or without the country code', () => {
    expect(scoreMatch('9810028002', row())).toMatchObject({ matchedBy: 'phone', tier: 1 });
    expect(scoreMatch('+91-9810028002', row())).toMatchObject({ matchedBy: 'phone', tier: 1 });
  });

  it('matches an ABHA number however it is written', () => {
    expect(scoreMatch('12345678901234', row())).toMatchObject({ matchedBy: 'abha', tier: 1 });
  });

  it('puts an exact name ahead of a close spelling', () => {
    expect(scoreMatch('Priya Verma', row())).toMatchObject({ matchedBy: 'name', tier: 2 });
    expect(scoreMatch('Priya Varma', row())).toMatchObject({ matchedBy: 'similar_name', tier: 4 });
  });

  it('drops a fuzzy candidate that is not really the name', () => {
    expect(scoreMatch('Kumar', row())).toBeNull();
  });

  it('keeps a row the literal search found, even when the rules cannot say why', () => {
    expect(scoreMatch('Kumar', row(), true)).toMatchObject({ matchedBy: 'other', tier: 3 });
  });
});

describe('rankMatches', () => {
  it('orders identifiers, then exact names, then partial, then similar', () => {
    const ranked = rankMatches('priya verma', [
      row({ id: 'similar', firstName: 'Priya', lastName: 'Varma' }),
      row({ id: 'partial', firstName: 'Priyanka', lastName: 'Verma' }),
      row({ id: 'exact', firstName: 'Priya', lastName: 'Verma' }),
    ]);
    expect(ranked.map((r) => r.id)).toEqual(['exact', 'partial', 'similar']);
  });

  it('puts the patient seen most recently first among equals', () => {
    const ranked = rankMatches('priya verma', [
      row({ id: 'older', lastVisitAt: '2026-01-01' }),
      row({ id: 'recent', lastVisitAt: '2026-12-01' }),
    ]);
    expect(ranked.map((r) => r.id)).toEqual(['recent', 'older']);
  });
});

describe('looksLikeSamePerson', () => {
  const a = { firstName: 'Priya', lastName: 'Verma', dateOfBirth: '1992-03-04', phone: '9810028002' };

  it('is likely with a similar name and the same date of birth', () => {
    const r = looksLikeSamePerson(a, { firstName: 'Priya', lastName: 'Varma', dateOfBirth: '1992-03-04', phone: null });
    expect(r.likely).toBe(true);
    expect(r.reasons).toEqual(expect.arrayContaining(['similar name', 'same date of birth']));
  });

  it('is not likely on a similar name alone', () => {
    expect(looksLikeSamePerson(a, { firstName: 'Priya', lastName: 'Varma', dateOfBirth: '1980-01-01' }).likely).toBe(false);
  });

  it('keeps a family on one phone apart', () => {
    expect(
      looksLikeSamePerson(a, { firstName: 'Rohan', lastName: 'Verma', dateOfBirth: '2015-06-01', phone: '9810028002' }).likely,
    ).toBe(false);
  });

  it('keeps twins of different sexes apart, even one letter apart on one phone', () => {
    const r = looksLikeSamePerson(
      { firstName: 'Aman', lastName: 'Verma', dateOfBirth: '2015-06-01', gender: 'male', phone: '9810028002' },
      { firstName: 'Amani', lastName: 'Verma', dateOfBirth: '2015-06-01', gender: 'female', phone: '9810028002' },
    );
    expect(r.reasons).toEqual(expect.arrayContaining(['similar name', 'same date of birth', 'same phone']));
    expect(r.likely).toBe(false);
  });

  it('does not read a blank or "other" gender as a difference', () => {
    const b = { firstName: 'Priya', lastName: 'Varma', dateOfBirth: '1992-03-04' };
    expect(looksLikeSamePerson({ ...a, gender: 'female' }, { ...b, gender: null }).likely).toBe(true);
    expect(looksLikeSamePerson({ ...a, gender: 'female' }, { ...b, gender: 'other' }).likely).toBe(true);
  });

  it('still trusts the same ABHA number over a recorded gender', () => {
    expect(
      looksLikeSamePerson(
        { ...a, gender: 'female', abhaNumber: '12345678901234' },
        { firstName: 'Priya', lastName: 'Verma', gender: 'male', abhaNumber: '12-3456-7890-1234' },
      ).likely,
    ).toBe(true);
  });

  it('is likely on the same ABHA number alone', () => {
    expect(
      looksLikeSamePerson(
        { ...a, abhaNumber: '12-3456-7890-1234' },
        { firstName: 'P', lastName: 'V', abhaNumber: '12345678901234' },
      ).likely,
    ).toBe(true);
  });
});

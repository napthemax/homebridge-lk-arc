import { describe, expect, it } from 'vitest';
import { maskSecrets, truncate } from '../src/redact';

const SECRET = 'Tr1cky"pa/ss\\wörd😀';

function jsonEscaped(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

function unicodeEscaped(value: string, upper = false): string {
  return [...value].map((char) => {
    const units = char.length === 2 ? [char.charCodeAt(0), char.charCodeAt(1)] : [char.charCodeAt(0)];
    return units.map((unit) => {
      const hex = unit.toString(16).padStart(4, '0');
      return `\\u${upper ? hex.toUpperCase() : hex}`;
    }).join('');
  }).join('');
}

describe('maskSecrets', () => {
  it('masks a secret verbatim and after one or two rounds of JSON escaping', () => {
    const once = jsonEscaped(SECRET);
    const twice = jsonEscaped(once);
    expect(once).not.toBe(SECRET);
    expect(twice).not.toBe(once);
    for (const form of [SECRET, once, twice]) {
      const out = maskSecrets(`before ${form} after`, [SECRET]);
      expect(out).toBe('before *** after');
    }
  });

  it('masks \\/ and \\uXXXX escaped forms', () => {
    const slashed = jsonEscaped(SECRET).replace('/', '\\/');
    expect(maskSecrets(`x ${slashed} y`, [SECRET])).toBe('x *** y');
    expect(maskSecrets(`x ${unicodeEscaped(SECRET)} y`, [SECRET])).toBe('x *** y');
    expect(maskSecrets(`x ${unicodeEscaped(SECRET, true)} y`, [SECRET])).toBe('x *** y');
    const mixed = 'Tr1cky\\u0022pa\\/ss\\\\w\\u00f6rd\\ud83d\\ude00';
    expect(maskSecrets(`x ${mixed} y`, [SECRET])).toBe('x *** y');
  });

  it('masks known token fields even when the value contains escaped quotes', () => {
    const out = maskSecrets('{"accessToken":"ab\\"cd","refresh_token":"z","other":"keep"}', []);
    expect(out).toBe('{"accessToken":"***","refresh_token":"***","other":"keep"}');
  });

  it('masks token fields inside JSON that was serialized into a string', () => {
    const inner = JSON.stringify({ password: 'unknown-1', refreshToken: 'unknown"2', keep: 'me' });
    const outer = JSON.stringify({ body: inner });
    const out = maskSecrets(outer, []);
    expect(out).not.toContain('unknown-1');
    expect(out).not.toContain('unknown');
    expect(out).toContain('keep');
    expect(out).toContain('\\"password\\":\\"***\\"');
  });

  it('masks bearer tokens', () => {
    expect(maskSecrets('Authorization: Bearer abc.def-ghi', [])).toBe('Authorization: Bearer ***');
  });

  it('leaves text without secrets alone', () => {
    expect(maskSecrets('GET service/arc/hub/X -> 500', ['nothing-here'])).toBe('GET service/arc/hub/X -> 500');
  });
});

describe('truncate', () => {
  it('cuts long text and marks the cut', () => {
    expect(truncate('abcdef', 3)).toBe('abc…');
    expect(truncate('abc', 3)).toBe('abc');
  });

  it('cannot leave a partial secret behind when masking runs first', () => {
    const secret = 'S'.repeat(40);
    const text = `${'a'.repeat(290)}${secret}`;
    expect(truncate(maskSecrets(text, [secret]), 300)).toBe(`${'a'.repeat(290)}***`);
    expect(maskSecrets(truncate(text, 300), [secret])).toContain('SSSSSSSSSS');
  });
});

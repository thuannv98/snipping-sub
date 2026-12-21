import { describe, expect, it } from 'vitest';
import { secureOriginOf } from '../../lib/base-url';

describe('secureOriginOf', () => {
  it('returns the origin of an https base URL', () => {
    expect(secureOriginOf('https://api.example.com/v1/')).toBe('https://api.example.com');
    expect(secureOriginOf('  https://api.example.com:8443/v1 ')).toBe('https://api.example.com:8443');
  });

  it('refuses http, even for localhost, so a key never goes in clear text', () => {
    expect(secureOriginOf('http://api.example.com/v1')).toBeUndefined();
    expect(secureOriginOf('http://localhost:11434/v1')).toBeUndefined();
    expect(secureOriginOf('http://127.0.0.1:8080/v1')).toBeUndefined();
  });

  it('refuses other schemes and junk', () => {
    expect(secureOriginOf('ftp://example.com')).toBeUndefined();
    expect(secureOriginOf('file:///etc/passwd')).toBeUndefined();
    expect(secureOriginOf('not a url')).toBeUndefined();
    expect(secureOriginOf('')).toBeUndefined();
  });
});

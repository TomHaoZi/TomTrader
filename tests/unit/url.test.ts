import { describe, expect, it } from 'vitest';
import { safeExternalUrl } from '@/lib/url';

describe('safeExternalUrl', () => {
  it('keeps http and https links', () => {
    expect(safeExternalUrl('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c');
    expect(safeExternalUrl('http://example.com')).toBe('http://example.com/');
  });

  it('refuses every scheme that can run script or read the machine', () => {
    for (const value of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<script>1</script>',
      'vbscript:msgbox',
      'file:///etc/passwd',
      'blob:https://example.com/1',
    ]) {
      expect(safeExternalUrl(value), value).toBeNull();
    }
  });

  it('refuses anything that is not an absolute URL', () => {
    for (const value of ['', '   ', '/stocks/aapl', 'example.com', null, undefined, 42, {}, ['https://example.com']]) {
      expect(safeExternalUrl(value), String(value)).toBeNull();
    }
  });
});

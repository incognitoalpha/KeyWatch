import { describe, expect, it } from 'vitest';
import { shortAddress } from '../src/index.js';

describe('shortAddress', () => {
  it('shortens a full contract address to 4 + ellipsis + 4', () => {
    const address = 'CABC1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890WXYZ';
    expect(shortAddress(address)).toBe('CABC…WXYZ');
  });

  it('leaves short strings unchanged', () => {
    expect(shortAddress('CABC')).toBe('CABC');
  });

  it('trims surrounding whitespace', () => {
    expect(shortAddress('  CABC1234567890WXYZ  ')).toBe('CABC…WXYZ');
  });
});

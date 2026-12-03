import { describe, expect, it } from 'vitest';
import { isSupportedNodeVersion, nodeVersionMessage } from '../src/node-version.js';

describe('isSupportedNodeVersion', () => {
  it('accepts 22.13 and anything newer', () => {
    expect(isSupportedNodeVersion('v22.13.0')).toBe(true);
    expect(isSupportedNodeVersion('v22.13.1')).toBe(true);
    expect(isSupportedNodeVersion('v22.20.0')).toBe(true);
    expect(isSupportedNodeVersion('v23.0.0')).toBe(true);
    expect(isSupportedNodeVersion('v24.1.0')).toBe(true);
  });

  it('rejects anything older than 22.13', () => {
    expect(isSupportedNodeVersion('v22.12.0')).toBe(false);
    expect(isSupportedNodeVersion('v22.0.0')).toBe(false);
    expect(isSupportedNodeVersion('v20.18.1')).toBe(false);
    expect(isSupportedNodeVersion('v18.20.4')).toBe(false);
  });

  it('compares minor versions as numbers, not text', () => {
    expect(isSupportedNodeVersion('v22.9.0')).toBe(false);
    expect(isSupportedNodeVersion('v22.100.0')).toBe(true);
  });

  it('works without the leading v and with a prerelease tag', () => {
    expect(isSupportedNodeVersion('22.13.0')).toBe(true);
    expect(isSupportedNodeVersion('22.12.0')).toBe(false);
    expect(isSupportedNodeVersion('v22.13.0-nightly20250101abcdef')).toBe(true);
  });

  it('rejects a version it cannot read', () => {
    expect(isSupportedNodeVersion('')).toBe(false);
    expect(isSupportedNodeVersion('not a version')).toBe(false);
  });
});

describe('nodeVersionMessage', () => {
  it('names the minimum and the running version', () => {
    expect(nodeVersionMessage('v20.18.1')).toBe(
      'harambee needs Node 22.13 or later. You are running v20.18.1.',
    );
  });
});

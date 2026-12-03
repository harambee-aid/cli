// node:sqlite is usable without a flag from 22.13. this file must not import
// anything that loads it, because cli.ts runs it before that code is imported
export const MIN_NODE_VERSION = '22.13';

const [minMajor, minMinor] = MIN_NODE_VERSION.split('.').map(Number) as [number, number];

/** true when a version such as `v22.13.0` or `22.13.0` is new enough */
export function isSupportedNodeVersion(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

export function nodeVersionMessage(version: string): string {
  return `harambee needs Node ${MIN_NODE_VERSION} or later. You are running ${version}.`;
}

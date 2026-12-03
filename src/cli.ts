#!/usr/bin/env node

import { isSupportedNodeVersion, nodeVersionMessage } from './node-version.js';

// main.js loads node:sqlite, which older versions do not have. check first so
// the person sees what to fix instead of a missing module stack trace
if (!isSupportedNodeVersion(process.version)) {
  console.error(nodeVersionMessage(process.version));
  process.exit(1);
}

// node's built in sqlite still prints an experimental notice. drop that one
// warning, and only that one, before the code that loads it is imported
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name === 'ExperimentalWarning' && /sqlite/i.test(warning.message)) return;
  console.error(`${warning.name}: ${warning.message}`);
});

const { run } = await import('./main.js');
process.exitCode = await run(process.argv);

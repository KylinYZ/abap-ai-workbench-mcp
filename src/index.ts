#!/usr/bin/env node

import { main as startServer, runCli } from './cli.js';

export { AbapAdtServer } from './AbapAdtServer.js';
export const main = () => startServer(__filename);

if (require.main === module) runCli(__filename);

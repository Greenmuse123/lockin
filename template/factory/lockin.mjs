#!/usr/bin/env node
// lockin, vendored into this repo so every harness and CI runs the same enforcer.
// Upgrade: npx github:Greenmuse123/lockin init --upgrade
import { main } from './tool/src/cli.mjs';

process.exitCode = await main(process.argv.slice(2));

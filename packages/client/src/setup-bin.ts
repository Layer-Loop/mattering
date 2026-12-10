#!/usr/bin/env node
/** The `mattering-setup` command: see setup-cli.ts. */
import { main } from "./setup-cli.ts";

process.exitCode = await main(process.argv.slice(2), process.env, { out: (line) => console.log(line), err: (line) => console.error(line) });

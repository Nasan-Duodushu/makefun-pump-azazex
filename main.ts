// Entry point for the pump.fun paper sprint: wire the flow-and-depth
// strategy into the vendored replay shim and let it drive the tape.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

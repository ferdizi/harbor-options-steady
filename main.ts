// Harbor Options Steady sandbox entrypoint.
// The live bot runs outside the sandbox (node/bot.mjs) against predicted.gg.
// This program only copies the bind receipt into /output, byte for byte,
// so the grader can verify the agent bound to this entry.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
// Byte-identical copy on every run: no parsing, no reformatting.
copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
console.log('PREDICTED.json copied to output');

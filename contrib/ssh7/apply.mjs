// Turns the server program of breeze-api:0.133.0-ssh6 into that of 0.133.0-ssh7.
// ssh7.diff is the plain `diff` of the two builds; both ends are checked.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const SSH6 = 'e73b24d7e41eb28712e06d08b9d1ffab75f111a3a30ce33e139f96bf65a662f0';
const SSH7 = 'e5a7cff7b90ee24679f379d610deceebca93133b2d5c928e11dc0a5e4d1647c9';
const target = process.argv[2];
const hash = (text) => createHash('sha256').update(text).digest('hex');

const program = readFileSync(target, 'utf8');
if (hash(program) !== SSH6) throw new Error('unexpected contents of ' + target);
const lines = program.split('\n');
const hunks = readFileSync(new URL('ssh7.diff', import.meta.url), 'utf8').split(/^(?=\d)/m).reverse();
for (const hunk of hunks) {
  const [, from, to = from, kind] = hunk.match(/^(\d+)(?:,(\d+))?([acd])\d/);
  const added = hunk.split('\n').filter((line) => line.startsWith('> ')).map((line) => line.slice(2));
  if (kind === 'a') lines.splice(Number(from), 0, ...added);
  else lines.splice(from - 1, to - from + 1, ...added);
}
const after = lines.join('\n');
if (hash(after) !== SSH7) throw new Error('unexpected result');
writeFileSync(target, after);

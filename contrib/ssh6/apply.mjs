// Turns the server program of breeze-api:0.133.0-ssh5 into that of 0.133.0-ssh6.
// ssh6.diff is the plain `diff` of the two builds; both ends are checked.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const SSH5 = 'eaf84325d29acd4eb1b9d529b1e012228e4b73c8b87b76b9b13b25f96884f21f';
const SSH6 = 'e73b24d7e41eb28712e06d08b9d1ffab75f111a3a30ce33e139f96bf65a662f0';
const target = process.argv[2];
const hash = (text) => createHash('sha256').update(text).digest('hex');

const program = readFileSync(target, 'utf8');
if (hash(program) !== SSH5) throw new Error('unexpected contents of ' + target);
const lines = program.split('\n');
const hunks = readFileSync(new URL('ssh6.diff', import.meta.url), 'utf8').split(/^(?=\d)/m).reverse();
for (const hunk of hunks) {
  const [, from, to = from, kind] = hunk.match(/^(\d+)(?:,(\d+))?([acd])\d/);
  const added = hunk.split('\n').filter((line) => line.startsWith('> ')).map((line) => line.slice(2));
  if (kind === 'a') lines.splice(Number(from), 0, ...added);
  else lines.splice(from - 1, to - from + 1, ...added);
}
const after = lines.join('\n');
if (hash(after) !== SSH6) throw new Error('unexpected result');
writeFileSync(target, after);

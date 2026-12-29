// Turns the server program of breeze-api:0.133.0-ssh3 or -ssh4 into that of
// 0.133.0-ssh5. Each .diff is the plain `diff` of two builds; both ends are checked.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const SSH3 = '163f8c020f5e36f099ba1a84de980d665d75a680b305386c66c812627f00c1cc';
const SSH4 = 'd47c76116697f0e88818d5f61aadf6de8933cd2d6cdab9e23519af71964598b2';
const SSH5 = 'eaf84325d29acd4eb1b9d529b1e012228e4b73c8b87b76b9b13b25f96884f21f';
const target = process.argv[2];
const hash = (text) => createHash('sha256').update(text).digest('hex');

function patch(before, diffFile, want) {
  const lines = before.split('\n');
  const hunks = readFileSync(new URL(diffFile, import.meta.url), 'utf8').split(/^(?=\d)/m).reverse();
  for (const hunk of hunks) {
    const [, from, to = from, kind] = hunk.match(/^(\d+)(?:,(\d+))?([acd])\d/);
    const added = hunk.split('\n').filter((line) => line.startsWith('> ')).map((line) => line.slice(2));
    if (kind === 'a') lines.splice(Number(from), 0, ...added);
    else lines.splice(from - 1, to - from + 1, ...added);
  }
  const after = lines.join('\n');
  if (hash(after) !== want) throw new Error('unexpected result of ' + diffFile);
  return after;
}

let program = readFileSync(target, 'utf8');
if (hash(program) === SSH3) program = patch(program, 'ssh4.diff', SSH4);
if (hash(program) !== SSH4) throw new Error('unexpected contents of ' + target);
writeFileSync(target, patch(program, 'ssh5.diff', SSH5));

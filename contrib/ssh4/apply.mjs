// Turns the server program of breeze-api:0.133.0-ssh3 into that of 0.133.0-ssh4.
// index.diff is the plain `diff` of the two builds; both ends are checked.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const [diffFile, target] = process.argv.slice(2);
const check = (text, want) => {
  if (createHash('sha256').update(text).digest('hex') !== want) throw new Error('unexpected contents of ' + target);
};
const before = readFileSync(target, 'utf8');
check(before, '163f8c020f5e36f099ba1a84de980d665d75a680b305386c66c812627f00c1cc');
const lines = before.split('\n');
const hunks = readFileSync(diffFile, 'utf8').split(/^(?=\d)/m).reverse();
for (const hunk of hunks) {
  const [, from, to = from, kind] = hunk.match(/^(\d+)(?:,(\d+))?([acd])\d/);
  const added = hunk.split('\n').filter((line) => line.startsWith('> ')).map((line) => line.slice(2));
  if (kind === 'a') lines.splice(Number(from), 0, ...added);
  else lines.splice(from - 1, to - from + 1, ...added);
}
const after = lines.join('\n');
check(after, 'd47c76116697f0e88818d5f61aadf6de8933cd2d6cdab9e23519af71964598b2');
writeFileSync(target, after);

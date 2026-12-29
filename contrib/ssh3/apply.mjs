// Turns the server program of breeze-api:0.133.0-ssh2 into that of 0.133.0-ssh3.
// index.diff is the plain `diff` of the two builds; both ends are checked.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const [diffFile, target] = process.argv.slice(2);
const check = (text, want) => {
  if (createHash('sha256').update(text).digest('hex') !== want) throw new Error('unexpected contents of ' + target);
};
const before = readFileSync(target, 'utf8');
check(before, 'ecb647ca4b7ae50b7b24114116f0c1d71e9596cc2b44e829bc0618239892cb5b');
const lines = before.split('\n');
const hunks = readFileSync(diffFile, 'utf8').split(/^(?=\d)/m).reverse();
for (const hunk of hunks) {
  const [, from, to = from, kind] = hunk.match(/^(\d+)(?:,(\d+))?([ac])\d/);
  const added = hunk.split('\n').filter((line) => line.startsWith('> ')).map((line) => line.slice(2));
  if (kind === 'a') lines.splice(Number(from), 0, ...added);
  else lines.splice(from - 1, to - from + 1, ...added);
}
const after = lines.join('\n');
check(after, '163f8c020f5e36f099ba1a84de980d665d75a680b305386c66c812627f00c1cc');
writeFileSync(target, after);

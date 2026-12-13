import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';

const source = stripTypeScriptTypes(readFileSync(new URL('../src/injection.ts', import.meta.url), 'utf8')).replace('export ', '');
function inject(url, expectedUrl) {
  const appended = [];
  let created = 0;
  let removed = false;
  const context = {
    location: { href: url },
    document: {
      createElement() { created++; return { textContent: '', remove() { removed = true; } }; },
      documentElement: { appendChild(script) { appended.push(script.textContent); } }
    }
  };
  const result = runInNewContext(source + '\ninjectIntoMatchingDocument', context)('example()', expectedUrl);
  return { result, appended, created, removed };
}
test('executes and removes the script on the checked destination', () => {
  assert.deepEqual(inject('https://example.com/private', 'https://example.com/private'), {
    result: true, appended: ['example()'], created: 1, removed: true
  });
});
test('navigation to another origin or path prevents script creation', () => {
  for (const destination of ['https://attacker.example/', 'https://example.com/other']) {
    assert.deepEqual(inject(destination, 'https://example.com/private'), {
      result: false, appended: [], created: 0, removed: false
    });
  }
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("剪裁会折叠不同输入，后到资料来自另一版。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.notEqual(records.sources.A1.value,records.sources.A2.value);
  assert.equal(Math.min(6,7),Math.min(6,8));
});

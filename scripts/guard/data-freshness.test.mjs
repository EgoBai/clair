// 在 backend/ 运行 node --test ../scripts/guard/data-freshness.test.mjs
// 走真实命令入口。只替换 psql 的返回值，不连接本机数据库。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'clair-e5-'));
const psql = join(dir, 'psql');
const clock = join(dir, 'clock.cjs');
writeFileSync(psql, '#!/bin/sh\nprintf "%s\\n" "$ROWS"\n', { mode: 0o700 });
writeFileSync(clock, 'const D = Date; global.Date = class extends D {constructor(...args){super(...(args.length ? args : ["2026-12-16T13:00:00Z"]))}}');
after(() => { unlinkSync(psql); unlinkSync(clock); rmdirSync(dir); });

function check(rows, args, status) {
  const r = spawnSync(process.execPath, ['--require', clock, '--import', 'tsx', join(here, 'data-freshness.ts'), '--json', ...args], {
    cwd: resolve(here, '../../backend'), encoding: 'utf8',
    env: { ...process.env, PSQL_BIN: psql, DATABASE_URL: 'unused', ROWS: rows },
  });
  assert.equal(r.status, status, r.stderr + r.stdout);
  return status === 2 ? null : JSON.parse(r.stdout);
}
test('日期最新但中间少一天，必须失败并列出缺口', () => {
  const r = check('2026-12-16|3|2026-12-11,2026-12-14,2026-12-16', ['--window','4'], 1);
  assert.deepEqual(r.missingTradingDays, ['2026-12-15']);
});
test('周末不占交易日窗口，完整通过', () => {
  const r = check('2026-12-16|4|2026-12-11,2026-12-14,2026-12-15,2026-12-16', ['--window','4'], 0);
  assert.deepEqual(r.missingTradingDays, []);
  assert.equal(r.verdict, 'PASS');
});
test('不开窗口时原有容忍一天和模拟滞后行为不变', () => {
  check('2026-12-15|4|', [], 0);
  check('2026-12-15|4|', ['--simulate-lag','2'], 1);
});
test('缺表数据或非法参数不得返回通过', () => {
  check('|0|', ['--window','4'], 2);
  check('2026-12-16|4|', ['--window','-2'], 2);
  check('2026-12-16|4|', ['--max-lag','NaN'], 2);
});
test('日期齐全仍需核验证券集合和批次回执', () => {
  const args=['--window','1','--require-coverage'];
  assert.deepEqual(check('2026-12-16|1|2026-12-16|2026-12-16|',args,1).coverageMismatch,['2026-12-16']);
  assert.deepEqual(check('2026-12-16|1|2026-12-16||2026-12-16',args,1).unverifiedDays,['2026-12-16']);
  assert.equal(check('2026-12-16|1|2026-12-16||',args,0).verdict,'PASS');
});

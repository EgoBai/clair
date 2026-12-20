import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createEvalPreflight,
  normalizeApiBase,
  parseEvalLimit,
  selectEvalCases,
  validateEvalSet,
  validateOutputPath,
} from '../../eval/preflight';
import { loadEvalSet } from '../../eval/scorer';

const set = loadEvalSet();
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('评测 runner 预检', () => {
  it('只接受非负整数样本数，并保持 0 表示全量', () => {
    expect(parseEvalLimit(undefined)).toBe(0);
    expect(parseEvalLimit('20')).toBe(20);
    expect(selectEvalCases([1, 2, 3], 0)).toEqual([1, 2, 3]);
    expect(selectEvalCases([1, 2, 3], 2)).toEqual([1, 2]);
    expect(() => parseEvalLimit('1.5')).toThrow('EVAL_LIMIT');
    expect(() => parseEvalLimit('-1')).toThrow('EVAL_LIMIT');
    expect(() => parseEvalLimit('1e2')).toThrow('EVAL_LIMIT');
    expect(() => parseEvalLimit('0x10')).toThrow('EVAL_LIMIT');
    expect(() => parseEvalLimit('9007199254740992')).toThrow('EVAL_LIMIT');
    expect(() => parseEvalLimit('abc')).toThrow('EVAL_LIMIT');
  });

  it('拒绝空题集、无版本题集和无效日期', () => {
    expect(validateEvalSet(set).totalCases).toBe(500);
    expect(() => validateEvalSet({ ...set, cases: [] })).toThrow('cases');
    expect(() => validateEvalSet({ ...set, version: '' })).toThrow('version');
    expect(() => validateEvalSet({ ...set, generatedAt: 'unknown' })).toThrow('generatedAt');
    expect(() => validateEvalSet({ ...set, generatedAt: '2026-02-30' })).toThrow('generatedAt');
    expect(() => validateEvalSet({ ...set, generatedAt: '2026-12-09T25:00:00Z' })).toThrow('generatedAt');
    expect(validateEvalSet({ ...set, generatedAt: '2026-12-09T10:30:00Z' }).generatedAt)
      .toBe('2026-12-09T10:30:00Z');
  });

  it('在数据库和模型调用前拒绝覆盖已有报告或使用不存在的目录', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clair-eval-preflight-'));
    tempDirs.push(dir);
    const output = join(dir, 'report.json');
    writeFileSync(output, '{}');
    expect(() => validateOutputPath(output)).toThrow('拒绝覆盖');
    expect(() => validateOutputPath(join(dir, 'missing', 'report.json'))).toThrow('目录不存在');
    expect(() => validateOutputPath(join(dir, `report${String.fromCharCode(0)}.json`))).toThrow('无效字符');
  });

  it('拒绝非法 expectation 元素和重复 case ID', () => {
    for (const expects of [[42], ['foo'], ['numeric:'], ['numeric:   ']]) {
      const invalidSet = {
        ...set,
        cases: [{ ...set.cases[0], expects }, ...set.cases.slice(1)],
      };
      expect(() => validateEvalSet(invalidSet)).toThrow('expects');
    }

    const duplicateSet = {
      ...set,
      cases: [
        { ...set.cases[0] },
        { ...set.cases[1], id: set.cases[0].id },
        ...set.cases.slice(2),
      ],
    };
    expect(() => validateEvalSet(duplicateSet)).toThrow('重复');
  });

  it('dry-run 只返回边界信息，不声明数据库访问或模型请求', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clair-eval-preflight-'));
    tempDirs.push(dir);
    const result = createEvalPreflight({
      set,
      limit: 2,
      outputPath: join(dir, 'report.json'),
      apiBase: 'http://127.0.0.1:3001',
      scorerVersion: '2.2.0',
      dryRun: true,
    });
    expect(result.mode).toBe('dry-run');
    expect(result.selectedCases).toBe(2);
    expect(result.databaseAccess).toBe(false);
    expect(result.modelRequests).toBe(0);
    expect(result.reportWritten).toBe(false);
  });

  it('规范化 API 基址并拒绝凭据、查询参数和片段', () => {
    expect(normalizeApiBase('  http://127.0.0.1:3001/  ')).toBe('http://127.0.0.1:3001');
    expect(normalizeApiBase('https://example.test/api///')).toBe('https://example.test/api');

    for (const apiBase of [
      'file:///tmp/clair',
      'http://user:' + 'secret' + '@127.0.0.1:3001',
      'http://@127.0.0.1:3001',
      'http://127.0.0.1:3001?x=1',
      'http://127.0.0.1:3001?',
      'http://127.0.0.1:3001/#frag',
      'http://127.0.0.1:3001/#',
    ]) {
      expect(() => normalizeApiBase(apiBase)).toThrow(/HTTP\(S\)|用户凭据|查询参数或片段/);
    }
  });

  it('命令行 dry-run 不初始化数据库、不请求模型且不写报告', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clair-eval-runner-'));
    tempDirs.push(dir);
    const output = join(dir, 'dry-run.json');
    const text = execFileSync(process.execPath, ['--import', 'tsx', 'eval/run-eval.ts'], {
      cwd: join(__dirname, '../..'),
      env: {
        ...process.env,
        DATABASE_URL: 'postgresql://127.0.0.1:1/clair',
        EVAL_DRY_RUN: '1',
        EVAL_LIMIT: '2',
        EVAL_OUT: output,
        EVAL_API_BASE: 'http://127.0.0.1:3001',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(text).toContain('"mode": "dry-run"');
    expect(text).toContain('"databaseAccess": false');
    expect(text).toContain('"modelRequests": 0');
    expect(text).toContain('"reportWritten": false');
    expect(text).not.toContain('使用内存数据库');
    expect(text).not.toContain('Database connection test failed');
    expect(text).not.toContain('评测结果');
    expect(() => validateOutputPath(output)).not.toThrow();
  });
});

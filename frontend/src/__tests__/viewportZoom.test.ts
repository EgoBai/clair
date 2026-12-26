import { expect, it } from 'vitest';
import entryHtml from '../../index.html?raw';

it('构建入口仅声明一个 viewport，保留安全区且允许用户至少放大到两倍', () => {
  const doc = new DOMParser().parseFromString(entryHtml, 'text/html');
  const tags = doc.querySelectorAll<HTMLMetaElement>('meta[name="viewport" i]');
  expect(tags).toHaveLength(1);
  expect(tags[0].parentElement).toBe(doc.head);

  // 逐项检查，避免同名指令覆盖前一条缩放限制。
  const directives = tags[0].content.toLowerCase()
    .replace(/\s*=\s*/g, '=')
    .split(/[,;\s]+/)
    .map(item => item.split('='));
  const values = (key: string) => directives
    .filter(([name]) => name === key)
    .map(([, value]) => value);

  expect(values('width')).toEqual(['device-width']);
  expect(values('initial-scale').map(Number)).toEqual([1]);
  expect(values('viewport-fit')).toEqual(['cover']);

  for (const value of values('user-scalable')) {
    expect.soft(value === 'yes' || Number(value) === 1, `user-scalable=${value}`).toBe(true);
  }
  for (const value of values('minimum-scale')) {
    expect.soft(Number(value), 'minimum-scale').toBeLessThanOrEqual(1);
  }
  for (const value of values('maximum-scale')) {
    expect.soft(Number(value), 'maximum-scale').toBeGreaterThanOrEqual(2);
  }
});

import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { closedWindow } from './dailyClose';
import { readClose, fetchClose } from './closeSource';
import { equities, applyClose, recordCloseFailure } from './closeStore';

export interface CloseOptions {
  days: string[];
  directory: string;
  fetch: boolean;
  apply: boolean;
  sha?: string;
}
export function closeDates(count: number, end?: string) {
  if (!end) return closedWindow(count);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end) || end > closedWindow(1)[0])
    throw Error('不接受未来或未到期的日期');
  const days = closedWindow(count, new Date(end + 'T20:00:00+08:00'));
  if (days.at(-1) !== end) throw Error('截止日期不是已确认的交易日');
  return days;
}
export async function reconcile(pg: Knex, opt: CloseOptions) {
  const runId = randomUUID(),
    started = Date.now();
  try {
    const list = await equities(pg);
    if (opt.fetch) await fetchClose(list, opt.directory, opt.days);
    const receipt = await readClose(list, opt.directory, opt.days);
    if (opt.sha && opt.sha !== receipt.sha) throw Error('原始回执与已审核的批次不一致');
    return await applyClose(pg, list, opt.days, receipt, opt.apply, runId, started);
  } catch (error) {
    if (opt.apply) {
      try {
        await recordCloseFailure(pg, runId, started, error);
      } catch {
        console.error('[close] 失败批次也无法记账，须检查数据库权限和日志表', runId);
      }
    }
    throw error;
  }
}

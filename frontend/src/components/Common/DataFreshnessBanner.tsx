/**
 * 全局数据新鲜度提示（N0-3 页面可见 / N1-5 前端可读）
 *
 * 挂在 AppLayout（所有页面顶部、主内容之前）：
 *   - 收盘通过且快照对齐时显示核验日和快照日，基本面错期单独说明；
 *   - FAIL（缺口/核验未通过）：醒目提示库内最新行情日、应到日、缺几日；
 *   - WARN：显示日期并注明日历精度；
 *   - 接口不可达 / 后端 unavailable：如实说「无法确认」，不冒充正常。
 *
 * 数据来源：GET /api/data/freshness（与 `npm run data:validate` 同口径的 E5 判定）。
 * 请求失败按诚实降级处理，不抛给页面。
 */
import React, { useEffect, useState } from 'react';
import { Alert } from 'antd';
import { IS_SHOWCASE } from '../../config/apiBase';
import { describeFreshness, type FreshnessView } from '../../utils/dataFreshnessView';

const ALERT_TYPE: Record<Exclude<FreshnessView['state'], 'ok'>, 'warning' | 'info'> = {
  gap: 'warning',
  warn: 'info',
  unavailable: 'warning',
};

export const DataFreshnessBanner: React.FC = () => {
  const [view, setView] = useState<FreshnessView | null>(null);

  useEffect(() => {
    if (IS_SHOWCASE) return;
    let pending: AbortController | undefined;
    const load = async () => {
      if (document.hidden) return;
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      const timeout = window.setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch('/api/data/freshness', {signal: controller.signal, cache: 'no-store'});
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        if (pending === controller) setView(describeFreshness(body));
      } catch {
        if (pending === controller) setView(describeFreshness(null, { requestFailed: true }));
      } finally {
        window.clearTimeout(timeout);
        if (pending === controller) pending = undefined;
      }
    };
    void load();
    const timer = window.setInterval(load, 60000);
    document.addEventListener('visibilitychange', load);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
      pending?.abort();
      pending = undefined;
    };
  }, []);

  // 加载中不占位（避免把「尚未取到」渲染成任何正常/异常结论）
  if (!view) return null;

  if (view.state === 'ok') {
    return (
      <div
        data-testid="data-freshness-chip"
        data-state="ok"
        style={{
          display: 'inline-block',
          marginBottom: 8,
          padding: '2px 8px',
          borderRadius: 6,
          fontSize: 12,
          lineHeight: '18px',
          color: 'var(--text-secondary, #94a3b8)',
          background: 'var(--bg-elevated, rgba(148,163,184,0.10))',
          border: '1px solid var(--border-subtle, rgba(148,163,184,0.25))',
        }}
      >
        {view.summary}
      </div>
    );
  }

  return (
    <div
      data-testid="data-freshness-banner"
      data-state={view.state}
      style={{ marginBottom: 12 }}
    >
      <Alert
        type={ALERT_TYPE[view.state]}
        showIcon
        message={<span style={{ fontWeight: 600 }}>{view.summary}</span>}
        description={
          view.detail ? (
            <div style={{ fontSize: 12.5, lineHeight: 1.7 }}>{view.detail}</div>
          ) : undefined
        }
      />
    </div>
  );
};

export default DataFreshnessBanner;

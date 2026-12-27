import React, { useEffect, useMemo, useRef, useState } from 'react';

export interface EquityCurvePoint {
  date: string;
  value: number;
}

interface BacktestEquityCurveProps {
  points: EquityCurvePoint[];
  initialCapital: number;
}

const WIDTH = 1000;
const HEIGHT = 180;
const money = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' });

function changeText(value: number, initialCapital: number) {
  const delta = value - initialCapital;
  const sign = delta > 0 ? '+' : '';
  const percent = initialCapital ? `（${delta > 0 ? '+' : ''}${((delta / initialCapital) * 100).toFixed(2)}%）` : '';
  return `较初始 ${sign}${money.format(delta)}${percent}`;
}

const BacktestEquityCurve: React.FC<BacktestEquityCurveProps> = ({ points, initialCapital }) => {
  const [selected, setSelected] = useState(() => Math.max(0, points.length - 1));
  const dragging = useRef(false);
  const plotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSelected(Math.max(0, points.length - 1));
  }, [points]);

  // 全序列只扫描一次：同时得到极值、坐标映射和路径，交互时只查单个点。
  const summary = useMemo(() => {
    if (!points.length) return null;
    let min = points[0].value;
    let max = points[0].value;
    let minIndex = 0;
    let maxIndex = 0;
    for (let i = 1; i < points.length; i++) {
      const value = points[i].value;
      if (value < min) {
        min = value;
        minIndex = i;
      }
      if (value > max) {
        max = value;
        maxIndex = i;
      }
    }
    const domainMin = Math.min(min, initialCapital);
    const domainMax = Math.max(max, initialCapital);
    const span = domainMax - domainMin;
    const x = (index: number) => (points.length === 1 ? WIDTH / 2 : (index / (points.length - 1)) * WIDTH);
    const y = (value: number) => (span === 0 ? HEIGHT / 2 : HEIGHT - ((value - domainMin) / span) * HEIGHT);
    const line = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(2)} ${y(point.value).toFixed(2)}`).join(' ');
    return {
      min,
      max,
      minIndex,
      maxIndex,
      domainMin,
      span,
      x,
      y,
      line,
      area: points.length > 1 ? `${line} L${WIDTH} ${HEIGHT} L0 ${HEIGHT} Z` : '',
      baseline: y(initialCapital),
      first: points[0],
      last: points[points.length - 1],
    };
  }, [points, initialCapital]);

  const active = Math.min(selected, Math.max(0, points.length - 1));
  const point = points[active];
  if (!summary || !point) return null;

  const setFromClientX = (clientX: number) => {
    const plot = plotRef.current;
    if (!plot || points.length <= 1) return;
    const rect = plot.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    setSelected(Math.round(ratio * (points.length - 1)));
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    let next = active;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') next = active - 1;
    else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') next = active + 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = points.length - 1;
    else if (event.key === 'PageUp') next = active - 10;
    else if (event.key === 'PageDown') next = active + 10;
    else return;
    event.preventDefault();
    setSelected(Math.min(points.length - 1, Math.max(0, next)));
  };

  const stroke = summary.last.value >= initialCapital ? 'var(--color-up)' : 'var(--color-down)';
  const markerLeft = points.length === 1 ? 50 : (active / (points.length - 1)) * 100;
  const markerTop = summary.span === 0 ? 50 : (summary.y(point.value) / HEIGHT) * 100;

  return (
    <div className="backtest-equity" data-testid="equity-curve">
      <div className="backtest-equity-readout">
        <span className="backtest-equity-date">{point.date}</span>
        <span className="backtest-equity-value">{money.format(point.value)}</span>
        <span className="backtest-equity-change">{changeText(point.value, initialCapital)}</span>
      </div>
      <div
        ref={plotRef}
        className="backtest-equity-plot"
        role="slider"
        tabIndex={0}
        aria-label="权益曲线：使用左右方向键、Home/End 或拖动查询每日资产"
        aria-valuemin={0}
        aria-valuemax={points.length - 1}
        aria-valuenow={active}
        aria-valuetext={`${point.date}，${money.format(point.value)}`}
        onKeyDown={onKeyDown}
        onPointerDown={event => {
          dragging.current = true;
          setFromClientX(event.clientX);
        }}
        onPointerMove={event => {
          if (event.pointerType === 'mouse' || dragging.current) setFromClientX(event.clientX);
        }}
        onPointerUp={() => {
          dragging.current = false;
        }}
        onPointerCancel={() => {
          dragging.current = false;
        }}
        onPointerLeave={() => {
          dragging.current = false;
        }}
      >
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <line className="backtest-equity-baseline" x1="0" x2={WIDTH} y1={summary.baseline} y2={summary.baseline} />
          {summary.area && <path className="backtest-equity-area" d={summary.area} fill={stroke} />}
          <path className="backtest-equity-line" d={summary.line} stroke={stroke} />
          <line
            className="backtest-equity-guide"
            x1={summary.x(active)}
            x2={summary.x(active)}
            y1="0"
            y2={HEIGHT}
          />
        </svg>
        <span
          className="backtest-equity-marker"
          style={{ left: `clamp(4px, ${markerLeft}%, calc(100% - 4px))`, top: `${markerTop}%` }}
          aria-hidden="true"
        />
      </div>
      <div className="backtest-equity-axis">
        <span>{summary.first.date} · {money.format(summary.first.value)}</span>
        <span>{summary.last.date} · {money.format(summary.last.value)}</span>
      </div>
      <div className="backtest-equity-extremes">
        <span>区间最高 {points[summary.maxIndex].date} · {money.format(summary.max)}</span>
        <span>区间最低 {points[summary.minIndex].date} · {money.format(summary.min)}</span>
      </div>
    </div>
  );
};

export default BacktestEquityCurve;

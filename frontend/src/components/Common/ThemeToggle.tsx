/**
 * ThemeToggle — 主题切换按钮
 * 使用 Zustand store 管理主题状态
 */

import React from 'react';
import { MoonOutlined, SunOutlined } from '@ant-design/icons';
import { useAppStore, useResolvedTheme } from '../../store/useAppStore';

export const ThemeToggle: React.FC = () => {
  const isDark = useResolvedTheme() === 'dark';
  const setTheme = useAppStore((s) => s.setTheme);
  const label = isDark ? '切换到浅色模式' : '切换到深色模式';

  return (
    <button
      type="button"
      className="theme-toggle-button"
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
      aria-label={label}
      title={label}
    >
      {isDark ? <SunOutlined /> : <MoonOutlined />}
    </button>
  );
};

export default ThemeToggle;

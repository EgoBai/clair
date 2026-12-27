// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { rememberSector, sectorOrigin, type SectorPosition } from '../pages/discoverSectorReturn';
import { AUTH_CHANGED, AUTH_TOKEN_KEY, AUTH_USER_KEY } from '../utils/authToken';

const position: SectorPosition = {
  industry: '板块甲', symbol: '600519.SH', top: 381, sortBy: 'change',
  sectorType: 'industry', industryLevel: 1, displayMode: 'list',
};
const from = { sectorFrom: 'first' };
const initialState = history.state;

function at(idx: number) {
  history.replaceState({ idx }, '');
}

afterEach(() => {
  history.replaceState(initialState, '');
  localStorage.removeItem(AUTH_TOKEN_KEY);
  localStorage.removeItem(AUTH_USER_KEY);
  window.dispatchEvent(new Event(AUTH_CHANGED));
});

describe('板块返回只认当前账号在当前文档打开的相邻历史项', () => {
  it('拒绝无来源、同代码不同市场和不相邻的详情', () => {
    at(0);
    rememberSector('first', position);
    at(1);
    expect(sectorOrigin(from, position.symbol)).toBe(position.industry);
    for (const state of [null, '/', { sectorFrom: '/' }, { sectorFrom: ['first'] }]) {
      expect(sectorOrigin(state, position.symbol)).toBeUndefined();
    }
    expect(sectorOrigin(from, '600519.SZ')).toBeUndefined();
    at(3);
    expect(sectorOrigin(from, position.symbol)).toBeUndefined();
  });

  it('保留各自的板块，重走较早的分支时丢弃已被浏览器替换的前进项', () => {
    at(0);
    rememberSector('first', position);
    at(2);
    rememberSector('second', { ...position, industry: '板块乙' });
    at(3);
    expect(sectorOrigin({ sectorFrom: 'second' }, position.symbol)).toBe('板块乙');
    at(1);
    expect(sectorOrigin(from, position.symbol)).toBe('板块甲');
    at(0);
    rememberSector('first', { ...position, symbol: '000001.SZ' });
    at(3);
    expect(sectorOrigin({ sectorFrom: 'second' }, position.symbol)).toBeUndefined();
  });

  it('身份未定时不登记，跨页签换号再切回也不复用旧位置', () => {
    at(0);
    localStorage.setItem(AUTH_TOKEN_KEY, 'local-test');
    rememberSector('first', position);
    at(1);
    expect(sectorOrigin(from, position.symbol)).toBeUndefined();
    at(0);
    localStorage.setItem(AUTH_USER_KEY, JSON.stringify({ id: 'a' }));
    rememberSector('first', position);
    at(1);
    expect(sectorOrigin(from, position.symbol)).toBe('板块甲');
    localStorage.setItem(AUTH_USER_KEY, JSON.stringify({ id: 'b' }));
    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_USER_KEY }));
    localStorage.setItem(AUTH_USER_KEY, JSON.stringify({ id: 'a' }));
    expect(sectorOrigin(from, position.symbol)).toBeUndefined();
  });
});

import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import KnowledgeBase from '../pages/KnowledgeBase';

const seed = () => {
  const longAnswer = '这是一段很长的研究记录，用于验证预览被截断。'.repeat(6) + '展开后的完整结论在这里。';
  localStorage.setItem('clair_knowledge_base', JSON.stringify([{
    id: 'note_deep_1',
    question: '渠道库存跟踪',
    answer: longAnswer,
    category: '学习笔记',
    tags: ['渠道'],
    page: '手动笔记',
    createdAt: '2026-11-05T02:00:00.000Z',
  }]));
};

const MULTI_ANSWER = [
  '批价企稳，渠道库存回落。',
  '合同负债改善，重点看春节动销。',
  '仍需跟踪动销数据。',
].join('\n\n');

const seedMulti = () => {
  localStorage.setItem('clair_knowledge_base', JSON.stringify([
    {
      id: 'note_multi_1',
      question: '多段笔记：渠道跟踪',
      answer: MULTI_ANSWER,
      category: '学习笔记',
      tags: ['渠道'],
      page: '手动笔记',
      createdAt: '2026-11-05T02:00:00.000Z',
    },
    {
      id: 'note_multi_2',
      question: '另一条多段笔记',
      answer: '另一条第一段。\n\n另一条第二段。',
      category: '投资方法',
      tags: [],
      page: '手动笔记',
      createdAt: '2026-11-04T02:00:00.000Z',
    },
  ]));
};

const renderAt = (url: string) => render(
  <MemoryRouter initialEntries={[url]}>
    <KnowledgeBase />
  </MemoryRouter>,
);

const highlighted = () => Array.from(document.querySelectorAll('[data-highlight="true"]'));

describe('笔记深链', () => {
  beforeEach(() => {
    localStorage.clear();
    seed();
  });

  it('从观点卡研究档案进入 /knowledge?note= 时展开对应笔记', () => {
    render(
      <MemoryRouter initialEntries={['/knowledge?note=note_deep_1']}>
        <KnowledgeBase />
      </MemoryRouter>,
    );
    expect(screen.getByText('渠道库存跟踪')).toBeTruthy();
    expect(screen.getByText(/展开后的完整结论在这里/)).toBeTruthy();
  });

  it('带 para 进入时按段落渲染并只高亮指定段落', () => {
    localStorage.clear();
    seedMulti();
    renderAt('/knowledge?note=note_multi_1&para=1');
    const target = document.getElementById('note-note_multi_1-p1');
    expect(target).not.toBeNull();
    expect(target?.getAttribute('data-highlight')).toBe('true');
    expect(target?.textContent).toContain('合同负债改善，重点看春节动销。');
    expect(target?.textContent).not.toContain('批价企稳');
    expect(target?.getAttribute('data-note-paragraph')).toBe('1');
    expect(document.getElementById('note-note_multi_1-p0')?.hasAttribute('data-highlight')).toBe(false);
    expect(document.getElementById('note-note_multi_1-p2')?.hasAttribute('data-highlight')).toBe(false);
    expect(highlighted()).toHaveLength(1);
    // 其他笔记未展开，也不会被高亮
    expect(document.getElementById('note-note_multi_2-p1')).toBeNull();
  });

  it('不带 para 时展开全部段落但不高亮', () => {
    localStorage.clear();
    seedMulti();
    renderAt('/knowledge?note=note_multi_1');
    expect(document.getElementById('note-note_multi_1-p0')).not.toBeNull();
    expect(document.getElementById('note-note_multi_1-p1')).not.toBeNull();
    expect(document.getElementById('note-note_multi_1-p2')).not.toBeNull();
    expect(highlighted()).toHaveLength(0);
    expect(screen.getByText('合同负债改善，重点看春节动销。')).toBeTruthy();
  });

  it('para 越界时不崩溃，仍展开笔记且不高亮', () => {
    localStorage.clear();
    seedMulti();
    renderAt('/knowledge?note=note_multi_1&para=9');
    expect(screen.getByText('仍需跟踪动销数据。')).toBeTruthy();
    expect(document.getElementById('note-note_multi_1-p0')).not.toBeNull();
    expect(highlighted()).toHaveLength(0);
  });

  it('para 非数字时忽略，仍展开笔记且不高亮', () => {
    localStorage.clear();
    seedMulti();
    renderAt('/knowledge?note=note_multi_1&para=abc');
    expect(document.getElementById('note-note_multi_1-p1')).not.toBeNull();
    expect(highlighted()).toHaveLength(0);
  });
});

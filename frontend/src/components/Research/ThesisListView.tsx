import { accountId } from '../../utils/authToken';
import { withLocalWrite } from '../../utils/accountStore';
import React, { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  message, Button, Card, Empty, Input, Modal, Segmented, Space, Tag, Typography,
} from 'antd';
import {
  BulbOutlined, ClockCircleOutlined, DeleteOutlined, EditOutlined, HistoryOutlined, PlusOutlined, SearchOutlined,
} from '@ant-design/icons';
import { EmptyState } from '../Common/StateComponents';
import { ResearchArchiveActions } from './ResearchArchiveActions';
import { ThesisResearchLinks } from './ThesisResearchSection';
import {
  evaluateThesis,
  getThesisReviewStatus,
  missingThesisItems,
  THESIS_CHECK_COLOR,
  type ThesisReviewKind,
} from '../../utils/thesisCheck';
import { useThesisPrices } from '../../hooks/useThesisPrices';
import {
  useThesisStore,
  THESIS_STANCE_LABEL,
  THESIS_STANCE_COLOR,
  THESIS_CONFIDENCE_LABEL,
  type ThesisCard,
  type ThesisStance,
} from '../../store/useThesisStore';

const { Text, Paragraph } = Typography;

type StanceFilter = 'all' | ThesisStance;

const formatTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
};

const filled = (value: string): string => value || '未填写';

const REVIEW_KIND_COLOR: Partial<Record<ThesisReviewKind, string>> = {
  overdue: 'var(--color-error)',
  due_today: 'var(--color-warning)',
  price_triggered: 'var(--color-error)',
  stale: 'var(--color-warning)',
};

/**
 * 观点卡列表：把分散在各只股票下的观点集中到一处。
 * 只读本地存储；不提供跨设备同步，也不伪装成投顾建议。
 */
const ThesisListView: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const cards = useThesisStore((state) => state.cards);
  const remove = useThesisStore((state) => state.remove);
  const setTags = useThesisStore((state) => state.setTags);
  const [stance, setStance] = useState<StanceFilter>('all');
  const [reviewOnly, setReviewOnly] = useState(() => searchParams.get('review') === '1');
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [editingTagSymbol, setEditingTagSymbol] = useState<string | null>(null);
  const [tagDraft, setTagDraft] = useState('');
  const symbols = useMemo(() => cards.map((card) => card.symbol), [cards]);
  const prices = useThesisPrices(symbols);

  React.useEffect(() => {
    setReviewOnly(searchParams.get('review') === '1');
  }, [searchParams]);

  const toggleReviewOnly = () => {
    const next = !reviewOnly;
    setReviewOnly(next);
    const params = new URLSearchParams(searchParams);
    if (next) params.set('review', '1');
    else params.delete('review');
    setSearchParams(params, { replace: true });
  };

  const enriched = useMemo(() => {
    const now = new Date();
    return cards.map((card, index) => {
      // 缺证据或缺必填项（核心逻辑/证伪条件/复查日）时不显示自动判定，
      // 避免用不完整资料给出「有效」等结论；补全后自动恢复显示。
      const check = missingThesisItems(card).length === 0
        ? evaluateThesis(card, prices[card.symbol], now)
        : null;
      const review = getThesisReviewStatus(card, check, now);
      return { card, check, review, index };
    });
  }, [cards, prices]);

  const reviewCounts = useMemo(() => {
    const counts = { total: 0, overdue: 0, dueToday: 0, priceTriggered: 0, stale: 0 };
    for (const item of enriched) {
      if (!item.review.needsReview) continue;
      counts.total += 1;
      if (item.review.kind === 'overdue') counts.overdue += 1;
      if (item.review.kind === 'due_today') counts.dueToday += 1;
      if (item.review.kind === 'price_triggered') counts.priceTriggered += 1;
      if (item.review.kind === 'stale') counts.stale += 1;
    }
    return counts;
  }, [enriched]);

  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const card of cards) {
      for (const tag of card.tags ?? []) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'));
  }, [cards]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const matched = enriched.filter(({ card, review }) => {
      if (stance !== 'all' && card.stance !== stance) return false;
      if (reviewOnly && !review.needsReview) return false;
      if (selectedTag && !(card.tags ?? []).includes(selectedTag)) return false;
      if (!keyword) return true;
      const archive = (card.research ?? []).flatMap((item) => [item.title, item.meta]);
      const tags = card.tags ?? [];
      return [card.symbol, card.name, card.thesis, card.catalysts, card.risks, card.invalidation, ...tags, ...archive]
        .some((field) => field.toLowerCase().includes(keyword));
    });
    if (!reviewOnly) return matched;
    return [...matched].sort(
      (a, b) => (a.review.priority - b.review.priority)
        || (b.review.overdueDays - a.review.overdueDays)
        || (a.index - b.index),
    );
  }, [enriched, query, reviewOnly, selectedTag, stance]);

  const updateCardTags = async (card: ThesisCard, nextTags: string[]) => {
    const owner = accountId();
    try {
      await withLocalWrite(owner, () => {
        const current = useThesisStore.getState().cards.find((item) => item.id === card.id);
        if (JSON.stringify(current) !== JSON.stringify(card)) throw Error('观点已变化');
        setTags(card.symbol, nextTags);
      });
    } catch {
      message.warning('标签未更新，请刷新核对');
    }
  };

  const commitNewTag = async (card: ThesisCard) => {
    const tag = tagDraft.trim();
    setEditingTagSymbol(null);
    setTagDraft('');
    if (!tag) return;
    await updateCardTags(card, [...(card.tags ?? []), tag]);
  };

  const confirmDelete = (card: ThesisCard) => {
    const owner = accountId();
    Modal.confirm({
      title: '删除观点卡',
      content: `删除「${card.name}」的观点卡与全部复盘记录？此操作不可恢复。`,
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await withLocalWrite(owner, () => {
            const current = useThesisStore.getState().cards.find(c => c.id === card.id);
            if (JSON.stringify(current) !== JSON.stringify(card)) throw Error('观点已变化');
            remove(card.id);
          });
        } catch { message.warning('观点未删除，请刷新核对'); }
      },
    });
  };

  if (cards.length === 0) {
    return (
      <div>
        <ResearchArchiveActions />
        <EmptyState
          icon={<BulbOutlined style={{ fontSize: 48, color: 'var(--text-tertiary)' }} />}
          title="还没有观点卡"
          description="到个股详情页写下结论、催化、风险与证伪条件，观点会集中在这里，方便回看与复盘。"
          action={{ text: '去个股写观点', onClick: () => navigate('/stocks'), type: 'primary' }}
        />
      </div>
    );
  }

  return (
    <div>
      <ResearchArchiveActions />
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        {/* 375px 下筛选项总宽超过视口：只让筛选条内部横滚，不撑破页面 */}
        <div style={{ flex: '1 1 320px', minWidth: 0, maxWidth: '100%', overflowX: 'auto' }}>
          <Segmented
            value={stance}
            onChange={(value) => setStance(value as StanceFilter)}
            options={[
              { label: `全部 ${cards.length}`, value: 'all' },
              ...(Object.keys(THESIS_STANCE_LABEL) as ThesisStance[]).map((key) => ({
                label: `${THESIS_STANCE_LABEL[key]} ${cards.filter((card) => card.stance === key).length}`,
                value: key,
              })),
            ]}
            style={{ whiteSpace: 'nowrap' }}
          />
        </div>
        <Input
          prefix={<SearchOutlined />}
          placeholder="搜索公司、论点、标签、风险或证伪条件"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          allowClear
          style={{ flex: '1 1 220px', minWidth: 0, maxWidth: 360 }}
        />
      </div>

      <div
        data-testid="thesis-review-bar"
        style={{
          display: 'flex',
          gap: 10,
          flexWrap: 'wrap',
          alignItems: 'center',
          marginBottom: 12,
          padding: '10px 12px',
          borderRadius: 8,
          background: 'var(--bg-secondary, rgba(0,0,0,0.02))',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <Button
          size="small"
          type={reviewOnly ? 'primary' : 'default'}
          icon={<ClockCircleOutlined />}
          aria-pressed={reviewOnly}
          onClick={toggleReviewOnly}
        >
          待复查 {reviewCounts.total}
        </Button>
        {reviewCounts.overdue > 0 && <Tag color="error" title="按最高优先级分类计数（卡片内显示全部触发原因）" style={{ margin: 0 }}>逾期 {reviewCounts.overdue}</Tag>}
        {reviewCounts.dueToday > 0 && <Tag color="warning" title="按最高优先级分类计数（卡片内显示全部触发原因）" style={{ margin: 0 }}>今日到期 {reviewCounts.dueToday}</Tag>}
        {reviewCounts.priceTriggered > 0 && <Tag color="volcano" title="按最高优先级分类计数（卡片内显示全部触发原因）" style={{ margin: 0 }}>价格越界 {reviewCounts.priceTriggered}</Tag>}
        {reviewCounts.stale > 0 && <Tag title="按最高优先级分类计数（卡片内显示全部触发原因）" style={{ margin: 0 }}>久未复核 {reviewCounts.stale}</Tag>}
        <Text type="secondary" style={{ fontSize: 12 }}>
          仅按本地观点与当前返回行情提示复核，不自动修改立场或结论
        </Text>
      </div>

      {tagCounts.length > 0 && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
          <Button
            size="small"
            type={selectedTag === null ? 'primary' : 'default'}
            onClick={() => setSelectedTag(null)}
          >
            全部标签
          </Button>
          {tagCounts.map(([tag, count]) => (
            <Button
              key={tag}
              size="small"
              type={selectedTag === tag ? 'primary' : 'default'}
              onClick={() => setSelectedTag(selectedTag === tag ? null : tag)}
            >
              {`${tag} (${count})`}
            </Button>
          ))}
        </div>
      )}

      {filtered.length === 0 ? (
        <Empty
          description={reviewOnly ? '当前没有到期或触发复核的观点卡' : '没有匹配的观点卡'}
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {filtered.map(({ card, check, review }) => {
            const latestRevision = card.revisions[card.revisions.length - 1];
            const research = card.research ?? [];
            const firstEvidenceUrl = card.evidence.find((item) => item.url?.trim().startsWith('/'))?.url?.trim();
            const reviewColor = REVIEW_KIND_COLOR[review.kind] ?? 'var(--color-warning)';
            return (
              <Card
                key={card.id}
                data-testid="thesis-card"
                size="small"
                title={(
                  <Space size={8} wrap>
                    <Link to={`/stocks/${card.symbol}`} style={{ fontWeight: 700 }}>
                      {card.name} <Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>{card.symbol}</Text>
                    </Link>
                    <Tag style={{
                      color: THESIS_STANCE_COLOR[card.stance],
                      background: 'transparent',
                      borderColor: 'currentColor',
                      margin: 0,
                    }}>
                      {THESIS_STANCE_LABEL[card.stance]}
                    </Tag>
                    <Tag>置信度 {THESIS_CONFIDENCE_LABEL[card.confidence]}</Tag>
                  </Space>
                )}
                extra={(
                  <Space size={4}>
                    <Link to={`/stocks/${card.symbol}`}><Button size="small" type="text" icon={<EditOutlined />}>更新</Button></Link>
                    <Button size="small" type="text" danger icon={<DeleteOutlined />} onClick={() => confirmDelete(card)}>删除</Button>
                  </Space>
                )}
                style={{ border: '1px solid var(--border-subtle)' }}
              >
                {review.needsReview && (
                  <div
                    data-testid="thesis-review-alert"
                    style={{
                      marginBottom: 10,
                      padding: '8px 10px',
                      borderRadius: 6,
                      background: 'var(--bg-secondary, rgba(0,0,0,0.02))',
                      borderLeft: '3px solid ' + reviewColor,
                      display: 'flex',
                      gap: 8,
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                  >
                    <Space size={8} wrap style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      <Text strong style={{ fontSize: 12, color: reviewColor }}>
                        {review.label}
                      </Text>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {review.reasons.join('；')}
                      </Text>
                    </Space>
                    <Space size={12} wrap>
                      {firstEvidenceUrl && (
                        <Link to={firstEvidenceUrl} style={{ fontSize: 12 }}>回看证据</Link>
                      )}
                      <Link to={`/stocks/${card.symbol}#stock-thesis`} style={{ fontSize: 12 }}>去复核</Link>
                    </Space>
                  </div>
                )}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
                  {(card.tags ?? []).map((tag) => (
                    <Tag
                      key={tag}
                      closable
                      style={{ margin: 0 }}
                      onClose={(event) => {
                        event.preventDefault();
                        void updateCardTags(card, (card.tags ?? []).filter((item) => item !== tag));
                      }}
                    >
                      {tag}
                    </Tag>
                  ))}
                  {editingTagSymbol === card.symbol ? (
                    <Input
                      size="small"
                      autoFocus
                      value={tagDraft}
                      placeholder="输入标签后回车"
                      onChange={(event) => setTagDraft(event.target.value)}
                      onPressEnter={() => void commitNewTag(card)}
                      onBlur={() => void commitNewTag(card)}
                      style={{ width: 140 }}
                    />
                  ) : (
                    <Button
                      size="small"
                      type="dashed"
                      icon={<PlusOutlined />}
                      onClick={() => {
                        setEditingTagSymbol(card.symbol);
                        setTagDraft('');
                      }}
                    >
                      标签
                    </Button>
                  )}
                </div>
                <Paragraph style={{ marginBottom: 10, whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>
                  {card.thesis || '尚未写下核心逻辑'}
                </Paragraph>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 10 }}>
                  <div>
                    <Text type="secondary" style={{ fontSize: 12 }}>催化</Text>
                    <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{filled(card.catalysts)}</div>
                  </div>
                  <div>
                    <Text type="secondary" style={{ fontSize: 12 }}>风险</Text>
                    <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{filled(card.risks)}</div>
                  </div>
                  <div>
                    <Text type="secondary" style={{ fontSize: 12 }}>证伪条件</Text>
                    <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{filled(card.invalidation)}</div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    估值 {[card.valuation.buy, card.valuation.fair, card.valuation.sell].every((v) => v == null)
                      ? '未填写'
                      : `买入 ${card.valuation.buy ?? '—'} / 合理 ${card.valuation.fair ?? '—'} / 卖出 ${card.valuation.sell ?? '—'}`}
                  </Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    <HistoryOutlined style={{ marginRight: 4 }} />
                    版本 {card.revisions.length} · {formatTime(card.updatedAt)} · {card.reviewOn ? '复查日 '+card.reviewOn : '未设复查日'}
                  </Text>
                  {latestRevision && (
                    <Text type="secondary" style={{ fontSize: 12 }}>最近：{latestRevision.note}</Text>
                  )}
                </div>
                {check && (
                  <div
                    data-testid="thesis-auto-check"
                    style={{
                      marginTop: 10,
                      padding: '8px 10px',
                      borderRadius: 6,
                      background: 'var(--bg-secondary, rgba(0,0,0,0.02))',
                      borderLeft: '3px solid ' + THESIS_CHECK_COLOR[check.verdict],
                    }}
                  >
                    <Space size={8} wrap>
                      <Text strong style={{ fontSize: 12, color: THESIS_CHECK_COLOR[check.verdict] }}>
                        观点检查 · {check.label}
                      </Text>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {check.reasons.join('；')}
                      </Text>
                    </Space>
                  </div>
                )}
                <div style={{ marginTop: 8, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  {card.evidence.map((item) => (
                    item.url
                      ? <Link key={item.label} to={item.url} style={{ fontSize: 12 }}>{item.label}</Link>
                      : <Text key={item.label} type="secondary" style={{ fontSize: 12 }}>{item.label}</Text>
                  ))}
                </div>
                {research.length > 0 && (
                  <div style={{ marginTop: 10, borderTop: '1px solid var(--border-subtle)', paddingTop: 10 }}>
                    <div style={{ marginBottom: 6 }}>
                      <Text strong style={{ fontSize: 12 }}>研究档案</Text>
                      <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>{research.length} 条</Text>
                    </div>
                    <ThesisResearchLinks links={research} />
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default ThesisListView;

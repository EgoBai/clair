import { accountId, accountStorageKey } from '../../utils/authToken';
import { withLocalWrite } from '../../utils/accountStore';
import React, { useCallback, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { apiFetch } from '../../utils/api';
import { fundamentalDates, fundamentalKeys, fundamentals, type FundamentalEvidence, type FundamentalKey } from '@shared/fundamentals';
import {
  Button, Card, Select, Form, Input, InputNumber, Modal, Radio, Space, Tag, Typography, message,
} from 'antd';
import { BulbOutlined, EditOutlined, HistoryOutlined } from '@ant-design/icons';
import ThesisResearchSection from '../Research/ThesisResearchSection';
import {
  useThesisStore,
  THESIS_STANCE_LABEL,
  THESIS_STANCE_COLOR,
  THESIS_CONFIDENCE_LABEL,
  type ThesisCard,
  type ThesisConfidence,
  type ThesisEvidence, type ThesisInput,
  type ThesisRevision,
  type ThesisStance,
} from '../../store/useThesisStore';

import { missingThesisItems } from '../../utils/thesisCheck';

const { Text, Paragraph } = Typography;
const { TextArea } = Input;

interface StockThesisPanelProps {
  quoteLoading?: boolean;
  symbol: string;
  name: string;
}

interface ThesisFormValues {
  field?:FundamentalKey;
  reviewOn?:string;
  stance: ThesisStance;
  confidence: ThesisConfidence;
  thesis?: string;
  catalysts?: string;
  risks?: string;
  invalidation?: string;
  buy?: number | null;
  fair?: number | null;
  sell?: number | null;
}

type StockProof = FundamentalEvidence & { symbol: string };

// 无后缀入口可能由服务端补全市场。指定市场时必须精确匹配。
async function readProof(symbol: string, version?: string | null, signal?: AbortSignal): Promise<StockProof | null> {
  try {
    const query = version ? '?version=' + encodeURIComponent(version) : '';
    const response = await apiFetch('/api/screener/evidence/' + encodeURIComponent(symbol) + query, { cache: 'no-store', signal });
    const { success, dataSource, data } = await response.json();
    const stock = data?.symbol;
    const evidence = data?.evidence;
    if (success !== true || (dataSource != null && !['real', 'partial'].includes(dataSource))
      || typeof stock !== 'string' || (stock !== symbol && !(symbol === stock.split('.')[0] && /\.(SH|SZ|BJ)$/.test(stock)))
      || (evidence?.symbol != null && evidence.symbol !== stock)
      || typeof evidence?.id !== 'string' || !evidence.id || !evidence.values
      || (version && evidence.id !== version)) return null;
    return { ...evidence, symbol: stock };
  } catch {
    return null;
  }
}

function matchesCurrent(proof: StockProof, current: StockProof | null | undefined) {
  return current?.symbol === proof.symbol && current.id === proof.id && current.tradeDate === proof.tradeDate
    && fundamentalKeys.every(key => current.values[key] === proof.values[key]);
}

const stanceTagStyle = (stance: ThesisStance): React.CSSProperties => ({
  color: THESIS_STANCE_COLOR[stance],
  background: 'transparent',
  borderColor: 'currentColor',
  margin: 0,
});

const formatTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
};

// ── 可恢复草稿：未保存的编辑按账号 + 股票分区存放，换号互不可见 ──
const THESIS_DRAFT_BASE = 'clair_thesis_draft_v1';

interface ThesisDraft {
  values: ThesisFormValues;
  at: number;
}

const draftKeyFor = (symbol: string): string => `${accountStorageKey(THESIS_DRAFT_BASE)}:${symbol}`;

const hasDraftContent = (values: ThesisFormValues): boolean => Boolean(
  values.thesis?.trim() || values.catalysts?.trim() || values.risks?.trim() || values.invalidation?.trim()
  || values.reviewOn || values.field
  || typeof values.buy === 'number' || typeof values.fair === 'number' || typeof values.sell === 'number',
);

function readThesisDraft(symbol: string): ThesisDraft | null {
  try {
    const raw = localStorage.getItem(draftKeyFor(symbol));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ThesisDraft> | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.at !== 'number' || !parsed.values || typeof parsed.values !== 'object') return null;
    const values = parsed.values as ThesisFormValues;
    if (!Object.prototype.hasOwnProperty.call(THESIS_STANCE_LABEL, values.stance)) return null;
    if (!Object.prototype.hasOwnProperty.call(THESIS_CONFIDENCE_LABEL, values.confidence)) return null;
    if (!hasDraftContent(values)) return null;
    return { values, at: parsed.at };
  } catch {
    return null;
  }
}

function writeThesisDraft(symbol: string, values: ThesisFormValues): void {
  try {
    localStorage.setItem(draftKeyFor(symbol), JSON.stringify({ values, at: Date.now() }));
  } catch {
    /* 隐私模式或配额不足：草稿存不下也不阻断编辑 */
  }
}

function clearThesisDraft(symbol: string): void {
  try {
    localStorage.removeItem(draftKeyFor(symbol));
  } catch {
    /* ignore */
  }
}

const cardFormValues = (card: ThesisCard | undefined): ThesisFormValues => ({
  reviewOn: card?.reviewOn,
  field: undefined,
  stance: card?.stance ?? 'watch',
  confidence: card?.confidence ?? 'medium',
  thesis: card?.thesis ?? '',
  catalysts: card?.catalysts ?? '',
  risks: card?.risks ?? '',
  invalidation: card?.invalidation ?? '',
  buy: card?.valuation.buy ?? null,
  fair: card?.valuation.fair ?? null,
  sell: card?.valuation.sell ?? null,
});

/** 证据列表：带 evidenceId 的指向旧快照（可回看），其余保持文本。 */
const EvidenceLinks: React.FC<{ items: ThesisEvidence[]; symbol: string }> = ({ items, symbol }) => {
  if (!items.length) return <Text type="secondary" style={{ fontSize: 12 }}>未引用</Text>;
  return (
    <Space size={4} wrap>
      {items.map((item, index) => (item.evidenceId ? (
        <Link
          key={item.label + index}
          to={`/stocks/${symbol}?evidence=${encodeURIComponent(item.evidenceId)}#stock-thesis`}
          style={{ fontSize: 12 }}
        >
          {item.label}
        </Link>
      ) : (
        <Text key={item.label + index} type="secondary" style={{ fontSize: 12 }}>{item.label}</Text>
      )))}
    </Space>
  );
};

const compareRow = (label: string, before: React.ReactNode, after: React.ReactNode) => (
  <React.Fragment key={label}>
    <div style={{ color: 'var(--text-secondary)' }}>{label}</div>
    <div style={{ whiteSpace: 'pre-wrap', color: 'var(--text-primary)' }}>{before}</div>
    <div style={{ whiteSpace: 'pre-wrap', color: 'var(--text-primary)' }}>{after}</div>
  </React.Fragment>
);

const ThesisField: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div style={{ minWidth: 0 }}>
    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>{label}</div>
    <div style={{ fontSize: 13, color: value ? 'var(--text-primary)' : 'var(--text-tertiary)', whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>
      {value || '未填写'}
    </div>
  </div>
);

/**
 * 个股页的「我的观点」卡。
 * 本地保存，一只股票一张；冲突时保留用户自己的结论，不替用户判断。
 */
const StockThesisPanel: React.FC<StockThesisPanelProps> = ({ symbol, name, quoteLoading }) => {
  const card = useThesisStore((state) => state.cards.find((item) => item.symbol === symbol));
  const owner = accountId();
  const upsert = useThesisStore((state) => state.upsert);
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm<ThesisFormValues>();

  const [params]=useSearchParams();
  const version=params.get('evidence');
  const [proof,setProof]=useState<StockProof|null>(null);
  const [pending,setPending]=useState(false);
  const [draftAt,setDraftAt]=useState<number|null>(null);
  const [compare,setCompare]=useState<ThesisRevision|null>(null);
  // undefined 表示核对中，null 表示未能核实。只有确认同一股票有其他版本才提示历史。
  const [latest, setLatest] = useState<StockProof | null>();
  const [checkingSave, setCheckingSave] = useState(false);
  const saving = React.useRef<AbortController | null>(null);
  const recheckOnOpen = React.useRef(false);
  const historyVersion = version && latest && latest.id !== version ? version : null;
  const canCite = !!proof && (!version || matchesCurrent(proof, latest));

  React.useEffect(() => {
    setOpen(false);
    setProof(null);
    setCompare(null);
    recheckOnOpen.current = false;
  }, [version, symbol]);

  React.useLayoutEffect(() => {
    // 行情返回后锚点前才会插入关键指标，等待这次布局完成再定位。
    if (!version || quoteLoading) return;
    const panel = document.getElementById('stock-thesis');
    if (!panel) return;
    // 窄屏搜索栏分成两行，按实际高度（含安全区）给观点入口留出焦点边距。
    const header = document.querySelector('header.global-search-header');
    if (header) panel.style.scrollMarginTop = Math.ceil(header.getBoundingClientRect().height) + 12 + 'px';
    panel.scrollIntoView?.({ block: 'start', inline: 'nearest' });
  }, [version, symbol, quoteLoading]);

  React.useEffect(() => {
    let active = true;
    setLatest(undefined);
    if (version) void readProof(symbol).then(current => { if (active) setLatest(current); });
    return () => { active = false; };
  }, [symbol, version]);

  React.useEffect(() => {
    if (!open) return;
    let active = true;
    setPending(true);
    setProof(null);
    if (version && recheckOnOpen.current) {
      void readProof(symbol).then(current => {
        if (!active) return;
        recheckOnOpen.current = false;
        setLatest(current);
      });
    }
    void readProof(symbol, version).then(snapshot => {
      if (!active) return;
      setProof(snapshot);
      setPending(false);
    });
    return () => {
      active = false;
      saving.current?.abort();
    };
  }, [symbol, version, open]);

  React.useEffect(() => {
    if (open && !pending && !canCite && (!version || latest !== undefined)) {
      form.setFieldsValue({ field: undefined });
    }
  }, [open, pending, canCite, version, latest, form]);

  const openEditor = useCallback(() => {
    setProof(null);
    setPending(true);
    setCheckingSave(false);
    const base=cardFormValues(card);
    const draft=readThesisDraft(symbol);
    if (draft) {
      // 底层仍是 card 默认值 + 草稿覆盖；草稿只是未保存编辑，不是已保存观点。
      form.setFieldsValue({...base,...draft.values});
      setDraftAt(draft.at);
    } else {
      form.setFieldsValue(base);
      setDraftAt(null);
    }
    setOpen(true);
  }, [card, form, symbol]);

  const handleValuesChange = useCallback((_changed: unknown, all: ThesisFormValues) => {
    // 换号后放弃把旧账号的编辑写进新账号分区。
    if (accountId() !== owner) return;
    writeThesisDraft(symbol, all);
  }, [owner, symbol]);

  const discardDraft = useCallback(() => {
    clearThesisDraft(symbol);
    form.setFieldsValue(cardFormValues(card));
    setDraftAt(null);
  }, [card, form, symbol]);

  const cancelEditor = () => {
    saving.current?.abort();
    if (checkingSave && accountId() === owner) {
      // 只撤下本次未核实的选择。保留文字、估值等草稿和已保存的引用。
      const draft = readThesisDraft(symbol);
      if (draft?.values.field) writeThesisDraft(symbol, { ...draft.values, field: undefined });
      if (version) {
        setLatest(undefined);
        recheckOnOpen.current = true;
      }
    }
    setOpen(false);
  };

  const handleSave = useCallback(async () => {
    saving.current?.abort();
    const request = new AbortController();
    saving.current = request;
    let values: ThesisFormValues;
    try {
      values = await form.validateFields();
    } catch {
      if (!request.signal.aborted) message.warning('请先修正表单提示，草稿已保留');
      return;
    }
    if (request.signal.aborted) return;
    let evidence:ThesisEvidence[]=[...(card?.evidence || [])];
    // 未核实的草稿字段不随文字写入。已保存的引用不受影响。
    const k = canCite ? values.field : undefined;
    if (k && proof) {
      const n = proof.values[k];
      if (n == null || !Number.isFinite(n)) {
        message.warning('证据已变化，请重新选择'); return;
      }
      // 选择与保存之间也可能换版。再次读当前版，失败时保留草稿，允许只保存文字。
      setCheckingSave(true);
      const current = await readProof(symbol, null, request.signal);
      if (request.signal.aborted) return;
      setCheckingSave(false);
      if (!matchesCurrent(proof, current)) {
        if (version) setLatest(current);
        else setProof(null);
        form.setFieldsValue({ field: undefined });
        message.warning('本次未新增引用，草稿已保留。可再次保存个人判断。');
        return;
      }
      const [title,unit,,,source]=fundamentals[k];
      const nextItem:ThesisEvidence={
        type:'data',field:k,evidenceId:proof.id,rawValue:n,unit,source,
        inputs:proof.inputs?.[k],period:fundamentalDates(proof,k),tradeDate:proof.tradeDate,fetchedAt:proof.fetchedAt,
        label:`${title} ${n}${unit} · ${proof.tradeDate} · ${proof.id.slice(0,10)}`,
        url:`/stocks/${symbol}?evidence=${proof.id}#stock-thesis`,
      };
      // 同字段只保留当前快照的最新引用；旧引用完整留在 revision.previous 供对比回查。
      const firstIdx=evidence.findIndex(x=>x.field===k);
      const nextEvidence=evidence.filter(x=>x.field!==k);
      if (firstIdx>=0) nextEvidence.splice(Math.min(firstIdx,nextEvidence.length),0,nextItem);
      else nextEvidence.push(nextItem);
      evidence=nextEvidence;
    }
    const input: ThesisInput = {
      symbol,
      name,
      stance: values.stance,
      confidence: values.confidence,
      thesis: values.thesis ?? '',
      catalysts: values.catalysts ?? '',
      risks: values.risks ?? '',
      invalidation: values.invalidation ?? '',
      valuation: {
        buy: typeof values.buy === 'number' ? values.buy : null,
        fair: typeof values.fair === 'number' ? values.fair : null,
        sell: typeof values.sell === 'number' ? values.sell : null,
      },
      evidence,
      reviewOn:values.reviewOn || undefined,
    };
    // withLocalWrite 可能仍在等待其他标签页释放锁，实际落盘前再判断一次。
    const result = await withLocalWrite(owner, () => request.signal.aborted ? null : upsert(input)).catch(() => null);
    if (request.signal.aborted) return;
    if (!result) {
      // 保存失败不丢输入：草稿保留，刷新后仍可恢复。
      message.warning('观点有其他版本或本机写入失败，请先复制草稿再刷新比较（本次输入已留作草稿）');
      return;
    }
    clearThesisDraft(symbol);
    setDraftAt(null);
    setOpen(false);
    message.success(result.created ? '观点卡已创建' : '观点卡已更新，并记录了本次变化');
  }, [form, name, symbol, upsert, owner, card, proof, version, canCite]);

  const valuation = card?.valuation;
  const hasValuation = !!valuation && [valuation.buy, valuation.fair, valuation.sell].some((v) => typeof v === 'number');
  // 缺项只做提醒，不阻断保存（草稿可缺）。
  const missingItems = card ? missingThesisItems(card) : [];
  const historyHint = historyVersion
    ? `正在查看历史证据版本 ${historyVersion.slice(0, 12)}（不是当前快照，仅用于对照）`
    : '';

  return (
    <Card
      size="small"
      id="stock-thesis"
      title={(
        <Space size={8}>
          <BulbOutlined style={{ color: 'var(--color-warning)' }} />
          <span style={{ fontWeight: 700, color: 'var(--text-primary)', fontSize: 14 }}>我的观点</span>
          {card ? <Tag style={stanceTagStyle(card.stance)}>{THESIS_STANCE_LABEL[card.stance]}</Tag> : <Tag>未建立</Tag>}
        </Space>
      )}
      extra={(
        <Button size="small" type={card ? 'default' : 'primary'} icon={card ? <EditOutlined /> : undefined} onClick={openEditor}>
          {card ? '更新观点' : '写观点卡'}
        </Button>
      )}
      style={{ scrollMarginTop:76, marginBottom: 12, borderRadius: 8, border: '1px solid var(--border-subtle)' }}
    >
      {historyVersion && (
        <div data-testid="thesis-history-version" style={{ marginBottom: 8 }}>
          <Text type="warning" style={{ fontSize: 12 }}>{historyHint}</Text>
        </div>
      )}
      {!card ? (
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <Text type="secondary" style={{ fontSize: 13 }}>
            {version ? '已选中筛选快照。写观点时可选择引用的字段。' : '还没有观点卡。先写下你的判断、理由和证伪条件。'}
          </Text>
          <Link to="/knowledge?tab=theses" style={{ fontSize: 13 }}>查看全部观点卡</Link>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}>
            <Text type="secondary" style={{ fontSize: 12 }}>置信度 {THESIS_CONFIDENCE_LABEL[card.confidence]}</Text>
            <Text type="secondary" style={{ fontSize: 12 }}>更新于 {formatTime(card.updatedAt)}</Text>
            <Text type="secondary" style={{ fontSize: 12 }}>
              <HistoryOutlined style={{ marginRight: 4 }} />
              版本 {card.revisions.length} · {card.reviewOn ? `复查日 ${card.reviewOn}` : '未设复查日'}
            </Text>
          </div>

          {missingItems.length > 0 && (
            <div data-testid="thesis-missing">
              <Text type="secondary" style={{ fontSize: 12 }}>
                缺项：{missingItems.join('、')}（草稿可缺，不阻塞保存）
              </Text>
            </div>
          )}

          <Paragraph style={{ margin: 0, color: card.thesis ? 'var(--text-primary)' : 'var(--text-tertiary)', whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>
            {card.thesis || '尚未写下核心逻辑'}
          </Paragraph>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
            <ThesisField label="催化" value={card.catalysts} />
            <ThesisField label="风险" value={card.risks} />
            <ThesisField label="证伪条件" value={card.invalidation} />
          </div>

          <div style={{ fontSize: 13 }}>
            <span style={{ color: 'var(--text-secondary)', marginRight: 8 }}>估值区间</span>
            {hasValuation ? (
              <Space size={12} wrap>
                <span>买入 {valuation?.buy ?? '—'}</span>
                <span>合理 {valuation?.fair ?? '—'}</span>
                <span>卖出 {valuation?.sell ?? '—'}</span>
              </Space>
            ) : (
              <Text type="secondary">未填写</Text>
            )}
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <Space size={12} wrap>
              <Text type="secondary" style={{ fontSize: 12 }}>证据</Text>
              {!card.evidence.length && <Text type="secondary">尚未引用可复查字段</Text>}
              {card.evidence.map((item) => (
                item.url ? <Link key={item.label} to={item.url} style={{ fontSize: 12 }}>{item.label}</Link> : <Text key={item.label} type="secondary" style={{ fontSize: 12 }}>{item.label}</Text>
              ))}
            </Space>
            <Link to="/knowledge?tab=theses" style={{ fontSize: 12 }}>查看全部</Link>
          </div>

          {card.evidence.filter(item=>item.evidenceId).map(item=>
            <details key={item.label} style={{fontSize:12,overflowWrap:'anywhere'}}>
              <summary style={{cursor:'pointer'}}>核对引用 · {item.label}</summary>
              {item.period} · {item.source} · {item.inputs} · 获取于 {item.fetchedAt && formatTime(item.fetchedAt)} · 版本 {item.evidenceId}
            </details>)}
          {card.revisions.some(r=>r.previous) && <details>
            <summary style={{cursor:'pointer'}}>历次判断</summary>
            {card.revisions.filter(r=>r.previous).map((r, index)=>(
              <div key={`${r.at}-${index}`} data-testid="thesis-revision" style={{display:'flex',flexDirection:'column',gap:4,padding:'6px 0',fontSize:12,borderBottom:'1px dashed var(--border-subtle)'}}>
                <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center'}}>
                  <span style={{color:'var(--text-secondary)'}}>{formatTime(r.at)} · {r.note}</span>
                  <Button size="small" type="link" style={{padding:0}} onClick={()=>setCompare(r)}>对比当前</Button>
                </div>
                <div style={{color:'var(--text-secondary)',overflowWrap:'anywhere'}}>
                  修改前：{r.previous?.thesis || '未填写'} · 结论：{r.previous ? THESIS_STANCE_LABEL[r.previous.stance] : '未填写'} · 证伪条件：{r.previous?.invalidation || '未填写'} · 复查日：{r.previous?.reviewOn || '未填写'}
                </div>
                <div style={{display:'flex',gap:6,flexWrap:'wrap',alignItems:'center'}}>
                  <span style={{color:'var(--text-secondary)'}}>旧版证据：</span>
                  <EvidenceLinks items={r.previous?.evidence ?? []} symbol={symbol} />
                </div>
              </div>
            ))}
          </details>}
          <ThesisResearchSection card={{ ...card, research: card.research ?? [] }} />
        </div>
      )}

      <Modal
        title={card ? `更新观点 · ${name}` : `写观点卡 · ${name}`}
        open={open}
        onCancel={cancelEditor}
        onOk={handleSave}
        okButtonProps={{ loading: checkingSave }}
        okText="保存观点"
        cancelText="取消"
        width={680}
        destroyOnHidden
        styles={{ body: { maxHeight: '68vh', overflowY: 'auto', paddingRight: 8 } }}
      >
        <Form form={form} disabled={checkingSave} layout="vertical" initialValues={{ stance: 'watch', confidence: 'medium' }} onValuesChange={handleValuesChange}>
          {draftAt !== null && (
            <div data-testid="thesis-draft-hint" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8, padding: '4px 8px', borderRadius: 6, border: '1px dashed var(--color-warning)' }}>
              <Text type="warning" style={{ fontSize: 12 }}>已恢复未保存草稿（{formatTime(new Date(draftAt).toISOString())}）</Text>
              <Button data-testid="thesis-draft-discard" size="small" type="link" style={{ padding: 0 }} onClick={discardDraft}>放弃草稿</Button>
            </div>
          )}
          {historyVersion && (
            <div data-testid="thesis-history-version-modal" style={{ marginBottom: 8 }}>
              <Text type="warning" style={{ fontSize: 12 }}>{historyHint}</Text>
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(235px,100%),1fr))', gap: 12 }}>
            <Form.Item name="stance" label="结论">
              <Radio.Group optionType="button" buttonStyle="solid">
                {(Object.keys(THESIS_STANCE_LABEL) as ThesisStance[]).map((key) => (
                  <Radio.Button key={key} value={key}>{THESIS_STANCE_LABEL[key]}</Radio.Button>
                ))}
              </Radio.Group>
            </Form.Item>
            <Form.Item name="confidence" label="置信度">
              <Radio.Group optionType="button" buttonStyle="solid">
                {(Object.keys(THESIS_CONFIDENCE_LABEL) as ThesisConfidence[]).map((key) => (
                  <Radio.Button key={key} value={key}>{THESIS_CONFIDENCE_LABEL[key]}</Radio.Button>
                ))}
              </Radio.Group>
            </Form.Item>
          </div>
          <Form.Item name="field" label="引用基本面字段" extra={historyVersion
            ? '历史证据版本仅供对照，不可引用；请在最新快照页更新引用。' : pending ? '正在核对快照' :
            version && proof && !canCite ?
              `版本 ${version.slice(0,12)} · ${latest === undefined ? '正在核对当前版本' : '当前版本未核实'}，暂不可引用。仍可保存个人判断。` : proof ?
            `行情日 ${proof.tradeDate} · 版本 ${proof.id.slice(0,12)}。空值不可引用。` : '快照不可用，仍可保存自己的判断。'}>
            <Select allowClear placeholder="可选，保留原有证据" disabled={checkingSave || !canCite} options={proof?fundamentalKeys.map(k=>({
              value:k,disabled:!Number.isFinite(proof.values[k]),label:fundamentals[k][0]+' '+(proof.values[k]==null?
                '— '+proof.missing[k]:proof.values[k]+fundamentals[k][1]),
            })):[]}/>
          </Form.Item>
          <Form.Item name="reviewOn" label="复查日"><Input type="date" /></Form.Item>
          <Form.Item name="thesis"  label="核心逻辑（三句话以内）">
            <TextArea rows={3} maxLength={240} showCount placeholder="例如：高端酒需求稳定，直营占比提升带动利润率；当前估值低于三年中位。" />
          </Form.Item>
          <Form.Item name="catalysts" label="催化（未来 3–12 个月）">
            <TextArea rows={2} maxLength={400} placeholder="可观测的事件，不要写愿望。" />
          </Form.Item>
          <Form.Item name="risks" label="风险（什么会让逻辑失效）">
            <TextArea rows={2} maxLength={400} placeholder="写最可能推翻结论的那一条。" />
          </Form.Item>
          <Form.Item name="invalidation" label="证伪条件（可观测的指标或事件）">
            <TextArea rows={2} maxLength={400} placeholder="例如：单季营收同比转负，或批价连续两个季度下行。" />
          </Form.Item>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 12 }}>
            <Form.Item name="buy" label="买入区间">
              <InputNumber min={0} precision={2} style={{ width: '100%' }} placeholder="可空" />
            </Form.Item>
            <Form.Item name="fair" label="合理区间">
              <InputNumber min={0} precision={2} style={{ width: '100%' }} placeholder="可空" />
            </Form.Item>
            <Form.Item name="sell" label="卖出区间">
              <InputNumber min={0} precision={2} style={{ width: '100%' }} placeholder="可空" />
            </Form.Item>
          </div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            仅保存你选择的引用和自己的判断。数据保存在本机浏览器。
          </Text>
        </Form>
      </Modal>

      <Modal
        title={compare ? `对比当前 · ${name}` : '对比当前'}
        open={!!compare && !!card}
        onCancel={() => setCompare(null)}
        footer={<Button onClick={() => setCompare(null)}>关闭</Button>}
        width={720}
        destroyOnHidden
      >
        {compare && card && (
          <>
            {historyVersion && (
              <div data-testid="thesis-history-version-modal" style={{ marginBottom: 8 }}>
                <Text type="warning" style={{ fontSize: 12 }}>{historyHint}</Text>
              </div>
            )}
            <div
              data-testid="thesis-compare"
              style={{ display: 'grid', gridTemplateColumns: '72px minmax(0,1fr) minmax(0,1fr)', gap: '8px 12px', fontSize: 13, overflowWrap: 'anywhere' }}
            >
              <div />
              <div data-testid="thesis-compare-before" style={{ fontWeight: 600 }}>修改前（{formatTime(compare.at)}）</div>
              <div data-testid="thesis-compare-current" style={{ fontWeight: 600 }}>当前（{formatTime(card.updatedAt)}）</div>
              {compareRow('结论', THESIS_STANCE_LABEL[compare.previous?.stance ?? card.stance], THESIS_STANCE_LABEL[card.stance])}
              {compareRow('核心逻辑', compare.previous?.thesis || '未填写', card.thesis || '未填写')}
              {compareRow('证伪条件', compare.previous?.invalidation || '未填写', card.invalidation || '未填写')}
              {compareRow('复查日', compare.previous?.reviewOn || '未填写', card.reviewOn || '未填写')}
              {compareRow(
                '证据',
                <EvidenceLinks items={compare.previous?.evidence ?? []} symbol={symbol} />,
                <EvidenceLinks items={card.evidence} symbol={symbol} />,
              )}
            </div>
          </>
        )}
      </Modal>
    </Card>
  );
};

export default StockThesisPanel;

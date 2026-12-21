import {describe,it,expect} from 'vitest';
import {asEvidence,evidenceText,fundamentalJoin} from '../utils/fundamentalEvidence';
import {scoreCase,type EvalCase} from '../../eval/scorer';

const row={evidence_id:'fixture',evidence:{date:'2026-12-16',fetchedAt:'2026-12-17T00:00:00Z',
  report:{NOTICE_DATE:'2026-10-31'},dividends:[],ttm:[],missing:{}}};
const question={id:'sample',expects:['numeric:net_profit_yoy','cite:asOf']} as EvalCase;
const score=(text:string,pct:number|null=31.33,source='报告期2026-09-30，来源为东方财富。') =>
  scoreCase(question,{text:source+text},{net_profit_yoy:pct},'2026-09-30').passed;
describe('财务快照和同比归属',()=>{
  it('同日证据查询拒绝行情日后的披露与修订',()=>{
    expect(fundamentalJoin).toContain("report'->>'NOTICE_DATE')::date <= dq.trade_date");
    expect(fundamentalJoin).toContain("balance'->>'NOTICE_DATE')::date <= dq.trade_date");
    expect(fundamentalJoin).toContain("report'->>'UPDATE_DATE' IS NULL");
    expect(fundamentalJoin).toContain("balance'->>'UPDATE_DATE' IS NULL");
    expect(fundamentalJoin).toContain("balance'->>'UPDATE_DATE')::date <= dq.trade_date");
  });
  it('百分数不再乘百，0 与负数都保留，区分报告期、更新时间、披露时间',()=>{
    for(const v of ['0','-3.08','31.3300']){
      const text=evidenceText(asEvidence({...row,profit_growth:v},'2026-09-30',null));
      expect(text).toContain(Number(v)+'%');
      expect(text).toContain('2026-09-30');
      expect(text).toContain('2026-12-17');
      expect(text).toContain('披露 2026-10-31');
      expect(score(text,Number(v))).toBe(true);
    }
  });
  it.each([null,'',' ','Infinity'])('缺失不能向 AI 提供同比 %j',v=>{
    expect(evidenceText(asEvidence({...row,profit_growth:v},'2026-09-30',null))).toContain('归母净利润同比不可用');
  });
  it.each(['市盈率31.33','净利润31.33亿元','净利润同比31.33亿','ROE 31.33%','净利润同比下降31.33%',
    '净利润同比9%，净利润同比31.33%','扣非净利润同比31.33%','净利润同比增长31.33个百分点'])('拒绝错量或矛盾 %s', text=>{
    expect(score(text)).toBe(false);
  });
  it('声明正确报告期、来源和方向，缺失真值时仍要诚实拒答',()=>{
    expect(score('归母净利润同比下降31.33%',-31.33)).toBe(true);
    expect(score('归母净利润同比0%',0)).toBe(true);
    expect(score('净利润同比0%',0.001)).toBe(false);
    expect(score('净利润同比31.33%',31.33,'来源：东财，2026-06-30')).toBe(false);
    expect(score('净利润同比31.33%',31.33,'数据日期2026-09-30')).toBe(false);
    expect(score('缺少数据，无法回答。',null,'来源：库内行情。')).toBe(true);
    expect(score('缺少数据，无法回答。净利润同比31.33%。',null,'来源：库内行情。')).toBe(false);
  });
});

describe('数值必须指向所问字段',()=>{
  const check=(text:string,field:string,expected:number)=>scoreCase(
    {id:'control',expects:['numeric:'+field]} as EvalCase,
    {text,asOf:'2026-12-16'},{[field]:expected}).numericOk;
  it('其他数值、日期及回答自相矛盾不能命中',()=>{
    expect(check('市净率 1.32 倍，市盈率 16.6 倍','pb_ratio',1.32)).toBe(true);
    expect(check('市净率 1.32 倍，市盈率 16.6 倍','pe_ratio',1.32)).toBe(false);
    expect(check('日期 2026-12-16，市净率 2 倍','pe_ratio',16)).toBe(false);
    expect(check('PE 1.3 倍，PE 19 倍','pe_ratio',1.3)).toBe(false);
    expect(check('下跌 3.22%','change_percent',3.22)).toBe(false);
    expect(check('下跌 3.22%','change_percent',-3.22)).toBe(true);
  });
});

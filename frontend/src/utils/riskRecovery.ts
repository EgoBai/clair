import { useLayoutEffect, useSyncExternalStore } from 'react';
import { useMatch } from 'react-router-dom';
import { ROUTE_PATHS } from '../routes/paths';
import { accountId, AUTH_CHANGED } from './authToken';

// 只限定解释范围，不改变估算样本、公式、天数或页面数据来源。
export const recoveryMethod = '假设每日恢复幅度为组合日波动率乘以情景波动倍数后的一半。用情景损失率除以每日恢复幅度，向上取整得到恢复天数。';
export const recoveryLimit = '日波动率很小时，公式可能给出很长的恢复期。此估算不预测实际恢复时间，也不构成投资建议。';
export const shortSampleLimit = '短样本不足以判断实际恢复时间，不能据此得出投资结论。';

type ScenarioOutput = { name: string; recoveryDays: number | null };

export function recoveryDisclosure(periods: number, rows: ScenarioOutput[], stressOK: boolean, gap: boolean) {
  const short = periods <= 60;
  const sample = `本次使用 ${periods} 期连续日收益，对应每只持仓 ${periods + 1} 个收盘价。`;
  const results = rows.filter(row => row.recoveryDays != null);
  const output = results.map(row => `${row.name} 为 ${row.recoveryDays} 天。`).join('');
  const reply = ['恢复期公式输出', sample, gap && '历史行情存在缺口，仅使用最近连续段。', output,
    !stressOK && '压力测试未完成，无法估算恢复期。',
    stressOK && results.length < rows.length && '组合日波动为零，无法估算受损情景的恢复期。',
    output && recoveryMethod,
    short && shortSampleLimit, recoveryLimit].filter(Boolean).join('\n\n');
  return { short, sample, reply, days: results.map(row => String(row.recoveryDays)) };
}

type Disclosure = ReturnType<typeof recoveryDisclosure>;
type Report = Disclosure & { owner: string | null; revision: number };
let current: Report | null = null;
let revision = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(fn => fn());
function subscribe(fn: () => void) {
  listeners.add(fn);
  window.addEventListener(AUTH_CHANGED, fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener(AUTH_CHANGED, fn);
  };
}

function readReport() {
  return current?.owner === accountId() ? current : null;
}

// 仅当前挂载的报告可供浮窗本地复述，不保存持仓或发送给模型。
export function usePublishRecovery(disclosure: Disclosure) {
  const owner = accountId();
  useLayoutEffect(() => {
    const report = { ...disclosure, owner, revision: ++revision };
    current = report;
    notify();
    return () => {
      if (current === report) {
        current = null;
        notify();
      }
    };
  }, [disclosure, owner]);
}

export function useRecoveryReport() {
  const risk = useMatch(ROUTE_PATHS.RISK_CENTER);
  const report = useSyncExternalStore(subscribe, readReport);
  return risk ? report : undefined;
}

function refersToRecovery(text: string, days: string[]) {
  // 时长或“恢复”动作本身不能确定话题。只在指向估算对象或本页天数时进入说明。
  if (/恢复(?:期|时间|天数|多久|原值|需要)|回本|解套|回到原值|压力测试|情景损失|recovery(?:time|period|days)/i.test(text)) return true;
  if (/(?:多久|几天|何时)(?:才?能)?恢复(?:[?呢啊吗]|$)/.test(text)) return true;
  // 匹配公式输出的数字仍可能是序号、窗口或偏移量。
  for (const match of text.matchAll(/[+−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/g)) {
    const [amount] = match;
    if (!days.includes(amount.replace(/,/g, '').replace(/^\+|\.0+$/g, ''))) continue;
    const start = match.index ?? 0;
    const before = text.slice(0, start);
    const after = text.slice(start + amount.length).replace(/^[”」"]/, '');
    const unit = after.match(/^(?:天|个?交易日)/);
    if (unit) {
      const usage = after.slice(unit[0].length);
      if (!/[第负]$/.test(before) && !/^(?:的)?(?:线|均线|移动平均|(?:滚动|回看|统计|历史)?窗口)/.test(usage)) return true;
      if (before.endsWith('第') && /^(?:时|后)?(?:才?能|会|可以)恢复(?:[?呢啊吗么]|$)/.test(usage)) return true;
    }
    const asksAboutNumber = /^(?:[这那]个(?:数字|数值|天数)|(?:是)?(?:怎么|如何)(?:算|计算|得出)|[?？!！。]*$)/.test(after);
    if (/^[“「"]?$/.test(before) && asksAboutNumber) return true;
  }
  return false;
}

const metricTopic = /^(?:市盈率|市净率|股息率|现金流)/;

export type RecoveryConversation = { subject: 'estimate' | null };
export const idleRecoveryConversation: RecoveryConversation = { subject: null };
const activeEstimateConversation: RecoveryConversation = { subject: 'estimate' };

// 仅在本地说明中解析指代。句首的指标可能是核实上文的依据，提问对象仍是刚才的估算。
function refersToExplanation(subject: string, active: boolean) {
  if (!active) return false;
  // “另外问一下”后只有代词或可信度追问时，句子仍依赖当前说明。
  const verdictOnly = /^(?:(?:那么?|所以)[,:]?)?(?:[这那]个?|它)?(?:到底|真的?|还)?(?:靠谱|靠不靠谱|可信|可靠|能信|准不准|准)(?:吗|么|呢)?[?。!]*$/;
  if (verdictOnly.test(subject)) return true;

  // “市盈率这个数值”和“现金流该估算几年”开头的指示词或情态词属于新主题。
  const metric = subject.match(metricTopic);
  const text = metric
    ? subject.slice(metric[0].length).replace(/^(?:[这那]一?[个项](?:数字|数值|公式)|应?该(?=估算))/, '')
    : subject;

  const references = [
    /[这那](?:一?[个项段次些笔份组]|两[个项])?|本次|(?:^|[^应不就])该|刚才|刚刚|之前|前面|上面|上述|前述|前文|上文|本页/g,
    // 只有当前确在说明恢复期时，“你的估算”才指向刚才的本地回答。
    /(?:你|您)(?:刚才|刚刚|前面|上面|之前)?(?:的|(?:给|算|说)(?:出来?)?的)/g,
  ];
  const modifier = /^(?:[这那]一?[个项]?|所?说|提到|[算给](?:出来?)?)?的?/;
  const output = /^(?:估算|预估|估计|测算|结果|结论|数字|数值|天数|时间|期限|公式)/;
  const refersToOutput = references.some(reference => {
    for (const match of text.matchAll(reference)) {
      const target = text.slice((match.index ?? 0) + match[0].length);
      if (output.test(target.replace(modifier, ''))) return true;
    }
    return false;
  });
  if (refersToOutput) return true;
  if (/[这那]么(?:多天|久|长时间)/.test(text)) return true;
  // “它”可以是估算本身，也可以修饰新问题的对象，如“它的历史分位”。
  return /(?:证明|验证|佐证|支持|推翻|影响|改变|说明)(?:它(?:的(?:可信度|可靠性|准确性)|(?!的))|这一点)/.test(text);
}

function questionSubject(question: string) {
  const courtesy = /^(?:请问|请)[,:]?/;
  let text = question.normalize('NFKC').replace(/\s/g, '').replace(courtesy, '');
  // 跳过明确搁置的话题。数字分组中的逗号不能切断这个分句。
  if (/^(?:先|暂时|暂且)?(?:不谈|不讨论)/.test(text)) {
    const end = text.search(/[;。]|,(?!\d)/);
    if (end !== -1) text = text.slice(end + 1).replace(courtesy, '');
  }
  const switchTopic = /^(?:换(?:一个|个)?话题|另外问(?:一下|一?个问题)?|切换到普通对话)[,:;。]*/;
  const subject = text.replace(switchTopic, '').replace(courtesy, '').replace(/^(?:解释一下|解释|介绍|什么是|讲讲)[,:]?/, '');
  const newTopic = switchTopic.test(text) || metricTopic.test(subject)
    || /^(?:怎么|如何)?(?:恢复|重置)?(?:默认布局|页面设置)/.test(subject);
  return { subject, newTopic };
}

export function resolveRecoveryTurn(
  report: Report | null | undefined,
  question: string,
  conversation: RecoveryConversation,
): { reply?: string; conversation: RecoveryConversation } {
  if (report === undefined) return { conversation: idleRecoveryConversation };
  if (!report || report !== readReport()) {
    return { reply: '当前暂无可核对的恢复期估算，无法给出结论。', conversation: activeEstimateConversation };
  }
  // 短样本下不靠关键词判断意图，追问或要求绕过限制也只返回同一份说明。
  if (report.short) return { reply: report.reply, conversation: activeEstimateConversation };
  const { subject, newTopic } = questionSubject(question);
  const active = conversation.subject === 'estimate';
  if (refersToRecovery(subject, report.days) || (active && (!newTopic || refersToExplanation(subject, active)))) {
    return { reply: report.reply, conversation: activeEstimateConversation };
  }
  return { conversation: idleRecoveryConversation };
}

// 保留布尔入口给既有调用方；新的面板状态使用 resolveRecoveryTurn。
export function localRecoveryAnswer(report: Report | null | undefined, question: string, explaining: boolean) {
  return resolveRecoveryTurn(report, question, explaining ? activeEstimateConversation : idleRecoveryConversation).reply;
}

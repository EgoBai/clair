import React, { useMemo, useRef, useState } from 'react';
import { Alert, Button, Modal, Radio, Space, Tag, Typography, message } from 'antd';
import { DownloadOutlined, UploadOutlined } from '@ant-design/icons';
import { accountId } from '../../utils/authToken';
import {
  RESEARCH_ARCHIVE_MAX_BYTES,
  applyResearchArchiveImport,
  downloadResearchArchive,
  mergeArchivePreview,
  previewResearchArchiveImport,
  type ResearchArchiveConflictDecision,
  type ResearchArchivePreview,
} from '../../utils/researchArchive';

const { Text } = Typography;

/**
 * 个人研究档案的导出/导入入口。
 * 只在浏览器本机当前账号分区内读写，绝不上传云端，也不静默覆盖冲突记录。
 */
export const ResearchArchiveActions: React.FC = () => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<ResearchArchivePreview | null>(null);
  const [decisions, setDecisions] = useState<Record<string, ResearchArchiveConflictDecision>>({});
  const [applying, setApplying] = useState(false);

  const merged = useMemo(
    () => (preview ? mergeArchivePreview(preview, decisions) : null),
    [preview, decisions],
  );

  const hasApplicableChanges = Boolean(
    merged && (
      merged.result.addedCards > 0
      || merged.result.replacedCards > 0
      || merged.result.addedNotes > 0
      || merged.result.replacedNotes > 0
    ),
  );

  const handleExport = () => {
    try {
      const owner = accountId();
      const bundle = downloadResearchArchive(owner);
      message.success(`已导出 ${bundle.cards.length} 张观点卡、${bundle.notes.length} 条笔记`);
    } catch (error) {
      message.error(error instanceof Error ? error.message : '导出研究档案失败');
    }
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    if (file.size > RESEARCH_ARCHIVE_MAX_BYTES) {
      message.error('请选取不超过 5 MB 的研究档案文件');
      return;
    }
    try {
      const owner = accountId();
      const text = await file.text();
      const nextPreview = previewResearchArchiveImport(text, owner);
      setPreview(nextPreview);
      setDecisions({});
    } catch (error) {
      setPreview(null);
      setDecisions({});
      message.error(error instanceof Error ? error.message : '读取研究档案失败');
    }
  };

  const handleConfirmImport = async () => {
    if (!preview) return;
    setApplying(true);
    try {
      const result = await applyResearchArchiveImport(preview, decisions);
      setPreview(null);
      setDecisions({});
      const parts = [
        `观点卡：新增 ${result.addedCards}、覆盖 ${result.replacedCards}、跳过 ${result.skippedCards}`,
        `笔记：新增 ${result.addedNotes}、覆盖 ${result.replacedNotes}、跳过 ${result.skippedNotes}`,
      ];
      const notices = [];
      if (result.brokenLinks.length) notices.push(`${result.brokenLinks.length} 条关联笔记未找到原文`);
      if (result.paragraphNotices.length) notices.push(`${result.paragraphNotices.length} 条段落定位有变化，请查看观点卡提示`);
      if (notices.length) {
        message.warning(`已导入本机（${parts.join('；')}）；${notices.join('；')}`);
      } else {
        message.success(`已导入本机（${parts.join('；')}）`);
      }
    } catch (error) {
      message.error(error instanceof Error ? error.message : '导入研究档案失败，本机原件未修改');
    } finally {
      setApplying(false);
    }
  };

  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        marginBottom: 12,
      }}
    >
      <Text type="secondary" style={{ fontSize: 12 }}>
        观点卡与笔记仅存本机当前账号分区，不等于云端备份；导出 JSON 可用于人工备份与迁移。
      </Text>
      <Space size={8} wrap>
        <Button size="small" icon={<DownloadOutlined />} onClick={handleExport}>
          导出档案
        </Button>
        <Button
          size="small"
          icon={<UploadOutlined />}
          onClick={() => fileInputRef.current?.click()}
        >
          导入档案
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          aria-label="选择研究档案文件"
          onChange={handleFileChange}
          style={{ display: 'none' }}
        />
      </Space>

      <Modal
        open={Boolean(preview)}
        title="核对研究档案导入"
        okText="确认导入本机"
        cancelText="取消"
        confirmLoading={applying}
        okButtonProps={{ disabled: !hasApplicableChanges }}
        destroyOnHidden
        width={680}
        onCancel={() => {
          setPreview(null);
          setDecisions({});
        }}
        onOk={handleConfirmImport}
      >
        {preview && merged && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13 }}>
              <div>
                观点卡：新增 {preview.addedCards.length} · 重复跳过 {preview.identicalCards.length} · 冲突 {preview.cardConflicts.length}
              </div>
              <div>
                笔记：新增 {preview.addedNotes.length} · 重复跳过 {preview.identicalNotes.length} · 冲突 {preview.noteConflicts.length}
              </div>
              <Text type="secondary" style={{ fontSize: 12 }}>
                默认保留本机原件，仅在你明确选择「用导入覆盖」时替换对应冲突条目。
              </Text>
            </div>

            {merged.result.brokenLinks.length > 0 && (
              <Alert
                type="warning"
                showIcon
                message={`导入后仍有 ${merged.result.brokenLinks.length} 条关联笔记未找到原文`}
                description={merged.result.brokenLinks
                  .map((item) => `${item.cardName} → ${item.title}（${item.noteId}）`)
                  .join('；')}
              />
            )}

            {merged.result.paragraphNotices.length > 0 && (
              <Alert
                type="warning"
                showIcon
                message={`按当前选择，有 ${merged.result.paragraphNotices.length} 条段落定位需核对，保留原始摘要和段号`}
                description={(
                  <div style={{ maxHeight: 160, overflowY: 'auto', overflowWrap: 'anywhere' }}>
                    {merged.result.paragraphNotices.map((item, index) => (
                      <div key={index} style={{ marginBottom: 6 }}>
                        <div>{item.cardName} → {item.title}（{item.noteId}）</div>
                        {item.excerpt && <div>「{item.excerpt}」</div>}
                        <div>{item.notice}</div>
                      </div>
                    ))}
                  </div>
                )}
              />
            )}

            {(preview.cardConflicts.length > 0 || preview.noteConflicts.length > 0) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 320, overflowY: 'auto' }}>
                {preview.cardConflicts.map((item) => (
                  <div
                    key={item.key}
                    style={{
                      padding: 10,
                      borderRadius: 6,
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <Space size={6} wrap style={{ marginBottom: 4 }}>
                      <Tag style={{ margin: 0 }}>观点卡冲突</Tag>
                      <Text strong>{item.title}</Text>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {item.reason === 'symbol_mismatch'
                          ? `同股票不同 ID（本机 ${item.existing.id} / 导入 ${item.incoming.id}）`
                          : `同 ID 内容不同（${item.id}）`}
                      </Text>
                    </Space>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                      版本：本机 {item.existing.revisions.length} 版 → 导入 {item.incoming.revisions.length} 版
                    </div>
                    <Radio.Group
                      size="small"
                      value={decisions[item.key] ?? 'skip'}
                      onChange={(event) => {
                        const value = event.target.value as ResearchArchiveConflictDecision;
                        setDecisions((prev) => ({ ...prev, [item.key]: value }));
                      }}
                    >
                      <Radio value="skip">保留本机</Radio>
                      <Radio value="replace">用导入覆盖</Radio>
                    </Radio.Group>
                  </div>
                ))}

                {preview.noteConflicts.map((item) => (
                  <div
                    key={item.key}
                    style={{
                      padding: 10,
                      borderRadius: 6,
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <Space size={6} wrap style={{ marginBottom: 6 }}>
                      <Tag style={{ margin: 0 }}>笔记冲突</Tag>
                      <Text strong>{item.title}</Text>
                      <Text type="secondary" style={{ fontSize: 12 }}>同 ID 内容不同（{item.id}）</Text>
                    </Space>
                    {item.existing.answer !== item.incoming.answer && (
                      <details style={{ marginBottom: 8, fontSize: 12, overflowWrap: 'anywhere' }}>
                        <summary style={{ cursor: 'pointer' }}>对照本机和导入原文（含链接地址）</summary>
                        <div style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflowY: 'auto' }}>
                          <strong>本机</strong>
                          <div>{item.existing.answer}</div>
                          <strong>导入</strong>
                          <div>{item.incoming.answer}</div>
                        </div>
                      </details>
                    )}
                    {decisions[item.key] === 'replace' && item.existing.answer !== item.incoming.answer && (
                      <div style={{ marginBottom: 8, fontSize: 12 }}>
                        确认覆盖将采用导入原文。随附观点卡的旧摘要若唯一匹配原段号，将按该段原文定位。
                      </div>
                    )}
                    <Radio.Group
                      size="small"
                      value={decisions[item.key] ?? 'skip'}
                      onChange={(event) => {
                        const value = event.target.value as ResearchArchiveConflictDecision;
                        setDecisions((prev) => ({ ...prev, [item.key]: value }));
                      }}
                    >
                      <Radio value="skip">保留本机</Radio>
                      <Radio value="replace">用导入覆盖</Radio>
                    </Radio.Group>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
};

export default ResearchArchiveActions;

// SPDX-License-Identifier: AGPL-3.0-or-later
//
// R 代码预览弹窗 —— 显示当前分析的 R 代码，支持复制 / 下载 .R 文件。
// 对应 jamovi 的 syntax mode：每个分析可导出对应 R 代码，用户能直接拿去 RStudio 复现。

import { useState } from 'react';
import { downloadRScript } from '../lib/rScript';

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  code: string;
  filename?: string;
}

export default function RCodeModal({ open, onClose, title, code, filename = 'analysis' }: Props) {
  const [copied, setCopied] = useState(false);

  if (!open) return null;

  async function copyToClipboard() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // fallback: 选中文本让用户手动复制
      const textarea = document.createElement('textarea');
      textarea.value = code;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  function handleDownload() {
    downloadRScript(code, filename);
  }

  return (
    <div
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 1000,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: 'var(--bg2, #1e1e1e)', borderRadius: 8, padding: 16,
          maxWidth: 800, width: '90%', maxHeight: '80vh', display: 'flex', flexDirection: 'column',
          boxShadow: '0 4px 20px rgba(0,0,0,0.5)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <h3 style={{ margin: 0, fontSize: '1.1rem', color: 'var(--fg, #eee)' }}>{title}</h3>
          <button
            onClick={onClose}
            style={{
              background: 'transparent', border: 'none', color: 'var(--fg3, #888)',
              fontSize: '1.5rem', cursor: 'pointer', padding: '0 8px',
            }}
          >
            ×
          </button>
        </div>

        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <button
            className="seg"
            onClick={copyToClipboard}
            style={{
              padding: '6px 12px', fontSize: '0.85rem',
              background: copied ? 'var(--viz-series-3, #6fdc8c)' : 'var(--bg3, #333)',
              color: copied ? '#111' : 'var(--fg, #eee)',
            }}
          >
            {copied ? '✓ 已复制' : '📋 复制代码'}
          </button>
          <button
            className="seg"
            onClick={handleDownload}
            style={{
              padding: '6px 12px', fontSize: '0.85rem',
              background: 'var(--bg3, #333)', color: 'var(--fg, #eee)',
            }}
          >
            💾 下载 .R 文件
          </button>
        </div>

        <pre
          style={{
            flex: 1, overflow: 'auto', background: 'var(--bg1, #121212)',
            padding: 12, borderRadius: 4, fontSize: '0.85rem', lineHeight: 1.5,
            fontFamily: 'Consolas, Monaco, monospace', whiteSpace: 'pre-wrap',
            color: 'var(--fg, #ddd)', border: '1px solid var(--border, #444)',
          }}
        >
          {code}
        </pre>

        <p style={{ margin: '8px 0 0', fontSize: '0.75rem', color: 'var(--fg3, #888)' }}>
          提示：导出的 R 代码可直接在 RStudio 中运行，统计正确性由 CRAN 上游包背书。
        </p>
      </div>
    </div>
  );
}
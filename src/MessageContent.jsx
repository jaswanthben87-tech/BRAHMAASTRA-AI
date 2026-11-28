import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

function renderInlineMarkdown(text) {
  // Split inline code spans (`...`) and bold spans (**...**) safely without dangerouslySetInnerHTML.
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((token, idx) => {
    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      return <code className="inline-code" key={idx}>{token.slice(1, -1)}</code>;
    }
    if (token.startsWith('**') && token.endsWith('**') && token.length >= 4) {
      return <strong key={idx}>{token.slice(2, -2)}</strong>;
    }
    return <React.Fragment key={idx}>{token}</React.Fragment>;
  });
}

function CodeBlock({ language, code }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      if (typeof window.brahmastra?.copyText === 'function') {
        await window.brahmastra.copyText(code);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        throw new Error('Clipboard API unavailable');
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      try {
        const area = document.createElement('textarea');
        area.value = code;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        if (ok) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
          return;
        }
      } catch {
        // Ignore fallback failure.
      }
      setCopied(false);
    }
  }

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span>{language || 'code'}</span>
        <button type="button" onClick={handleCopy} title="Copy code">
          {copied ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
        </button>
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

function TextSegment({ text }) {
  const lines = text.split('\n');
  return (
    <div className="md-text">
      {lines.map((line, idx) => {
        const headingMatch = line.match(/^#{1,3}\s+(.+)$/);
        if (headingMatch) {
          return <div className="md-heading" key={idx}>{renderInlineMarkdown(headingMatch[1])}</div>;
        }
        if (!line.trim()) {
          return <div className="md-spacer" key={idx} />;
        }
        return <div className="md-line" key={idx}>{renderInlineMarkdown(line)}</div>;
      })}
    </div>
  );
}

export default function MessageContent({ content }) {
  const source = String(content || '');
  const parts = [];
  const fenceRegex = /```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;

  while ((match = fenceRegex.exec(source)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ type: 'text', value: source.slice(lastIndex, match.index) });
    }
    parts.push({ type: 'code', language: match[1].trim(), value: match[2].replace(/\n$/, '') });
    lastIndex = fenceRegex.lastIndex;
  }

  if (lastIndex < source.length) {
    parts.push({ type: 'text', value: source.slice(lastIndex) });
  }

  if (!parts.length) {
    return <TextSegment text={source} />;
  }

  return (
    <div className="md-body">
      {parts.map((part, idx) =>
        part.type === 'code'
          ? <CodeBlock key={idx} language={part.language} code={part.value} />
          : <TextSegment key={idx} text={part.value} />
      )}
    </div>
  );
}

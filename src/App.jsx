import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  Minus,
  Send,
  MonitorUp,
  Mic,
  MicOff,
  MessageSquare,
  ShieldCheck,
  Zap,
  Paperclip,
  History,
  Plus,
  Trash2,
  Eye,
  EyeOff,
  FileText
} from 'lucide-react';
import MessageContent from './MessageContent.jsx';
import { ACCEPT_FILES, prepareAttachment } from './attachments.js';
import logoUrl from './assets/logo.png';

const CONFIGURED_API = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
const IS_ELECTRON = typeof window !== 'undefined' && Boolean(window.brahmastra?.bridgeReady);
const API = CONFIGURED_API || (IS_ELECTRON ? 'http://127.0.0.1:5000' : '');
const HISTORY_STORAGE_KEY = 'brahmastra.chatHistory.v1';
const DEFAULT_SCREEN_PROMPT =
  'Analyze what is visible on this screen. If there is a coding problem, question, or error shown, provide the Intermediate (Better) and Optimal approaches with Time/Space complexity and complete runnable code in fenced code blocks.';
const WELCOME_MESSAGE = {
  role: 'assistant',
  content: 'Hello! I am Brahmastra, your desktop AI copilot. Ask me anything or capture your screen to get started.'
};
const SHORTCUT_SUMMARY =
  'Alt+Space: Show/Hide · Alt+Q: Ask AI · Alt+S: Capture screen · Alt+A: Listening · Alt+M: Mic · Alt+N: New chat · Alt+H: History · Esc: Close';

function loadSavedSessions() {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function App() {
  const [messages, setMessages] = useState([WELCOME_MESSAGE]);
  const [historySessions, setHistorySessions] = useState(loadSavedSessions);
  const [activeSessionId, setActiveSessionId] = useState(() => `session-${Date.now()}`);
  const [showHistory, setShowHistory] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('Connecting…');
  const [healthState, setHealthState] = useState('warn');
  const [mode, setMode] = useState('chat');
  const [micEnabled, setMicEnabled] = useState(false);
  const [listening, setListening] = useState(false);
  const [captureExcluded, setCaptureExcluded] = useState(true);
  const [attachments, setAttachments] = useState([]);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [shortcutHint, setShortcutHint] = useState('Alt + Space · Esc');

  const inputRef = useRef(null);
  const fileInputRef = useRef(null);
  const messagesEndRef = useRef(null);
  const mediaStreamRef = useRef(null);
  const recognitionRef = useRef(null);
  const shortcutDispatcherRef = useRef(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, busy]);

  useEffect(() => {
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(historySessions.slice(0, 25)));
    } catch {
      // Ignore storage quota errors in restricted environments.
    }
  }, [historySessions]);

  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try { recognitionRef.current.stop(); } catch {}
      }
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function checkSystemHealth() {
      const desktopAPI = window.brahmastra;
      if (desktopAPI && typeof desktopAPI.ping === 'function') {
        try {
          const pingInfo = await desktopAPI.ping();
          if (!cancelled && typeof pingInfo?.captureExcluded === 'boolean') {
            setCaptureExcluded(pingInfo.captureExcluded);
          }
          if (!cancelled && Array.isArray(pingInfo?.shortcutConflicts) && pingInfo.shortcutConflicts.length > 0) {
            const conflictList = pingInfo.shortcutConflicts.map((c) => c.accelerator).join(', ');
            setShortcutHint(`Alt + Space · Esc (${conflictList} in use)`);
          }
        } catch {
          // Bridge errors are surfaced when capture is invoked.
        }
      }

      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (cancelled) return;
        try {
          const response = await fetch(`${API}/api/health`);
          if (response.ok) {
            const data = await response.json();
            if (cancelled) return;
            if (data.api_key_configured) {
              setStatus('Ready');
              setHealthState('ready');
            } else {
              setStatus('API key missing in backend/.env');
              setHealthState('warn');
            }
            return;
          }
        } catch {
          // Backend may still be booting during Electron startup.
        }
        await new Promise((resolve) => setTimeout(resolve, 600));
      }

      if (!cancelled) {
        setStatus('Backend offline');
        setHealthState('offline');
      }
    }

    checkSystemHealth();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const desktopAPI = window.brahmastra;
    if (!desktopAPI || typeof desktopAPI.onShortcutAction !== 'function') return undefined;
    return desktopAPI.onShortcutAction((payload) => {
      const action = typeof payload === 'string' ? payload : payload?.action;
      if (action) shortcutDispatcherRef.current?.(action);
    });
  }, []);

  useEffect(() => {
    function handleWindowKeyDown(event) {
      if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
        window.brahmastra?.hide?.();
      }
    }
    window.addEventListener('keydown', handleWindowKeyDown);
    return () => window.removeEventListener('keydown', handleWindowKeyDown);
  }, []);

  function archiveCurrentConversation(currentMessages = messages) {
    const hasConversation = currentMessages.some((m) => m.role === 'user');
    if (!hasConversation) return;
    const firstUser = currentMessages.find((m) => m.role === 'user');
    const title = (firstUser?.content || 'Conversation').slice(0, 48);
    // Strip binary dataUrl blobs before persisting to localStorage to stay under storage quota.
    const sanitizedMessages = currentMessages.map((msg) =>
      msg.attachments
        ? { ...msg, attachments: msg.attachments.map(({ name, kind }) => ({ name, kind })) }
        : msg
    );
    const snapshot = {
      id: activeSessionId,
      title,
      updatedAt: new Date().toISOString(),
      messages: sanitizedMessages
    };
    setHistorySessions((prev) => [snapshot, ...prev.filter((s) => s.id !== activeSessionId)].slice(0, 25));
  }

  function startNewConversation() {
    archiveCurrentConversation();
    setActiveSessionId(`session-${Date.now()}`);
    setMessages([WELCOME_MESSAGE]);
    setInput('');
    setAttachments([]);
    setShowHistory(false);
    setMode('chat');
    setStatus('New conversation');
    setTimeout(() => inputRef.current?.focus(), 20);
  }

  function openAskAI() {
    setShowHistory(false);
    setMode('chat');
    setTimeout(() => inputRef.current?.focus(), 20);
  }

  function toggleHistory() {
    archiveCurrentConversation();
    setShowHistory((prev) => !prev);
  }

  function loadHistorySession(session) {
    archiveCurrentConversation();
    setActiveSessionId(session.id);
    setMessages(session.messages?.length ? session.messages : [WELCOME_MESSAGE]);
    setShowHistory(false);
    setMode('chat');
    setStatus('Loaded history');
  }

  async function enableMicrophoneStream() {
    if (!navigator.mediaDevices?.getUserMedia) {
      return { ok: false, reason: 'Microphone API unavailable' };
    }
    try {
      if (!mediaStreamRef.current) {
        const mediaPromise = navigator.mediaDevices.getUserMedia({ audio: true });
        const timeoutPromise = new Promise((_, reject) => {
          setTimeout(() => reject(new Error('Microphone check timed out')), 1500);
        });
        mediaStreamRef.current = await Promise.race([mediaPromise, timeoutPromise]);
      }
      mediaStreamRef.current.getAudioTracks().forEach((track) => { track.enabled = true; });
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err?.message || 'Microphone access denied' };
    }
  }

  function stopMicrophoneStream() {
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
  }

  async function toggleMicrophone() {
    if (micEnabled) {
      if (listening) {
        stopListeningSession(false);
      }
      stopMicrophoneStream();
      setMicEnabled(false);
      setStatus('Microphone muted');
      return;
    }

    const res = await enableMicrophoneStream();
    setMicEnabled(true);
    setStatus(res.ok ? 'Microphone on' : `Mic ready (${res.reason})`);
  }

  function stopListeningSession(updateStatus = true) {
    if (recognitionRef.current) {
      try { recognitionRef.current.stop(); } catch {}
      recognitionRef.current = null;
    }
    setListening(false);
    if (updateStatus) {
      setStatus(micEnabled ? 'Microphone on' : 'Ready');
    }
  }

  async function toggleListening() {
    if (listening) {
      stopListeningSession(true);
      return;
    }

    setShowHistory(false);
    const micResult = await enableMicrophoneStream();
    if (micResult.ok) {
      setMicEnabled(true);
    }

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SpeechRecognition) {
      try {
        const recognition = new SpeechRecognition();
        recognition.continuous = false;
        recognition.interimResults = true;
        recognition.lang = 'en-US';
        recognition.onresult = (event) => {
          let transcript = '';
          for (let i = 0; i < event.results.length; i += 1) {
            transcript += event.results[i][0].transcript;
          }
          setInput(transcript.trim());
        };
        recognition.onerror = () => {
          setListening(false);
          recognitionRef.current = null;
        };
        recognition.onend = () => {
          setListening(false);
          recognitionRef.current = null;
        };
        recognitionRef.current = recognition;
        recognition.start();
      } catch {
        recognitionRef.current = null;
      }
    }

    setListening(true);
    setStatus(micResult.ok ? 'Listening…' : 'AI listening active');
  }

  async function handleFilesSelected(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const remaining = Math.max(0, 5 - attachments.length);
    if (!remaining) {
      setStatus('Max 5 attachments per message');
      return;
    }

    const prepared = [];
    for (const file of files.slice(0, remaining)) {
      try {
        prepared.push(await prepareAttachment(file));
      } catch (err) {
        setMessages((current) => [...current, { role: 'assistant', content: err.message }]);
        setStatus('Attachment error');
        setHealthState('warn');
      }
    }
    if (prepared.length) {
      setAttachments((prev) => [...prev, ...prepared].slice(0, 5));
      setShowHistory(false);
      setStatus(`${prepared.length} attachment(s) ready`);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }

  function handlePaste(event) {
    const items = Array.from(event.clipboardData?.items || []);
    const imageFiles = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (imageFiles.length) {
      event.preventDefault();
      handleFilesSelected(imageFiles);
    }
  }

  async function sendMessage(text = input) {
    const prompt = text.trim();
    const pendingAttachments = attachments;
    if ((!prompt && !pendingAttachments.length) || busy) return;

    const displayLabel = prompt || `Analyze ${pendingAttachments.map((a) => a.name).join(', ')}`;
    const userMsg = {
      role: 'user',
      content: displayLabel,
      ...(pendingAttachments.length ? { attachments: pendingAttachments } : {})
    };
    const next = [...messages, userMsg];
    setMessages(next);
    setInput('');
    setAttachments([]);
    setShowHistory(false);
    setBusy(true);
    setStatus(pendingAttachments.length ? 'Analyzing files…' : 'Thinking…');

    try {
      const historyPayload = messages.slice(-8).map(({ role, content }) => ({ role, content }));
      const response = pendingAttachments.length
        ? await fetch(`${API}/api/analyze`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt, attachments: pendingAttachments, history: historyPayload })
          })
        : await fetch(`${API}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: prompt, history: next.slice(-10).map(({ role, content }) => ({ role, content })) })
          });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'The AI service returned an error.');
      const replyText = pendingAttachments.length ? data.result : data.reply;
      const updated = [...next, { role: 'assistant', content: replyText }];
      setMessages(updated);
      archiveCurrentConversation(updated);
      setStatus('Ready');
      setHealthState('ready');
    } catch (error) {
      const isNetworkError = error instanceof TypeError;
      const content = isNetworkError
        ? `I couldn't connect to the backend. ${error.message}\n\nVerify your internet connection or local backend server.`
        : error.message;
      setMessages((current) => [...current, { role: 'assistant', content }]);
      setStatus(isNetworkError ? 'Offline' : 'API error');
      setHealthState(isNetworkError ? 'offline' : 'warn');
    } finally {
      setBusy(false);
    }
  }

  async function captureScreen() {
    if (busy) return;
    setShowHistory(false);
    const userPrompt = input.trim();
    const analysisPrompt = userPrompt || DEFAULT_SCREEN_PROMPT;
    if (userPrompt) {
      setMessages((current) => [...current, { role: 'user', content: `[Screen] ${userPrompt}` }]);
      setInput('');
    }
    setBusy(true);
    setStatus('Capturing screen…');
    try {
      // Give a clear diagnostic if Electron did not load its preload bridge.
      const desktopAPI = window.brahmastra;
      if (!desktopAPI || typeof desktopAPI.captureScreen !== 'function') {
        throw new Error(
          'The Electron preload bridge is unavailable. Open Brahmastra as the desktop app ' +
          '(not in a regular browser) and verify electron/preload.cjs and electron/main.cjs.'
        );
      }
      const dataUrl = await desktopAPI.captureScreen();
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
        throw new Error('Screen capture did not return a valid image.');
      }
      setStatus('Analyzing screen…');
      const response = await fetch(`${API}/api/screen/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl, prompt: analysisPrompt })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Screen analysis failed.');
      setMessages((current) => {
        const updated = [...current, { role: 'assistant', content: `Screen analysis\n\n${data.result}` }];
        archiveCurrentConversation(updated);
        return updated;
      });
      setStatus('Screen analyzed');
      setHealthState('ready');
    } catch (error) {
      setMessages((current) => [...current, { role: 'assistant', content: `Screen analysis unavailable: ${error.message}` }]);
      const isNetworkError = error instanceof TypeError;
      setStatus(isNetworkError ? 'Offline' : 'Capture error');
      setHealthState(isNetworkError ? 'offline' : 'warn');
    } finally {
      setBusy(false);
    }
  }

  shortcutDispatcherRef.current = (action) => {
    switch (action) {
      case 'open-ask-ai':
        openAskAI();
        break;
      case 'capture-screen':
        captureScreen();
        break;
      case 'toggle-listening':
        toggleListening();
        break;
      case 'toggle-microphone':
        toggleMicrophone();
        break;
      case 'new-conversation':
        startNewConversation();
        break;
      case 'open-history':
        toggleHistory();
        break;
      default:
        break;
    }
  };

  async function toggleCaptureExclusion() {
    const next = !captureExcluded;
    try {
      const res = await window.brahmastra?.setCaptureExclusion?.(next);
      const updated = typeof res?.captureExcluded === 'boolean' ? res.captureExcluded : next;
      setCaptureExcluded(updated);
      setStatus(updated ? 'Hidden from recordings' : 'Visible in recordings');
    } catch {
      setStatus('Recording privacy toggle unavailable');
    }
  }

  return (
    <main
      className={`shell ${draggingFiles ? 'dragging-files' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          setDraggingFiles(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDraggingFiles(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDraggingFiles(false);
        if (e.dataTransfer?.files?.length) handleFilesSelected(e.dataTransfer.files);
      }}
    >
      <header className="topbar">
        <div className="brand-mark"><img src={logoUrl} alt="Brahmastra AI" className="brand-logo" /></div>
        <div className="brand"><strong>BRAHMASTRA</strong><span>AI DESKTOP COPILOT</span></div>
        <div className="top-actions">
          <span className={`live-dot ${healthState}`} title={status}></span>
          <button
            aria-label="Toggle recording privacy"
            className={captureExcluded ? 'active-icon' : ''}
            title={captureExcluded ? 'Hidden during screen recording (click to show in recordings)' : 'Visible in screen recordings (click to hide)'}
            onClick={toggleCaptureExclusion}
          >
            {captureExcluded ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
          <button
            aria-label="New conversation"
            title="New conversation (Alt + N)"
            onClick={startNewConversation}
          >
            <Plus size={15} />
          </button>
          <button
            aria-label="Chat history"
            className={showHistory ? 'active-icon' : ''}
            title="Open chat history (Alt + H)"
            onClick={toggleHistory}
          >
            <History size={15} />
          </button>
          <button aria-label="Minimize" title="Minimize" onClick={() => window.brahmastra?.minimize?.()}><Minus size={16} /></button>
          <button aria-label="Hide" title="Close floating panel (Escape)" onClick={() => window.brahmastra?.hide?.()}><X size={16} /></button>
        </div>
      </header>
      <section className="hero">
        <div className="orb"><div className="orb-core"><img src={logoUrl} alt="Brahmastra AI" className="orb-logo" /></div></div>
        <div>
          <div className="eyebrow">YOUR INTELLIGENCE, AMPLIFIED</div>
          <h1>What can I help<br /><em>you with?</em></h1>
          <p>Ask a question, explore an idea, or understand what's on your screen.</p>
        </div>
      </section>
      <nav className="tabs">
        <button
          className={!showHistory && mode === 'chat' ? 'active' : ''}
          title="Open Ask AI (Alt + Q)"
          onClick={openAskAI}
        >
          <MessageSquare size={15} /> Assistant <kbd>Alt+Q</kbd>
        </button>
        <button
          className={!showHistory && mode === 'screen' ? 'active' : ''}
          title="Screen AI mode (Alt + S to capture)"
          onClick={() => { setShowHistory(false); setMode('screen'); }}
        >
          <MonitorUp size={15} /> Screen AI <kbd>Alt+S</kbd>
        </button>
        <button
          className={listening ? 'active' : ''}
          title="Start/Stop AI listening (Alt + A)"
          onClick={toggleListening}
        >
          <Mic size={15} /> {listening ? 'Listening…' : 'Live audio'} <kbd>Alt+A</kbd>
        </button>
      </nav>
      {mode === 'screen' && !showHistory && (
        <div className="screen-callout">
          <MonitorUp size={18} />
          <div>
            <b>Screen intelligence</b>
            <span>Capture your current display and ask Brahmastra to explain what it sees.</span>
          </div>
          <button onClick={captureScreen} disabled={busy} title="Capture screen (Alt + S)">Capture screen</button>
        </div>
      )}
      {showHistory ? (
        <section className="history-panel" aria-label="Chat history">
          <div className="history-head">
            <strong>Chat history</strong>
            <div className="history-head-actions">
              <button onClick={startNewConversation} title="New conversation (Alt + N)"><Plus size={12} /> New</button>
              {historySessions.length > 0 && (
                <button onClick={() => setHistorySessions([])} title="Clear saved history"><Trash2 size={12} /> Clear</button>
              )}
            </div>
          </div>
          {historySessions.length === 0 ? (
            <p className="history-empty">No saved conversations yet. Start chatting or press Alt + N to save a session.</p>
          ) : (
            <div className="history-list">
              {historySessions.map((session) => (
                <button
                  key={session.id}
                  className={`history-item ${session.id === activeSessionId ? 'current' : ''}`}
                  onClick={() => loadHistorySession(session)}
                >
                  <span className="history-title">{session.title}</span>
                  <span className="history-meta">{session.messages?.length || 0} messages</span>
                </button>
              ))}
            </div>
          )}
        </section>
      ) : (
        <section className="conversation">
          {messages.map((message, index) => (
            <article className={`message ${message.role}`} key={index}>
              <div className="avatar">{message.role === 'assistant' ? <img src={logoUrl} alt="Brahmastra" className="avatar-logo" /> : 'Y'}</div>
              <div className="bubble">
                {Array.isArray(message.attachments) && message.attachments.length > 0 && (
                  <div className="msg-attachments">
                    {message.attachments.map((att, aIdx) =>
                      att.kind === 'image' && att.dataUrl ? (
                        <img key={aIdx} src={att.dataUrl} alt={att.name} className="msg-attach-thumb" />
                      ) : (
                        <span key={aIdx} className="msg-attach-pill"><FileText size={11} /> {att.name}</span>
                      )
                    )}
                  </div>
                )}
                <MessageContent content={message.content} />
              </div>
            </article>
          ))}
          {busy && <div className="thinking"><span></span><span></span><span></span> Brahmastra is thinking</div>}
          <div ref={messagesEndRef} />
        </section>
      )}
      <div className="composer-wrap">
        <div className="quick-actions">
          <button onClick={captureScreen} disabled={busy} title="Capture screen (Alt + S)">
            <MonitorUp size={14} /> Analyze screen
          </button>
          <button
            className={micEnabled ? 'active-chip' : ''}
            onClick={toggleMicrophone}
            title="Toggle microphone (Alt + M)"
          >
            {micEnabled ? <Mic size={14} /> : <MicOff size={14} />}
            {micEnabled ? 'Mic on' : 'Mic off'} <kbd>Alt+M</kbd>
          </button>
          <button
            type="button"
            disabled={busy}
            title="Attach image, PDF, code, or text file (or paste/drop)"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={14} /> Attach
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ACCEPT_FILES}
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files?.length) handleFilesSelected(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
        {attachments.length > 0 && (
          <div className="attachment-bar">
            {attachments.map((att) => (
              <div className="attachment-chip" key={att.id}>
                {att.kind === 'image' && att.dataUrl
                  ? <img src={att.dataUrl} alt={att.name} />
                  : <FileText size={12} />}
                <span title={att.name}>{att.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${att.name}`}
                  onClick={() => setAttachments((prev) => prev.filter((item) => item.id !== att.id))}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
        <form className="composer" onSubmit={(e) => { e.preventDefault(); sendMessage(); }}>
          <input
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={handlePaste}
            placeholder={attachments.length ? 'Ask about attached file/image (or press Enter)…' : 'Message Brahmastra… (Alt + Q)'}
            disabled={busy}
          />
          <button type="submit" disabled={busy || (!input.trim() && !attachments.length)} aria-label="Send"><Send size={17} /></button>
        </form>
        <footer>
          <span><ShieldCheck size={12} /> Your API key stays on your computer</span>
          <span title={SHORTCUT_SUMMARY}><Zap size={12} /> {shortcutHint}</span>
        </footer>
      </div>
    </main>
  );
}

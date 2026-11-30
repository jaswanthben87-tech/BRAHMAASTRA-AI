const { app, BrowserWindow, globalShortcut, ipcMain, desktopCapturer, shell, session, clipboard, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const BACKEND_HOST = '127.0.0.1';
const BACKEND_PORT = 5000;
const BACKEND_HEALTH_URL = `http://${BACKEND_HOST}:${BACKEND_PORT}/api/health`;

let mainWindow;
let backendProcess = null;
let ownsBackendProcess = false;
let hideFromScreenRecording = true;
const registeredAccelerators = new Set();
const shortcutConflicts = [];

// ALT-only global shortcuts (no Ctrl or Shift modifiers).
const GLOBAL_SHORTCUTS = [
  { accelerator: 'Alt+Space', code: 'Space', label: 'Alt + Space', action: 'toggle-window', description: 'Show/Hide Brahmaastra' },
  { accelerator: 'Alt+Q', code: 'KeyQ', label: 'Alt + Q', action: 'open-ask-ai', description: 'Open Ask AI' },
  { accelerator: 'Alt+S', code: 'KeyS', label: 'Alt + S', action: 'capture-screen', description: 'Capture screen' },
  { accelerator: 'Alt+A', code: 'KeyA', label: 'Alt + A', action: 'toggle-listening', description: 'Start/Stop AI listening' },
  { accelerator: 'Alt+M', code: 'KeyM', label: 'Alt + M', action: 'toggle-microphone', description: 'Toggle microphone' },
  { accelerator: 'Alt+N', code: 'KeyN', label: 'Alt + N', action: 'new-conversation', description: 'New conversation' },
  { accelerator: 'Alt+H', code: 'KeyH', label: 'Alt + H', action: 'open-history', description: 'Open chat history' }
];

function applyCaptureExclusion() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // Windows only applies WDA_EXCLUDEFROMCAPTURE (0x11) reliably once the HWND has been shown.
  mainWindow.setContentProtection(hideFromScreenRecording);
}

function showAndFocusWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  applyCaptureExclusion();
  mainWindow.setAlwaysOnTop(true, 'floating');
  mainWindow.moveTop();
  mainWindow.focus();
}

function toggleWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized() || !mainWindow.isVisible()) {
    showAndFocusWindow();
  } else {
    mainWindow.hide();
  }
}

function sendShortcutAction(action) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const dispatch = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('shortcut:action', { action });
  };
  if (mainWindow.webContents.isLoading()) {
    mainWindow.webContents.once('did-finish-load', dispatch);
  } else {
    dispatch();
  }
}

function handleGlobalShortcutAction(action) {
  if (action === 'toggle-window') {
    toggleWindow();
    return;
  }
  if (action === 'capture-screen') {
    sendShortcutAction(action);
    return;
  }
  showAndFocusWindow();
  sendShortcutAction(action);
}

function unregisterGlobalShortcuts() {
  for (const accelerator of registeredAccelerators) {
    try {
      if (globalShortcut.isRegistered(accelerator)) {
        globalShortcut.unregister(accelerator);
      }
    } catch (err) {
      console.warn(`[Brahmastra] Failed to unregister shortcut ${accelerator}:`, err.message);
    }
  }
  registeredAccelerators.clear();
}

function registerGlobalShortcuts() {
  // Unregister prior bindings first to prevent duplicate registrations.
  unregisterGlobalShortcuts();
  shortcutConflicts.length = 0;

  for (const entry of GLOBAL_SHORTCUTS) {
    const { accelerator, action } = entry;
    if (registeredAccelerators.has(accelerator) || globalShortcut.isRegistered(accelerator)) {
      shortcutConflicts.push({ accelerator, reason: 'already_registered' });
      console.warn(`[Brahmastra] Global shortcut conflict (already registered): ${accelerator}`);
      continue;
    }

    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, () => handleGlobalShortcutAction(action));
    } catch (err) {
      shortcutConflicts.push({ accelerator, reason: err.message });
      console.warn(`[Brahmastra] Failed to register ${accelerator}:`, err.message);
      continue;
    }

    if (ok) {
      registeredAccelerators.add(accelerator);
    } else {
      shortcutConflicts.push({ accelerator, reason: 'unavailable_or_os_reserved' });
      console.warn(`[Brahmastra] Global shortcut conflict or OS-reserved: ${accelerator}`);
    }
  }

  console.log(
    '[Brahmastra] Registered global shortcuts:',
    Array.from(registeredAccelerators).join(', ') || 'none'
  );
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

function checkBackendHealth(timeoutMs = 1000) {
  return new Promise((resolve) => {
    const req = http.get(BACKEND_HEALTH_URL, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(false);
        try {
          const parsed = JSON.parse(body);
          resolve(parsed?.status === 'ok');
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function resolveBackendConfig() {
  const backendDir = app.isPackaged
    ? path.join(process.resourcesPath, 'backend')
    : path.resolve(__dirname, '../backend');
  const appScript = path.join(backendDir, 'app.py');

  const venvPython = path.join(backendDir, '.venv', 'Scripts', 'python.exe');
  const pythonCandidates = [];
  if (fs.existsSync(venvPython)) {
    pythonCandidates.push({ cmd: venvPython, prefixArgs: [] });
  }
  pythonCandidates.push(
    { cmd: 'python', prefixArgs: [] },
    { cmd: 'py', prefixArgs: ['-3'] }
  );

  const envCandidates = [
    path.join(app.getPath('userData'), '.env'),
    path.join(backendDir, '.env')
  ];
  const envFilePath = envCandidates.find((candidate) => fs.existsSync(candidate)) || '';

  return { backendDir, appScript, pythonCandidates, envFilePath };
}

function spawnPythonBackend(backendDir, appScript, pythonCandidates, envFilePath, index = 0) {
  return new Promise((resolve) => {
    if (index >= pythonCandidates.length) {
      resolve(null);
      return;
    }

    const { cmd, prefixArgs } = pythonCandidates[index];
    const childEnv = {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      BRAHMAASTRA_PORT: String(BACKEND_PORT)
    };
    if (envFilePath) {
      childEnv.BRAHMAASTRA_ENV_PATH = envFilePath;
    }

    const child = spawn(cmd, [...prefixArgs, appScript], {
      cwd: backendDir,
      env: childEnv,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let settled = false;
    child.stdout?.on('data', (data) => {
      process.stdout.write(`[Brahmastra Backend] ${data}`);
    });
    child.stderr?.on('data', (data) => {
      process.stderr.write(`[Brahmastra Backend] ${data}`);
    });
    child.once('error', (err) => {
      if (err.code === 'ENOENT' && !settled) {
        settled = true;
        resolve(spawnPythonBackend(backendDir, appScript, pythonCandidates, envFilePath, index + 1));
        return;
      }
      console.error('[Brahmastra] Failed to start Python backend:', err.message);
      if (!settled) {
        settled = true;
        resolve(null);
      }
    });
    child.once('spawn', () => {
      if (!settled) {
        settled = true;
        resolve(child);
      }
    });
  });
}

function readBundledApiUrl() {
  try {
    const cfgPath = path.resolve(__dirname, '../dist/api-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      return (parsed?.apiUrl || '').trim();
    }
  } catch {
    // Ignore missing or unreadable bundled config.
  }
  return '';
}

async function startBackend() {
  const remoteApiUrl = (
    process.env.VITE_API_URL ||
    process.env.BRAHMAASTRA_API_URL ||
    (app.isPackaged ? readBundledApiUrl() : '')
  ).trim();
  if (remoteApiUrl.startsWith('http://') || remoteApiUrl.startsWith('https://')) {
    ownsBackendProcess = false;
    return { ok: true, remote: true };
  }

  if (await checkBackendHealth(800)) {
    ownsBackendProcess = false;
    return { ok: true, external: true };
  }

  const { backendDir, appScript, pythonCandidates, envFilePath } = resolveBackendConfig();
  if (!fs.existsSync(appScript)) {
    console.error('[Brahmastra] Backend script not found at:', appScript);
    return { ok: false, error: `Backend script not found: ${appScript}` };
  }

  const child = await spawnPythonBackend(backendDir, appScript, pythonCandidates, envFilePath);
  if (!child) {
    return { ok: false, error: 'Python runtime not found.' };
  }

  backendProcess = child;
  ownsBackendProcess = true;
  let stoppingBackend = false;
  child._markStopping = () => { stoppingBackend = true; };
  child.once('exit', (code, signal) => {
    if (backendProcess === child) {
      backendProcess = null;
      ownsBackendProcess = false;
    }
    if (!stoppingBackend && code !== 0 && code !== null) {
      console.warn(`[Brahmastra] Backend exited unexpectedly (code=${code}, signal=${signal})`);
    }
  });

  // Poll briefly so the local API is ready by the time the renderer opens.
  for (let attempt = 0; attempt < 24; attempt += 1) {
    if (!backendProcess) break;
    if (await checkBackendHealth(400)) {
      return { ok: true, external: false };
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  return { ok: await checkBackendHealth(500), external: false };
}

function stopBackend() {
  if (!backendProcess || !ownsBackendProcess) return;
  const child = backendProcess;
  const pid = child.pid;
  child._markStopping?.();
  backendProcess = null;
  ownsBackendProcess = false;

  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try { child.kill(); } catch {}
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 460,
    height: 680,
    minWidth: 380,
    minHeight: 520,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    resizable: true,
    show: false,
    autoHideMenuBar: true,
    icon: path.resolve(__dirname, '../build/icon.png'),
    webPreferences: {
      preload: path.resolve(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.setAlwaysOnTop(true, 'floating');
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  mainWindow.on('show', applyCaptureExclusion);

  if (!app.isPackaged) {
    mainWindow.loadURL('http://127.0.0.1:5173');
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  // Keep navigation inside the app; open ordinary external links in the browser.
  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    console.error('[Brahmastra] Preload failed:', preloadPath, error);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = !app.isPackaged && (
      url.startsWith('http://127.0.0.1:5173') ||
      url.startsWith('http://localhost:5173')
    );
    if (!allowed && !url.startsWith('file://')) event.preventDefault();
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;

    // Close (hide) the floating panel when Escape is pressed while focused.
    if (input.key === 'Escape' && !input.control && !input.alt && !input.shift && !input.meta) {
      mainWindow.hide();
      event.preventDefault();
      return;
    }

    // Fallback when focused ONLY for any ALT shortcut that conflicted globally.
    if (input.alt && !input.control && !input.shift && !input.meta) {
      const matched = GLOBAL_SHORTCUTS.find((entry) => entry.code === input.code);
      if (matched && !registeredAccelerators.has(matched.accelerator)) {
        handleGlobalShortcutAction(matched.action);
        event.preventDefault();
      }
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    applyCaptureExclusion();
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.on('second-instance', () => {
  showAndFocusWindow();
});

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  app.setAppUserModelId('com.brahmaastra.desktop');

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const url = webContents.getURL();
    const isTrustedLocal = url.startsWith('http://127.0.0.1:5173') ||
      url.startsWith('http://localhost:5173') ||
      url.startsWith('file://');
    if ((permission === 'media' || permission === 'clipboard-sanitized-write') && isTrustedLocal) {
      callback(true);
      return;
    }
    callback(false);
  });

  await startBackend();
  createWindow();
  registerGlobalShortcuts();
});

ipcMain.handle('bridge:ping', () => ({
  ok: true,
  platform: process.platform,
  isPackaged: app.isPackaged,
  alwaysOnTop: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop()),
  visible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
  captureExcluded: hideFromScreenRecording,
  shortcutRegistered: registeredAccelerators.has('Alt+Space'),
  registeredShortcuts: Array.from(registeredAccelerators),
  shortcutConflicts: [...shortcutConflicts]
}));
ipcMain.handle('window:set-capture-exclusion', (_event, enabled) => {
  hideFromScreenRecording = Boolean(enabled);
  applyCaptureExclusion();
  return { captureExcluded: hideFromScreenRecording };
});
ipcMain.handle('clipboard:write', (_event, text) => {
  clipboard.writeText(String(text ?? ''));
  return true;
});
ipcMain.on('window:minimize', () => mainWindow?.minimize());
ipcMain.on('window:close', () => mainWindow?.hide());
ipcMain.handle('screen:capture', async () => {
  const wasVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  // When capture exclusion (WDA_EXCLUDEFROMCAPTURE) is active and the window is visible,
  // Windows already excludes it from desktopCapturer without hiding or blinking the UI.
  const shouldTemporarilyHide = wasVisible && !hideFromScreenRecording;
  if (wasVisible && hideFromScreenRecording) {
    applyCaptureExclusion();
  } else if (shouldTemporarilyHide) {
    mainWindow.setOpacity(0);
    mainWindow.hide();
    await new Promise((r) => setTimeout(r, 160));
  }
  try {
    const primary = screen.getPrimaryDisplay();
    const scale = primary?.scaleFactor || 1;
    const targetWidth = Math.min(2560, Math.max(1920, Math.round((primary?.size?.width || 1920) * scale)));
    const targetHeight = Math.min(1440, Math.max(1080, Math.round((primary?.size?.height || 1080) * scale)));
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: targetWidth, height: targetHeight },
      fetchWindowIcons: false
    });
    if (!sources.length) throw new Error('No screen source is available.');
    const thumbnail = sources[0].thumbnail;
    if (!thumbnail || thumbnail.isEmpty()) {
      throw new Error('Captured screen image was empty.');
    }
    // Encode as JPEG(90) for sharp text readability while staying well below Vercel's 4.5 MB limit.
    const jpegBuffer = thumbnail.toJPEG(90);
    return `data:image/jpeg;base64,${jpegBuffer.toString('base64')}`;
  } finally {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (shouldTemporarilyHide) {
        mainWindow.setOpacity(1);
        showAndFocusWindow();
      } else if (!wasVisible) {
        showAndFocusWindow();
      }
    }
  }
});

app.on('before-quit', stopBackend);
app.on('will-quit', () => {
  unregisterGlobalShortcuts();
  globalShortcut.unregisterAll();
  stopBackend();
});
app.on('window-all-closed', () => {
  stopBackend();
  if (process.platform !== 'darwin') app.quit();
});

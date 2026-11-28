# BRAHMASTRA AI — Windows Desktop Copilot

A Windows-first desktop AI copilot built with Electron, React, Vite, and a local Python Flask backend. This is an independent implementation inspired by the general floating-assistant workflow of Superlay; it does not copy Superlay's proprietary code or claim access to its internals.

## Current MVP features

- Frameless, transparent, always-on-top floating window.
- ALT-only keyboard shortcuts (all registered globally via `globalShortcut` except `Escape`, which closes the floating panel when focused):
  - `Alt + Space`: Show/Hide Brahmaastra
  - `Alt + Q`: Open Ask AI
  - `Alt + S`: Capture screen
  - `Alt + A`: Start/Stop AI listening
  - `Alt + M`: Toggle microphone
  - `Alt + N`: New conversation
  - `Alt + H`: Open chat history
  - `Escape`: Close floating panel
- React chat interface connected to a local Flask API with saved local chat history.
- Gemini text chat (requires your own API key).
- User-initiated screen capture and Gemini visual analysis.
- Optional local OCR with Tesseract + pytesseract.
- API key remains in the local backend `.env` file, not in renderer code.
- Windows NSIS installer configuration.

## Not implemented yet

Live microphone/system-audio capture, transcription, meeting summaries, persistent memory, custom personas, automatic backend packaging, code signing, and updater support are future phases. The Windows installer currently packages the Electron frontend; the Python backend and its dependencies must be installed separately.

## Requirements

- Windows 10/11 (64-bit)
- Node.js 20 or newer
- Python 3.10 or newer
- Gemini API key from Google AI Studio
- Optional: Tesseract OCR installed and available on PATH

## Setup

### 1. Install frontend dependencies

From the project root:

```bash
npm install
```

### 2. Configure the Python backend

```bash
cd backend
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
copy .env.example .env
```

Edit `backend/.env` and add your Gemini API key. Keep this file private.

### 3. Start the desktop app in development

From the project root (`brahmaastra-ai`):

```bash
npm run dev
```

Electron automatically starts the local Flask backend (`http://127.0.0.1:5000`) when launching and stops it on exit (or reuses an existing backend if you started `python app.py` manually). Press `Alt + Space` to hide or show the floating window, or `Escape` when focused to close the panel.

## Build a Windows installer

After testing the app in development:

```bash
npm run dist
```

The NSIS installer will be created in the `release` folder (`resources/backend` is bundled without `.env`). Install Python 3.10+ and the packages in `backend/requirements.txt`, and place your `.env` in `%APPDATA%\brahmaastra-ai\.env` (or `resources\backend\.env`).

## Deploy backend to Vercel (for standalone `.exe` without local Python)

1. Import this repository in **Vercel** (`Framework Preset: Vite`, `Build Command: npm run build`, `Output Directory: dist`).
2. Add Environment Variables in Vercel Project Settings:
   - `GEMINI_API_KEY`: your Gemini API key
   - `GEMINI_MODEL`: `gemini-3-flash-preview`
3. Deploy to get your Vercel URL (for example `https://brahmaastra-ai.vercel.app`).
4. Build the Windows installer pointing to that Vercel backend (so users can run the `.exe` without Python):
   ```powershell
   $env:VITE_API_URL="https://brahmaastra-ai.vercel.app"
   npm.cmd run dist
   ```

## Privacy and safety

- Screen capture is initiated only when the user clicks **Analyze screen** or **Capture screen**.
- This app is a visible, user-controlled overlay; it does not implement stealth or anti-detection behavior.
- Screen images are sent to the configured Gemini API for visual analysis. Avoid capturing passwords, private messages, financial records, or other sensitive information unless you intend to share it with that service.
- Keep `.env` private and never commit your API key to GitHub.
- The Flask service binds to `127.0.0.1`, not to the public network.

## Project structure

```text
brahmaastra-ai/
├── backend/          # Flask API and Gemini integration
├── electron/         # Desktop window, shortcut, screen capture
├── src/              # React interface
├── index.html
├── package.json
└── README.md
```


## Screen-capture bridge troubleshooting

The renderer calls `window.brahmastra.captureScreen()` through the isolated Electron preload bridge.
If the bridge is missing, fully quit all running Brahmastra processes and relaunch the app. The main
process logs preload failures to its terminal. In a packaged build, make sure `electron/preload.cjs`
is included in the application package (the current electron-builder `files` setting includes it).

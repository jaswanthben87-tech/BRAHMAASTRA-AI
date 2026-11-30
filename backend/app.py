import base64
import os
import re
from io import BytesIO
from pathlib import Path

import requests
from dotenv import load_dotenv
from flask import Flask, jsonify, request
from flask_cors import CORS

BASE_DIR = Path(__file__).resolve().parent
for env_candidate in (
    os.getenv("BRAHMAASTRA_ENV_PATH", "").strip(),
    str(BASE_DIR / ".env"),
):
    if env_candidate and Path(env_candidate).is_file():
        load_dotenv(dotenv_path=env_candidate, override=False)
        break

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 25 * 1024 * 1024

ALLOWED_ORIGINS = [
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "file://",
    "null",
]
for env_host in (
    os.getenv("VERCEL_URL", "").strip(),
    os.getenv("VERCEL_BRANCH_URL", "").strip(),
    os.getenv("VERCEL_PROJECT_PRODUCTION_URL", "").strip(),
):
    if env_host:
        origin = env_host if env_host.startswith(("http://", "https://")) else f"https://{env_host}"
        if origin not in ALLOWED_ORIGINS:
            ALLOWED_ORIGINS.append(origin)

for extra_origin in os.getenv("BRAHMAASTRA_ALLOWED_ORIGINS", "").split(","):
    cleaned = extra_origin.strip().rstrip("/")
    if cleaned and cleaned not in ALLOWED_ORIGINS:
        ALLOWED_ORIGINS.append(cleaned)

CORS(
    app,
    resources={
        r"/api/*": {
            "origins": ALLOWED_ORIGINS,
            "methods": ["GET", "POST", "OPTIONS"],
            "allow_headers": ["Content-Type"],
        }
    },
)

RAW_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
API_KEY = "" if RAW_API_KEY in ("", "your_gemini_api_key_here") else RAW_API_KEY
MODEL = os.getenv("GEMINI_MODEL", "gemini-3-flash-preview").strip() or "gemini-3-flash-preview"
DEFAULT_FALLBACK_MODELS = [
    "gemini-3-flash-preview",
    "gemini-3.1-flash-lite",
    "gemini-2.5-flash",
]


class GeminiAPIError(RuntimeError):
    def __init__(self, message, status_code=502):
        super().__init__(message)
        self.status_code = status_code


def build_model_chain():
    raw_extra = os.getenv("GEMINI_FALLBACK_MODELS", "")
    extra = [item.strip() for item in raw_extra.split(",") if item.strip()]
    ordered = []
    for candidate in [MODEL, *extra, *DEFAULT_FALLBACK_MODELS]:
        if candidate and candidate not in ordered:
            ordered.append(candidate)
    return ordered


def format_gemini_error(response):
    try:
        payload = response.json()
        err = payload.get("error") or {}
        message = (err.get("message") or "").strip()
        if message:
            first_line = message.splitlines()[0].strip()
            return f"Gemini API error ({response.status_code}): {first_line}"
    except Exception:
        pass
    return f"Gemini API error ({response.status_code}): {response.text[:300]}"


CHAT_SYSTEM_INSTRUCTION = (
    "You are Brahmastra, an expert AI coding and desktop copilot. "
    "Answer with the clarity, depth, and accuracy of ChatGPT and Gemini. "
    "For coding, DSA, algorithmic, or problem-solving questions: "
    "skip trivial/naive brute-force code unless explicitly asked, and instead present: "
    "1) **Intermediate (Better) Approach**: intuition, Time & Space complexity, and complete runnable code in a fenced Markdown code block (```language). "
    "2) **Optimal Approach**: best possible Time & Space complexity, edge-case handling, and clean production-ready runnable code in a fenced Markdown code block (```language). "
    "For debugging or general coding tasks, give the root cause and the cleanest optimal fix with complete runnable code (all imports, no placeholders). "
    "Never invent APIs or outputs; state any uncertainty clearly."
)

SCREEN_SYSTEM_INSTRUCTION = (
    "You are Brahmastra Screen AI, an expert visual and coding copilot. "
    "Describe only what is visible and clearly mark any unreadable text. "
    "If the screen shows a coding question, DSA/interview problem, IDE code, or error/stack trace: "
    "skip trivial basic brute-force code unless requested, and provide both the **Intermediate (Better) Approach** "
    "and the **Optimal Approach** (with Time & Space complexity, edge cases, and complete runnable code inside fenced Markdown code blocks ```language), "
    "matching ChatGPT and Gemini quality."
)


def ask_gemini(contents, system_instruction=None):
    if not API_KEY:
        raise GeminiAPIError("GEMINI_API_KEY is missing. Add it to backend/.env.", status_code=502)

    default_timeout = "28" if os.getenv("VERCEL") else "50"
    request_timeout = int(os.getenv("GEMINI_TIMEOUT_SECONDS", default_timeout))

    last_error = None
    for model_name in build_model_chain():
        generation_config = {"temperature": 0.25, "maxOutputTokens": 8192}
        if model_name.startswith("gemini-3-flash"):
            generation_config["thinkingConfig"] = {"thinkingLevel": "LOW"}

        payload = {
            "contents": contents,
            "generationConfig": generation_config,
        }
        if system_instruction:
            payload["systemInstruction"] = {"parts": [{"text": system_instruction}]}

        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent?key={API_KEY}"
        try:
            response = requests.post(url, json=payload, timeout=request_timeout)
        except requests.exceptions.Timeout:
            last_error = GeminiAPIError(
                f"Gemini request timed out after {request_timeout}s ({model_name}).",
                status_code=504,
            )
            continue
        except requests.exceptions.RequestException as exc:
            last_error = GeminiAPIError(f"Network error calling Gemini ({model_name}): {exc}", status_code=502)
            continue

        if response.ok:
            data = response.json()
            candidates = data.get("candidates") or []
            if not candidates:
                raise GeminiAPIError("Gemini returned no response candidates.", status_code=502)
            parts = candidates[0].get("content", {}).get("parts") or []
            text = "".join(part.get("text", "") for part in parts if isinstance(part, dict))
            if not text:
                raise GeminiAPIError("Gemini returned an empty response.", status_code=502)
            return text

        err_msg = format_gemini_error(response)
        last_error = GeminiAPIError(
            err_msg,
            status_code=429 if response.status_code == 429 else 502,
        )
        # Fall back on quota exhaustion (429), model deprecation (404), or transient overload (503).
        if response.status_code not in (429, 404, 503):
            raise last_error

    raise last_error or GeminiAPIError("No Gemini model succeeded.", status_code=502)


@app.get("/api/health")
def health():
    return jsonify({"status": "ok", "model": MODEL, "api_key_configured": bool(API_KEY)})


@app.post("/api/chat")
def chat():
    data = request.get_json(silent=True) or {}
    message = (data.get("message") or "").strip()
    if not message:
        return jsonify({"error": "Message cannot be empty."}), 400
    history = data.get("history") or []
    contents = []
    for item in history[-10:]:
        role = "model" if item.get("role") == "assistant" else "user"
        text = str(item.get("content", ""))[:6000]
        if text:
            contents.append({"role": role, "parts": [{"text": text}]})
    if not contents or contents[-1]["parts"][0]["text"] != message:
        contents.append({"role": "user", "parts": [{"text": message}]})
    try:
        reply = ask_gemini(contents, CHAT_SYSTEM_INSTRUCTION)
        return jsonify({"reply": reply})
    except GeminiAPIError as exc:
        return jsonify({"error": str(exc)}), exc.status_code
    except Exception as exc:
        return jsonify({"error": str(exc)}), 502


@app.post("/api/screen/analyze")
def analyze_screen():
    data = request.get_json(silent=True) or {}
    image_url = data.get("image", "")
    if not image_url.startswith("data:image/") or "," not in image_url:
        return jsonify({"error": "A valid screen image is required."}), 400
    try:
        header, encoded = image_url.split(",", 1)
        mime_match = re.match(r"data:(image/[a-zA-Z0-9.+-]+);base64", header)
        if not mime_match:
            return jsonify({"error": "Unsupported screen image format."}), 400
        mime = mime_match.group(1)
        image_bytes = base64.b64decode(encoded)
        # OCR is performed locally when Tesseract and pytesseract are installed.
        extracted_text = ""
        try:
            from PIL import Image
            import pytesseract
            extracted_text = pytesseract.image_to_string(Image.open(BytesIO(image_bytes))).strip()
        except Exception:
            extracted_text = "Local OCR is not installed; use the supplied screen image for visual analysis."
        prompt = (data.get("prompt") or "Explain the visible screen.") + "\n\nLocally extracted screen text:\n" + extracted_text[:12000]
        contents = [{"role": "user", "parts": [
            {"text": prompt},
            {"inline_data": {"mime_type": mime, "data": base64.b64encode(image_bytes).decode("ascii")}}
        ]}]
        result = ask_gemini(contents, SCREEN_SYSTEM_INSTRUCTION)
        return jsonify({"result": result, "ocr_text": extracted_text})
    except GeminiAPIError as exc:
        return jsonify({"error": str(exc)}), exc.status_code
    except Exception as exc:
        return jsonify({"error": str(exc)}), 502


if __name__ == "__main__":
    port = int(os.getenv("BRAHMAASTRA_PORT", "5000"))
    app.run(host="127.0.0.1", port=port, debug=False, use_reloader=False)

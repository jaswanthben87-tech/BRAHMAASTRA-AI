import base64
import importlib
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

FILE_IMAGE_SYSTEM_INSTRUCTION = (
    "You are Brahmastra File & Image Analyst, an expert multimodal AI copilot. "
    "Analyze the attached image(s), PDF(s), and code/text file(s) thoroughly and accurately. "
    "Cite only content actually present in the supplied files or images, and clearly mark anything unreadable or uncertain. "
    "If an attachment contains a coding question, problem statement, source code, or error/stack trace, "
    "skip trivial brute-force code unless asked and provide **Intermediate (Better)** and **Optimal** solutions or fixes "
    "with Time & Space complexity and complete runnable code inside fenced Markdown code blocks (```language)."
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


def build_history_contents(history, limit=10):
    contents = []
    for item in (history or [])[-limit:]:
        role = "model" if item.get("role") == "assistant" else "user"
        text = str(item.get("content", ""))[:6000]
        if text:
            contents.append({"role": role, "parts": [{"text": text}]})
    return contents


def decode_data_url(data_url, expected_prefix):
    if not isinstance(data_url, str) or "," not in data_url:
        raise ValueError("A valid base64 data URL is required.")
    header, encoded = data_url.split(",", 1)
    mime_match = re.match(r"data:([a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+);base64", header)
    if not mime_match:
        raise ValueError("Unsupported attachment encoding.")
    mime = mime_match.group(1).lower()
    if not mime.startswith(expected_prefix):
        raise ValueError(f"Unsupported MIME type: {mime}")
    raw_bytes = base64.b64decode(encoded)
    return mime, base64.b64encode(raw_bytes).decode("ascii"), raw_bytes


def extract_ocr_if_available(image_bytes):
    # OCR is performed locally when Tesseract and pytesseract are installed.
    try:
        pil_image = importlib.import_module("PIL.Image")
        pytesseract = importlib.import_module("pytesseract")
        return pytesseract.image_to_string(pil_image.open(BytesIO(image_bytes))).strip()
    except Exception:
        return ""


@app.post("/api/chat")
def chat():
    data = request.get_json(silent=True) or {}
    message = (data.get("message") or "").strip()
    if not message:
        return jsonify({"error": "Message cannot be empty."}), 400
    contents = build_history_contents(data.get("history"), limit=10)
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
    if not isinstance(image_url, str) or not image_url.startswith("data:image/"):
        return jsonify({"error": "A valid screen image is required."}), 400
    try:
        mime, encoded_b64, image_bytes = decode_data_url(image_url, "image/")
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    try:
        extracted_text = extract_ocr_if_available(image_bytes)
        ocr_note = extracted_text[:12000] if extracted_text else "Local OCR is not installed; use the supplied screen image for visual analysis."
        prompt = (data.get("prompt") or "Explain the visible screen.") + "\n\nLocally extracted screen text:\n" + ocr_note
        contents = build_history_contents(data.get("history"), limit=6)
        contents.append({
            "role": "user",
            "parts": [
                {"text": prompt},
                {"inline_data": {"mime_type": mime, "data": encoded_b64}},
            ],
        })
        result = ask_gemini(contents, SCREEN_SYSTEM_INSTRUCTION)
        return jsonify({"result": result, "ocr_text": ocr_note})
    except GeminiAPIError as exc:
        return jsonify({"error": str(exc)}), exc.status_code
    except Exception as exc:
        return jsonify({"error": str(exc)}), 502


@app.post("/api/analyze")
def analyze_files_and_images():
    data = request.get_json(silent=True) or {}
    attachments = data.get("attachments") or []
    prompt = (data.get("prompt") or "").strip()
    if not isinstance(attachments, list) or not attachments:
        return jsonify({"error": "At least one file or image attachment is required."}), 400
    if len(attachments) > 5:
        return jsonify({"error": "Please attach at most 5 files or images at once."}), 400

    parts = [{
        "text": prompt or "Analyze the attached file(s)/image(s) in detail. Summarize key insights, answer any visible questions, and fix or optimize any code."
    }]

    try:
        for item in attachments:
            if not isinstance(item, dict):
                return jsonify({"error": "Invalid attachment payload."}), 400
            name = str(item.get("name") or "attachment")[:160]
            kind = item.get("kind")

            if kind == "image":
                mime, encoded_b64, raw_bytes = decode_data_url(item.get("dataUrl", ""), "image/")
                ocr_text = extract_ocr_if_available(raw_bytes)
                if ocr_text:
                    parts.append({"text": f"[Image: {name} | OCR text]\n{ocr_text[:8000]}"})
                else:
                    parts.append({"text": f"[Image: {name}]"})
                parts.append({"inline_data": {"mime_type": mime, "data": encoded_b64}})
            elif kind == "pdf":
                mime, encoded_b64, _raw = decode_data_url(item.get("dataUrl", ""), "application/pdf")
                parts.append({"text": f"[PDF Document: {name}]"})
                parts.append({"inline_data": {"mime_type": mime, "data": encoded_b64}})
            elif kind == "text":
                text_body = str(item.get("text") or "")[:120000]
                if not text_body.strip():
                    parts.append({"text": f"[File: {name} is empty]"})
                else:
                    ext = name.rsplit(".", 1)[-1].lower() if "." in name else "text"
                    parts.append({"text": f"[File: {name}]\n```{ext}\n{text_body}\n```"})
            else:
                return jsonify({"error": f"Unsupported attachment kind: {kind}"}), 400
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    contents = build_history_contents(data.get("history"), limit=8)
    contents.append({"role": "user", "parts": parts})

    try:
        result = ask_gemini(contents, FILE_IMAGE_SYSTEM_INSTRUCTION)
        return jsonify({"result": result})
    except GeminiAPIError as exc:
        return jsonify({"error": str(exc)}), exc.status_code
    except Exception as exc:
        return jsonify({"error": str(exc)}), 502


if __name__ == "__main__":
    port = int(os.getenv("BRAHMAASTRA_PORT", "5000"))
    app.run(host="127.0.0.1", port=port, debug=False, use_reloader=False)

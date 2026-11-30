const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'yaml', 'yml',
  'py', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'java', 'c', 'cpp', 'cc', 'h',
  'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'kt', 'swift', 'html', 'htm', 'css',
  'scss', 'sql', 'sh', 'bash', 'ps1', 'bat', 'ini', 'cfg', 'toml', 'env', 'log'
]);

export const ACCEPT_FILES =
  'image/*,.pdf,.txt,.md,.csv,.json,.py,.js,.jsx,.ts,.tsx,.java,.cpp,.c,.h,.cs,.go,.rs,.rb,.php,.html,.css,.sql,.xml,.yaml,.yml,.log,.sh,.ps1';

const MAX_PDF_BYTES = 3 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 1024 * 1024;
const MAX_TEXT_CHARS = 120000;
const MAX_IMAGE_DIM = 2048;

function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

async function compressImageFile(file) {
  const rawDataUrl = await readAsDataURL(file);
  // Keep small PNG/JPEG/WebP files untouched when already compact.
  if (file.size <= 900 * 1024 && (file.type === 'image/jpeg' || file.type === 'image/png' || file.type === 'image/webp')) {
    return rawDataUrl;
  }

  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(`Invalid image file: ${file.name}`));
    el.src = rawDataUrl;
  });

  const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(img.width, img.height));
  const width = Math.max(1, Math.round(img.width * scale));
  const height = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, width, height);
  return canvas.toDataURL('image/jpeg', 0.88);
}

export async function prepareAttachment(file) {
  const name = file.name || 'attachment';
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  const mime = (file.type || '').toLowerCase();

  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext)) {
    const dataUrl = await compressImageFile(file);
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      kind: 'image',
      mimeType: dataUrl.startsWith('data:image/png') ? 'image/png' : 'image/jpeg',
      dataUrl
    };
  }

  if (mime === 'application/pdf' || ext === 'pdf') {
    if (file.size > MAX_PDF_BYTES) {
      throw new Error(`${name} is too large (${(file.size / (1024 * 1024)).toFixed(1)} MB). PDFs must be 3 MB or smaller.`);
    }
    const dataUrl = await readAsDataURL(file);
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      kind: 'pdf',
      mimeType: 'application/pdf',
      dataUrl
    };
  }

  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || TEXT_EXTENSIONS.has(ext)) {
    if (file.size > MAX_TEXT_FILE_BYTES) {
      throw new Error(`${name} is too large (${(file.size / (1024 * 1024)).toFixed(1)} MB). Text/code files must be 1 MB or smaller.`);
    }
    const rawText = await file.text();
    const truncated = rawText.length > MAX_TEXT_CHARS;
    const text = truncated ? `${rawText.slice(0, MAX_TEXT_CHARS)}\n\n[Truncated after 120,000 characters]` : rawText;
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      kind: 'text',
      mimeType: mime || 'text/plain',
      text
    };
  }

  throw new Error(`Unsupported file type for "${name}". Attach an image, PDF, or text/code file.`);
}

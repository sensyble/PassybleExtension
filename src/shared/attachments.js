// Downloading one attached file from the Passyble app: `attachments.read` chunks (base64url, no padding) are
// fetched one after another, decoded and joined. The caller owns the result; nothing is kept here.
import { b64urlDecode } from './b64url.js';

export const CHUNK = 524288;     // the app's largest chunk
export const MAX_FILE = 10 * 1024 * 1024; // files are limited to 10 MB; a bigger answer is refused

/** The app has not got the file's bytes yet (still syncing). Offers a Retry. */
export class AttachmentUnavailable extends Error {
  constructor(message = 'not available yet') {
    super(message);
    this.name = 'AttachmentUnavailable';
    this.notAvailable = true;
  }
}

/** The bytes do not match what the app described. */
export class AttachmentCorrupt extends Error {
  constructor(message = 'bad attachment data') {
    super(message);
    this.name = 'AttachmentCorrupt';
    this.corrupt = true;
  }
}

/** Human size: "12 B", "3.4 KB", "1.2 MB". */
export function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** A file name safe to hand to the browser: no path parts or control characters, never empty. */
export function safeFileName(name) {
  const clean = String(name ?? '').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 120);
  return clean || 'file';
}

/**
 * Reads the whole file. `read(offset, length)` returns the app's `attachments.read` answer. `onProgress(done, total)`
 * after each chunk. `isCancelled()` is checked before every request. Returns `{ parts, size }` (Uint8Array pieces).
 * Throws AttachmentUnavailable, AttachmentCorrupt or whatever `read` throws.
 */
export async function fetchAttachment({ read, size, onProgress = () => {}, isCancelled = () => false }) {
  const total = Number(size);
  if (!Number.isInteger(total) || total < 0 || total > MAX_FILE) throw new AttachmentCorrupt('bad size');
  const parts = [];
  let offset = 0;
  onProgress(0, total);
  for (;;) {
    if (isCancelled()) {
      const err = new Error('cancelled');
      err.code = 'cancelled';
      throw err;
    }
    const res = await read(offset, CHUNK);
    if (res?.not_available === true) throw new AttachmentUnavailable(res.message);
    if (!res || typeof res.data !== 'string') throw new AttachmentCorrupt('no data');
    if (res.offset !== undefined && Number(res.offset) !== offset) throw new AttachmentCorrupt('wrong offset');
    let bytes;
    try {
      bytes = b64urlDecode(res.data);
    } catch {
      throw new AttachmentCorrupt('bad encoding');
    }
    if (bytes.length > CHUNK || offset + bytes.length > total) throw new AttachmentCorrupt('too much data');
    if (bytes.length) parts.push(bytes);
    offset += bytes.length;
    onProgress(offset, total);
    if (res.eof === true) break;
    if (bytes.length === 0) throw new AttachmentCorrupt('stalled');
  }
  if (offset !== total) throw new AttachmentCorrupt('size mismatch');
  return { parts, size: offset };
}

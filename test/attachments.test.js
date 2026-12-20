// Downloading an attached file: base64url chunks, assembly, not_available, bad data, cancel. Demo bytes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { b64urlEncode } from '../src/shared/b64url.js';
import { AttachmentCorrupt, AttachmentUnavailable, CHUNK, MAX_FILE, fetchAttachment, formatSize, safeFileName } from '../src/shared/attachments.js';

/** A fake `attachments.read` over `bytes`, `chunk` bytes at a time (the app may answer with less than asked). */
function reader(bytes, { chunk = CHUNK, log = [] } = {}) {
  return async (offset, length) => {
    log.push([offset, length]);
    const end = Math.min(bytes.length, offset + Math.min(length, chunk));
    return { id: 'f1', name: 'a.bin', mime: 'application/octet-stream', size: bytes.length, offset, data: b64urlEncode(bytes.subarray(offset, end)), eof: end >= bytes.length };
  };
}
const join = (parts) => Buffer.concat(parts.map((p) => Buffer.from(p)));
const demo = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) % 256);

test('chunks are fetched in order and joined byte for byte', async () => {
  const bytes = demo(1300000);
  const log = [];
  const progress = [];
  const { parts, size } = await fetchAttachment({ read: reader(bytes, { log }), size: bytes.length, onProgress: (d, t) => progress.push([d, t]) });
  assert.equal(size, bytes.length);
  assert.ok(join(parts).equals(Buffer.from(bytes)));
  assert.deepEqual(log.map((l) => l[0]), [0, CHUNK, 2 * CHUNK], 'sequential offsets');
  assert.ok(log.every((l) => l[1] === CHUNK));
  assert.deepEqual(progress[0], [0, bytes.length]);
  assert.deepEqual(progress.at(-1), [bytes.length, bytes.length]);
});

test('an app that answers with smaller chunks is followed', async () => {
  const bytes = demo(1000);
  const { parts } = await fetchAttachment({ read: reader(bytes, { chunk: 333 }), size: 1000 });
  assert.equal(parts.length, 4);
  assert.ok(join(parts).equals(Buffer.from(bytes)));
});

test('an empty file is one eof answer', async () => {
  const { parts, size } = await fetchAttachment({ read: async () => ({ data: '', eof: true, offset: 0 }), size: 0 });
  assert.equal(size, 0);
  assert.deepEqual(parts, []);
});

test('base64url without padding and with - and _ decodes', async () => {
  const bytes = Uint8Array.from([0xfb, 0xff, 0xfe, 0x01]);
  const data = b64urlEncode(bytes);
  assert.match(data, /^[A-Za-z0-9_-]+$/);
  assert.ok(!data.includes('='));
  const { parts } = await fetchAttachment({ read: async () => ({ data, eof: true }), size: 4 });
  assert.deepEqual([...parts[0]], [...bytes]);
});

test('not_available is its own error, so the popup can offer Retry', async () => {
  await assert.rejects(fetchAttachment({ read: async () => ({ not_available: true, message: 'syncing' }), size: 10 }),
    (e) => e instanceof AttachmentUnavailable && e.notAvailable === true);
});

test('bad data is refused: encoding, offset, too much, stall, short and bad sizes', async () => {
  const run = (read, size = 4) => fetchAttachment({ read, size });
  await assert.rejects(run(async () => ({ data: 'a!b', eof: true })), AttachmentCorrupt);
  await assert.rejects(run(async () => ({ eof: true })), AttachmentCorrupt);
  await assert.rejects(run(async () => ({ data: b64urlEncode(demo(4)), offset: 99, eof: true })), AttachmentCorrupt);
  await assert.rejects(run(async () => ({ data: b64urlEncode(demo(9)), eof: true })), AttachmentCorrupt, 'more than the size');
  await assert.rejects(run(async () => ({ data: '', eof: false })), AttachmentCorrupt, 'a stalled app');
  await assert.rejects(run(async () => ({ data: b64urlEncode(demo(2)), eof: true })), AttachmentCorrupt, 'short');
  await assert.rejects(run(async () => ({ data: '', eof: true }), -1), AttachmentCorrupt);
  await assert.rejects(run(async () => ({ data: '', eof: true }), MAX_FILE + 1), AttachmentCorrupt);
});

test('errors from the app pass through unchanged', async () => {
  const boom = Object.assign(new Error('fill only'), { code: 'fill_only' });
  await assert.rejects(fetchAttachment({ read: async () => { throw boom; }, size: 1 }), (e) => e === boom);
});

test('a cancelled download stops before the next request', async () => {
  let calls = 0;
  let cancelled = false;
  const bytes = demo(CHUNK * 2);
  const read = async (o, l) => { calls++; cancelled = true; return reader(bytes)(o, l); };
  await assert.rejects(fetchAttachment({ read, size: bytes.length, isCancelled: () => cancelled }), (e) => e.code === 'cancelled');
  assert.equal(calls, 1);
});

test('sizes and file names', () => {
  assert.equal(formatSize(12), '12 B');
  assert.equal(formatSize(3500), '3.4 KB');
  assert.equal(formatSize(2 * 1024 * 1024), '2.0 MB');
  assert.equal(formatSize('x'), '');
  assert.ok(!/[\/?]/.test(safeFileName('../..\evil/name?.pdf')), 'no path parts');
  assert.equal(safeFileName(''), 'file');
  assert.equal(safeFileName('..'), 'file');
  assert.equal(safeFileName('passport.pdf'), 'passport.pdf');
});

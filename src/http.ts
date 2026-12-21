export interface HttpResponseLike {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: Omit<RequestInit, 'dispatcher'> & { dispatcher?: unknown },
) => Promise<HttpResponseLike>;

function byteLimitError(limit: number): Error {
  return new Error(`Response exceeds the ${limit} byte limit.`);
}

export function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** Reads the body as raw bytes, enforcing the byte cap while streaming. */
export async function readCappedBytes(
  response: HttpResponseLike,
  limit: number,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Response has no readable body stream.');
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw byteLimitError(limit);
      }
      chunks.push(value);
    }
  }
  // A fresh, unpooled Uint8Array: pdf.js may take ownership of its backing buffer.
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readCapped(response: HttpResponseLike, limit: number): Promise<string> {
  if (!response.body) {
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > limit) throw byteLimitError(limit);
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > limit) throw byteLimitError(limit);
    return text;
  }
  return decoderFor(response).decode(await readCappedBytes(response, limit));
}

const CHARSET = /;\s*charset\s*=\s*"?([\w.:-]+)/i;

/** Honors the Content-Type charset (windows-1251, Shift_JIS, …); unknown → UTF-8. */
function decoderFor(response: HttpResponseLike): TextDecoder {
  const label = CHARSET.exec(response.headers.get('content-type') ?? '')?.[1];
  try {
    return new TextDecoder(label ?? 'utf-8');
  } catch {
    return new TextDecoder('utf-8');
  }
}

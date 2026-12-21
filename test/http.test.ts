import { describe, expect, it } from 'vitest';
import { readCapped, type HttpResponseLike } from '../src/http.js';

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function bodyless(text: string): HttpResponseLike {
  return {
    status: 200,
    ok: true,
    headers: { get: () => null },
    body: null,
    text: async () => text,
  };
}

describe('readCapped', () => {
  it('reads a streaming body under the limit', async () => {
    const response: HttpResponseLike = {
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: streamOf([new TextEncoder().encode('ab'), new TextEncoder().encode('cd')]),
      text: async () => '',
    };
    await expect(readCapped(response, 100)).resolves.toBe('abcd');
  });

  it('allows a body exactly at the limit and rejects one byte over', async () => {
    const atLimit: HttpResponseLike = {
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: streamOf([new TextEncoder().encode('abc')]),
      text: async () => '',
    };
    await expect(readCapped(atLimit, 3)).resolves.toBe('abc');
    const overLimit: HttpResponseLike = {
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: streamOf([new TextEncoder().encode('abcd')]),
      text: async () => '',
    };
    await expect(readCapped(overLimit, 3)).rejects.toThrow(/byte limit/i);
  });

  it('falls back to text() for a body-less response', async () => {
    await expect(readCapped(bodyless('small'), 100)).resolves.toBe('small');
    await expect(readCapped(bodyless('x'.repeat(10)), 5)).rejects.toThrow(/byte limit/i);
  });

  it('caps the headerless fallback path via content-length', async () => {
    const response = {
      status: 200,
      ok: true,
      headers: { get: (name: string) => (name === 'content-length' ? '999999999' : null) },
      body: null,
      text: async () => 'x',
    };
    await expect(readCapped(response, 10)).rejects.toThrow(/byte limit/i);
  });

  it('decodes split multibyte sequences leniently', async () => {
    const encoded = new TextEncoder().encode('héllo');
    const response: HttpResponseLike = {
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: streamOf([encoded.slice(0, 2), encoded.slice(2)]),
      text: async () => '',
    };
    await expect(readCapped(response, 100)).resolves.toBe('héllo');
  });

  it('rejects when the reader errors mid-stream', async () => {
    const response: HttpResponseLike = {
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('ab'));
          controller.error(new Error('socket reset mid-stream'));
        },
      }),
      text: async () => '',
    };
    await expect(readCapped(response, 100)).rejects.toThrow(/socket reset mid-stream/);
  });

  it('decodes invalid UTF-8 bytes to U+FFFD instead of throwing', async () => {
    const response: HttpResponseLike = {
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: streamOf([new Uint8Array([0x61, 0xff, 0xfe, 0x62])]),
      text: async () => '',
    };
    const text = await readCapped(response, 100);
    expect(text.startsWith('a')).toBe(true);
    expect(text.endsWith('b')).toBe(true);
    expect(text).toContain('\uFFFD');
  });

  it('decodes with the Content-Type charset, falling back to UTF-8 on unknown labels', async () => {
    const withType = (contentType: string, bytes: number[]): HttpResponseLike => ({
      status: 200,
      ok: true,
      headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
      body: streamOf([new Uint8Array(bytes)]),
      text: async () => '',
    });
    // "Привет" in windows-1251.
    const cp1251 = [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2];
    await expect(
      readCapped(withType('text/html; charset=windows-1251', cp1251), 100),
    ).resolves.toBe('Привет');
    await expect(readCapped(withType('text/html; charset="bogus-x"', [0x61]), 100)).resolves.toBe(
      'a',
    );
  });
});

// Same undici copy as the guarded dispatcher in ssrf.ts — a different copy's
// fetch would ignore the guarded `lookup` when opening the socket.
import { fetch as undiciFetch } from 'undici';
import type { Config } from './config.js';
import { extractArticle, stripToText, tidyText } from './extract.js';
import { isRedirect, readCapped, readCappedBytes, type FetchLike } from './http.js';
import { toMarkdown, truncateWithMarker } from './markdown.js';
import { extractPdfContent, type PdfExtraction } from './pdf.js';
import { traceHeaders } from './otel.js';
import type { FetchResult } from './schemas/fetch.js';
import { assertUrlAllowed, createGuardedDispatcher, type LookupAll } from './ssrf.js';
import type { PageStore } from './crawl.js';
import type { Agent } from 'undici';

export interface FetchOptions {
  maxChars?: number | undefined;
  offset?: number | undefined;
  outline?: boolean | undefined;
  section?: string | undefined;
  timeoutMs?: number | undefined;
  fetchImpl?: FetchLike | undefined;
  lookup?: LookupAll | undefined;
  /** Crawled-page store: a hit serves the content without network (Stage 3). */
  store?: PageStore | undefined;
  /** Shared guarded session (see withGuardedSession), owned and closed by the caller;
   * its guard settings replace `lookup` and config.allowPrivateHosts for this call. */
  session?: GuardedSession | undefined;
  /** Caller cancellation (client disconnect, tasks/cancel); joins the timeout. */
  signal?: AbortSignal | undefined;
}

export const MAX_REDIRECTS = 5;

/** One SSRF-guarded connection pool bound to the guard settings it was built
 * with: pre-validation and connect-time lookup can never disagree (anti-rebind). */
export interface GuardedSession {
  readonly dispatcher: Agent;
  readonly guard: { allowPrivateHosts: boolean; lookup?: LookupAll };
}

function openGuardedSession(
  config: Pick<Config, 'allowPrivateHosts'>,
  lookup: LookupAll | undefined,
): GuardedSession {
  const guard = { allowPrivateHosts: config.allowPrivateHosts, ...(lookup ? { lookup } : {}) };
  return { dispatcher: createGuardedDispatcher(guard), guard };
}

/** Runs `run` with one guarded session so a crawl / deep_search run / batch
 * fetch reuses keep-alive connections, then closes it. */
export async function withGuardedSession<T>(
  config: Pick<Config, 'allowPrivateHosts'>,
  lookup: LookupAll | undefined,
  run: (session: GuardedSession) => Promise<T>,
): Promise<T> {
  const session = openGuardedSession(config, lookup);
  try {
    return await run(session);
  } finally {
    await session.dispatcher.close().catch(() => undefined);
  }
}

export interface HeadingRef {
  text: string;
  offset: number;
  level: number;
}

const MD_HEADING = /^#{1,6}\s+(?=\S)/;
const FENCE_LINE = /^\s*(```|~~~)/;
const PDF_PAGE_MARKER = /^\[Page \d+\]\r?$/;

/** Outline scan (D14): ATX #-lines on the HTML branch, [Page N] markers as
 * level-1 sections on the PDF branch. Offsets are exact line-start positions. */
export function scanHeadings(content: string, branch: 'markdown' | 'pdf'): HeadingRef[] {
  const headings: HeadingRef[] = [];
  let position = 0;
  let inFence = false;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (branch === 'markdown') {
      // Same fence heuristic as tightenListMarkers: headings inside code fences are text.
      if (FENCE_LINE.test(line)) inFence = !inFence;
      else if (!inFence) {
        const match = MD_HEADING.exec(line);
        if (match) {
          headings.push({
            text: line.slice(match[0].length).trim(),
            offset: position,
            level: match[0].trimEnd().length,
          });
        }
      }
    } else if (PDF_PAGE_MARKER.test(line)) {
      headings.push({ text: line, offset: position, level: 1 });
    }
    position += rawLine.length + 1;
  }
  return headings;
}

/** Case-insensitive exact heading match → slice through the next
 * same-or-higher-level heading (or the end). Undefined when nothing matches. */
export function sliceSection(
  headings: HeadingRef[],
  content: string,
  requested: string,
): string | undefined {
  const wanted = requested.trim().toLowerCase();
  const start = headings.find((heading) => heading.text.toLowerCase() === wanted);
  if (start === undefined) return undefined;
  const next = headings.find(
    (heading) => heading.offset > start.offset && heading.level <= start.level,
  );
  const end = next === undefined ? content.length : next.offset;
  return content.slice(start.offset, end).trimEnd();
}

const MAX_CONTENT_TYPE_CHARS = 100;
// Exact tokens with a parameter boundary: prefix siblings like xml-dtd or
// jsonp are NOT textual; any application/*+xml (rss, atom, xhtml, svg…) is.
// application/pdf passes the gate but takes the PDF branch instead of Readability (D4).
const ALLOWED_CONTENT_TYPE = /^(text\/[\w.+-]*|application\/(json|xml|pdf|[\w.+-]+\+xml))\s*(;|$)/i;
const PDF_CONTENT_TYPE = /^application\/pdf\s*(;|$)/i;
// D17: only real HTML bodies go through Readability. Other allowed textual
// types (plain text, markdown, JSON, feeds) pass through verbatim, while a
// missing Content-Type keeps the legacy Readability path.
const HTML_CONTENT_TYPE = /^(text\/html|application\/xhtml\+xml)\s*(;|$)/i;

export class FetchError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'FetchError';
  }
}

/** Metadata attached to a windowed result (shared by the network and store paths). */
export interface WindowMeta {
  url: string;
  finalUrl: string;
  title?: string | undefined;
  byline?: string | undefined;
  pages?: number | undefined;
}

export interface WindowOptions {
  maxChars: number;
  offset?: number | undefined;
  outline?: boolean | undefined;
  section?: string | undefined;
}

/** Reading controls (D14) + continuation window (D5), applied to extracted
 * content regardless of where it came from (live fetch or crawled store). */
export function windowExtracted(
  extracted: string,
  branch: 'markdown' | 'pdf',
  meta: WindowMeta,
  opts: WindowOptions,
): FetchResult {
  let effective = extracted;
  if (opts.section !== undefined) {
    const slice = sliceSection(scanHeadings(extracted, branch), extracted, opts.section);
    if (slice === undefined) {
      // Deliberately lists nothing from the document (D14).
      throw new FetchError(
        `No heading matches section ${JSON.stringify(opts.section)}; call outline=true first to list headings.`,
      );
    }
    effective = slice;
  }

  // Continuation window (D5): slice at the offset first, then the existing cap.
  const start = Math.max(0, Math.floor(opts.offset ?? 0));
  const limit = Math.max(0, Math.floor(opts.maxChars));
  const { content, truncated } = truncateWithMarker(effective.slice(start), limit);
  const result: FetchResult = { url: meta.url, finalUrl: meta.finalUrl, content, truncated };
  if (start + limit < effective.length) result.nextOffset = start + limit;
  if (opts.outline === true) result.headings = scanHeadings(effective, branch);
  if (meta.title !== undefined) result.title = meta.title;
  if (meta.byline !== undefined) result.byline = meta.byline;
  if (meta.pages !== undefined) result.pages = meta.pages;
  return result;
}

export async function fetchContent(
  config: Config,
  rawUrl: string,
  opts: FetchOptions = {},
): Promise<FetchResult> {
  // Crawled pages serve from the store: no network hop, same reading controls.
  const stored = opts.store?.get(rawUrl);
  if (stored !== undefined) {
    return windowExtracted(
      stored.content,
      stored.branch,
      { url: stored.requestedUrl, finalUrl: stored.finalUrl, title: stored.title },
      {
        maxChars: opts.maxChars ?? config.maxChars,
        offset: opts.offset,
        outline: opts.outline,
        section: opts.section,
      },
    );
  }
  // Cast bridges @types/node's vendored RequestInit and undici's own types
  // (two structural copies of the same dispatcher interface).
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const fetchImpl: FetchLike = opts.fetchImpl ?? (undiciFetch as FetchLike);
  const maxChars = opts.maxChars ?? config.maxChars;
  const timeoutMs = opts.timeoutMs ?? config.fetchTimeoutMs;
  const session = opts.session ?? openGuardedSession(config, opts.lookup);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = opts.signal
    ? AbortSignal.any([controller.signal, opts.signal])
    : controller.signal;
  try {
    let initialScheme: string | undefined;
    let current = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const url = await assertUrlAllowed(current, session.guard);
      if (initialScheme === undefined) initialScheme = url.protocol;
      if (initialScheme === 'https:' && url.protocol === 'http:') {
        throw new FetchError(
          `Refusing to downgrade ${initialScheme.replace(':', '')} to http on redirect.`,
        );
      }
      const response = await fetchImpl(url.toString(), {
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent': config.userAgent,
          Accept: 'text/html,application/xhtml+xml,application/pdf',
          ...traceHeaders(),
        },
        dispatcher: session.dispatcher,
      });

      if (isRedirect(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!location)
          throw new FetchError(`Redirect without a Location header from ${url.toString()}.`);
        current = new URL(location, url).toString();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new FetchError(`Failed to fetch ${url.toString()}: HTTP ${response.status}.`);
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (contentType !== '' && !ALLOWED_CONTENT_TYPE.test(contentType)) {
        await response.body?.cancel().catch(() => undefined);
        throw new FetchError(
          `Refusing to fetch ${url.toString()}: unsupported Content-Type "${contentType.slice(0, MAX_CONTENT_TYPE_CHARS)}".`,
        );
      }

      let extracted: string;
      let pages: number | undefined;
      let title: string | undefined;
      let byline: string | undefined;
      const isPdf = PDF_CONTENT_TYPE.test(contentType);
      if (isPdf) {
        const data = await readCappedBytes(response, config.maxResponseBytes);
        let extraction: PdfExtraction;
        try {
          extraction = await extractPdfContent(data, {
            // Outline/section scan the whole document; a plain read needs only the window.
            stopAfterChars:
              opts.outline === true || opts.section !== undefined
                ? undefined
                : Math.max(0, Math.floor(opts.offset ?? 0)) + Math.max(0, Math.floor(maxChars)),
            signal,
          });
        } catch (error) {
          // unpdf/pdf.js failures carry internals; surface a sanitized FetchError.
          throw new FetchError(`Failed to parse PDF from ${url.toString()}.`, { cause: error });
        }
        extracted = extraction.content;
        pages = extraction.pages;
        title = extraction.title;
      } else {
        const body = await readCapped(response, config.maxResponseBytes);
        const isHtml = contentType === '' || HTML_CONTENT_TYPE.test(contentType);
        if (isHtml) {
          const article = extractArticle(body, url.toString());
          extracted = article.contentHtml
            ? toMarkdown(article.contentHtml)
            : article.textContent === undefined
              ? stripToText(body)
              : tidyText(article.textContent);
          title = article.title;
          byline = article.byline;
        } else {
          extracted = body;
        }
      }

      // Reading controls (D14) + continuation window (D5), shared with the
      // store path: section defines the effective document, outline offsets
      // index it, the window slices it.
      return windowExtracted(
        extracted,
        isPdf ? 'pdf' : 'markdown',
        { url: rawUrl, finalUrl: url.toString(), title, byline, pages },
        {
          maxChars,
          offset: opts.offset,
          outline: opts.outline,
          section: opts.section,
        },
      );
    }
    throw new FetchError(`Too many redirects (max ${MAX_REDIRECTS}).`);
  } catch (error) {
    if (opts.signal?.aborted)
      throw new FetchError(`Cancelled while fetching ${rawUrl}.`, { cause: error });
    if (controller.signal.aborted) {
      throw new FetchError(`Timed out after ${timeoutMs} ms while fetching ${rawUrl}.`, {
        cause: error,
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (opts.session === undefined) await session.dispatcher.close().catch(() => undefined);
  }
}

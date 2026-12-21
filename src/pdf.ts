// PDF branch of fetch_content (D4): unpdf's serverless pdf.js build — no native
// deps, no worker config. Callers read the body with readCappedBytes().
import { extractText, getDocumentProxy, getMeta } from 'unpdf';

export interface PdfExtraction {
  content: string;
  pages: number;
  title?: string;
}

type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>;

// Metadata is best-effort (D4): a broken Info dictionary never fails the tool.
async function pdfTitle(pdf: PdfDocument): Promise<string | undefined> {
  try {
    const { info } = await getMeta(pdf);
    const title = info['Title'];
    if (typeof title !== 'string') return undefined;
    const trimmed = title.trim();
    return trimmed === '' ? undefined : trimmed;
  } catch {
    return undefined;
  }
}

export interface PdfExtractOptions {
  /** Stop once the extracted content exceeds this many chars (pages are read
   * one at a time); omitted → every page (outline/section need the whole document). */
  stopAfterChars?: number | undefined;
  /** Checked between pages; an abort rejects. */
  signal?: AbortSignal | undefined;
}

export async function extractPdfContent(
  data: Uint8Array,
  opts: PdfExtractOptions = {},
): Promise<PdfExtraction> {
  opts.signal?.throwIfAborted();
  // pdf.js takes ownership of `data` (unpdf docs): callers pass freshly read bytes.
  const pdf = await getDocumentProxy(data);
  try {
    const sections: string[] = [];
    let length = 0;
    for (let page = 1; page <= pdf.numPages; page += 1) {
      opts.signal?.throwIfAborted();
      const { text } = await extractText(pdf, { pages: [page], mergePages: false });
      // mergePages: false documents a per-page array; tolerate a merged string.
      const section = `[Page ${page}]\n${(typeof text === 'string' ? text : text.join('\n')).trim()}`;
      sections.push(section);
      length += section.length + (sections.length > 1 ? 2 : 0);
      if (opts.stopAfterChars !== undefined && length > opts.stopAfterChars) break;
    }
    const result: PdfExtraction = { content: sections.join('\n\n'), pages: pdf.numPages };
    const title = await pdfTitle(pdf);
    if (title) result.title = title;
    return result;
  } finally {
    // getDocumentProxy proxies are caller-owned (unpdf docs): release the parse.
    try {
      await pdf.loadingTask.destroy();
    } catch {
      // destroy is best-effort cleanup.
    }
  }
}

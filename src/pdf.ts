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

export async function extractPdfContent(data: Uint8Array): Promise<PdfExtraction> {
  // pdf.js takes ownership of `data` (unpdf docs): callers pass freshly read bytes.
  const pdf = await getDocumentProxy(data);
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    // mergePages: false documents a per-page array; tolerate a merged string.
    const pages = typeof text === 'string' ? [text] : text;
    const sections = pages.map((page, index) => `[Page ${index + 1}]\n${page.trim()}`);
    const result: PdfExtraction = { content: sections.join('\n\n'), pages: totalPages };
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

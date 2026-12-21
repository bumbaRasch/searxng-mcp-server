import * as z from 'zod/v4';

const urlArg = z.string().min(1).max(2048);

export const fetchInput = z
  .object({
    url: urlArg
      .optional()
      .describe(
        'The absolute http/https URL to fetch, or ref:N to fetch the source registered as ref N on a previous search result (session-scoped; see the ref field on search results). Required unless "urls" is given.',
      ),
    urls: z
      .array(urlArg)
      .min(2)
      .max(5)
      .optional()
      .describe(
        'Fetch 2-5 URLs or ref:N citations concurrently; returns pages[] in input order, a failed page becomes an error entry. Not combinable with url, offset, outline or section.',
      ),
    max_chars: z
      .number()
      .int()
      .min(1000)
      .max(200_000)
      .optional()
      .describe(
        'Maximum characters to return per page (overrides MAX_CHARS); with urls each page gets its own cap, so a batch returns up to 5 × max_chars.',
      ),
    timeout_ms: z
      .number()
      .int()
      .min(1)
      .max(120_000)
      .optional()
      .describe('Request timeout in milliseconds (at most 120000).'),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Character offset into the extracted content, to continue reading via nextOffset.'),
    outline: z
      .boolean()
      .optional()
      .describe(
        'Also return headings ([{text, offset, level}]: markdown #-lines; [Page N] markers for PDFs) with offsets into the scanned content.',
      ),
    section: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Return only one heading region: case-insensitive exact heading match, through the next same-or-higher-level heading.',
      ),
    archive: z
      .boolean()
      .optional()
      .describe(
        'Fall back to the closest Internet Archive snapshot when the page is dead (404/410/5xx, unreachable or timed out). Overrides SEARXNG_ARCHIVE_FALLBACK.',
      ),
  })
  .superRefine((input, ctx) => {
    if ((input.url === undefined) === (input.urls === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'Provide exactly one of url or urls.',
      });
    }
    if (
      input.urls !== undefined &&
      (input.offset !== undefined || input.outline !== undefined || input.section !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['urls'],
        message: 'urls cannot be combined with offset, outline or section.',
      });
    }
  });
export type FetchInput = z.infer<typeof fetchInput>;

export const fetchOutput = z.object({
  url: z.string(),
  finalUrl: z.string(),
  title: z.string().optional(),
  byline: z.string().optional(),
  content: z.string(),
  truncated: z.boolean(),
  // Present only when the fetched resource was a PDF (D4).
  pages: z.number().int().positive().optional(),
  // Present only when content remains beyond the returned window (D5).
  nextOffset: z.number().int().nonnegative().optional(),
  // Present only when outline was requested (D14); offsets index the scanned
  // content — the full document, or the section when section is given.
  headings: z
    .array(
      z.object({
        text: z.string(),
        offset: z.number().int().nonnegative(),
        level: z.number().int().min(1).max(6),
      }),
    )
    .optional(),
  // Present when the content came from an Internet Archive snapshot (Stage 3).
  archived: z.boolean().optional(),
});
export type FetchResult = z.infer<typeof fetchOutput>;

const citationRef = z.number().int().positive();

/** A page that was read: always cited (the given ref:N, or minted on success). */
const fetchedPageRead = z.object({
  ref: citationRef,
  url: z.string(),
  finalUrl: z.string(),
  title: z.string().optional(),
  content: z.string(),
  truncated: z.boolean(),
});

/** A page that could not be read: cited only when the input was a ref:N. */
const fetchedPageFailed = z.object({
  ref: citationRef.optional(),
  url: z.string(),
  error: z.string(),
});

export const fetchedPageSchema = z.union([fetchedPageRead, fetchedPageFailed]);
export type FetchedPage = z.infer<typeof fetchedPageSchema>;
export type FetchedPageRead = z.infer<typeof fetchedPageRead>;

export const fetchBatchOutput = z.object({ pages: z.array(fetchedPageSchema) });
export type FetchBatchResult = z.infer<typeof fetchBatchOutput>;

/** Single page, or the batch wrapper when urls was given (anyOf, as for search). */
export const fetchToolOutput = z.union([fetchOutput, fetchBatchOutput]);

/**
 * TL;DR Fetcher Module
 *
 * Fetches TL;DR summaries from Semantic Scholar and stores them in the item's Extra field.
 */

import { getPref } from "../utils/prefs";

// Constants
const SEMANTIC_SCHOLAR_BASE = "https://api.semanticscholar.org/graph/v1";
const TLDR_LINE_PREFIX = "TLDR: ";
const SEMANTIC_SCHOLAR_PAPER_URL = "https://www.semanticscholar.org/paper/";
const SEMANTIC_SCHOLAR_TIMEOUT_MS = 30000;

// Status prefixes for "not found" reasons
export const TldrStatus = {
  NOT_FOUND_NO_DOI_NO_TITLE: "[No DOI or title available]",
  NOT_FOUND_NOT_IN_DATABASE: "[Paper not found in Semantic Scholar]",
  NOT_FOUND_NO_SUMMARY: "[Paper found but no TL;DR available]",
  NOT_FOUND_API_ERROR: "[API error - will retry]",
} as const;

// Statistics tracking
export interface TldrStats {
  totalItems: number;
  withTldr: number;
  notInDatabase: number;
  noSummary: number;
  apiErrors: number;
  noMetadata: number;
  pending: number;
}

// Queue for rate limiting
const fetchQueue: Array<{ item: Zotero.Item; force: boolean }> = [];
let isProcessingQueue = false;
let retryTimeoutId: ReturnType<typeof setTimeout> | null = null;

/**
 * Cleanup module state on shutdown
 */
export function cleanup() {
  if (retryTimeoutId) {
    clearTimeout(retryTimeoutId);
    retryTimeoutId = null;
  }
  fetchQueue.length = 0;
  isProcessingQueue = false;
}

/**
 * Retrieve the raw TL;DR line from an item's Extra field, including any status markers.
 *
 * @returns The TL;DR text exactly as stored after the TLDR prefix, or `null` if no TL;DR line is present.
 */
export function getRawTldrFromExtra(item: Zotero.Item): string | null {
  const extra = item.getField("extra") as string;
  if (!extra) return null;

  const lines = extra.split("\n");
  for (const line of lines) {
    if (line.startsWith(TLDR_LINE_PREFIX)) {
      return line.substring(TLDR_LINE_PREFIX.length).trim();
    }
  }
  return null;
}

/**
 * Retrieve the TL;DR text stored in an item's Extra field, excluding status markers.
 *
 * @param item - The Zotero item to read the TL;DR from
 * @returns The TL;DR string if present and not a status marker, or `null` otherwise
 */
export function getTldrFromExtra(item: Zotero.Item): string | null {
  const raw = getRawTldrFromExtra(item);
  if (!raw) return null;

  // Check if it's a status message (starts with [)
  if (raw.startsWith("[")) return null;

  return raw;
}

/**
 * Determines whether a TL;DR Extra-field value represents a not-found/status marker.
 *
 * @param value - The raw TL;DR line from an item's Extra field, or null
 * @returns `true` if `value` starts with "[" indicating a status marker, `false` otherwise
 */
export function isNotFoundStatus(value: string | null): boolean {
  if (!value) return false;
  return value.startsWith("[");
}

/**
 * Determines whether a TL;DR Extra-field value represents a Semantic Scholar API error status.
 *
 * @param value - The raw TL;DR line (or null) extracted from an item's Extra field
 * @returns `true` if `value` equals the module's API error marker, `false` otherwise
 */
export function isApiErrorStatus(value: string | null): boolean {
  if (!value) return false;
  return value === TldrStatus.NOT_FOUND_API_ERROR;
}

/**
 * Determine whether an item's Extra field contains a TLDR line.
 *
 * @returns `true` if the item's Extra contains a line that starts with the TLDR prefix, `false` otherwise.
 */
export function hasTldrMarker(item: Zotero.Item): boolean {
  const extra = item.getField("extra") as string;
  if (!extra) return false;

  const lines = extra.split("\n");
  return lines.some((line) => line.startsWith(TLDR_LINE_PREFIX));
}

/**
 * Insert or replace the TL;DR line in an item's Extra field.
 *
 * Preserves all other Extra content, removes any existing TLDR lines, places the new TLDR line at the top, and saves the item.
 *
 * @param item - The Zotero item whose Extra field will be updated
 * @param tldr - The TL;DR text to store (will be appended to the TLDR prefix)
 */
export async function setTldrInExtra(
  item: Zotero.Item,
  tldr: string,
): Promise<void> {
  const extra = (item.getField("extra") as string) || "";
  const lines = extra.split("\n");

  // Filter out any existing TLDR line
  const otherLines = lines.filter((line) => !line.startsWith(TLDR_LINE_PREFIX));

  // Build new TLDR line
  const tldrLine = TLDR_LINE_PREFIX + tldr;

  // Insert TLDR at the top
  const newExtra = [tldrLine, ...otherLines].join("\n").trim();

  item.setField("extra", newExtra);
  await item.saveTx();
}

/**
 * Remove the TL;DR line from an item's Extra field.
 *
 * Preserves all other lines in Extra, trims resulting whitespace, updates the item's Extra field, and saves the item.
 */
export async function clearTldrFromExtra(item: Zotero.Item): Promise<void> {
  const extra = (item.getField("extra") as string) || "";
  const lines = extra.split("\n");

  // Filter out any existing TLDR line
  const otherLines = lines.filter((line) => !line.startsWith(TLDR_LINE_PREFIX));
  const newExtra = otherLines.join("\n").trim();

  item.setField("extra", newExtra);
  await item.saveTx();
}

/**
 * Result from Semantic Scholar lookup
 */
interface LookupResult {
  tldr: string | null;
  paperId: string | null;
  paperFound: boolean;
  error: boolean;
}

/**
 * Lookup a paper on Semantic Scholar by DOI and retrieve its TL;DR and paper ID.
 *
 * @param doi - The document DOI to query on Semantic Scholar
 * @returns A LookupResult with `tldr` (TL;DR text or `null`), `paperId` (Semantic Scholar paper ID or `null`), `paperFound` (`true` if a matching paper was found), and `error` (`true` if the request failed or was rate-limited`)
 */
async function fetchByDoi(doi: string): Promise<LookupResult> {
  const url = `${SEMANTIC_SCHOLAR_BASE}/paper/DOI:${encodeURIComponent(doi)}?fields=tldr,paperId`;

  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    SEMANTIC_SCHOLAR_TIMEOUT_MS,
  );

  try {
    const response = await fetch(url, { signal: controller.signal });

    if (response.status === 404) {
      ztoolkit.log(`DOI lookup: paper not found for DOI ${doi}`);
      return { tldr: null, paperId: null, paperFound: false, error: false };
    }

    if (response.status === 429) {
      ztoolkit.log(`DOI lookup: rate limited for DOI ${doi}`);
      return { tldr: null, paperId: null, paperFound: false, error: true };
    }

    if (!response.ok) {
      ztoolkit.log(`DOI lookup failed: ${response.status} for DOI ${doi}`);
      return { tldr: null, paperId: null, paperFound: false, error: true };
    }

    const data = (await response.json()) as {
      tldr?: { text?: string };
      paperId?: string;
    };

    const tldrText = data?.tldr?.text || null;
    return {
      tldr: tldrText,
      paperId: data?.paperId || null,
      paperFound: true,
      error: false,
    };
  } catch (error) {
    if ((error as any)?.name === "AbortError") {
      ztoolkit.log(
        `DOI lookup timeout after ${SEMANTIC_SCHOLAR_TIMEOUT_MS}ms for DOI ${doi}`,
      );
    } else {
      ztoolkit.log(`DOI lookup error for ${doi}:`, error);
    }
    return { tldr: null, paperId: null, paperFound: false, error: true };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Find a Semantic Scholar paper by exact title match and return its TL;DR and identifier.
 *
 * @returns A LookupResult describing the match: `tldr` is the TL;DR text or `null`, `paperId` is the Semantic Scholar paper ID or `null`, `paperFound` is `true` if a matching paper was found, and `error` is `true` if a network or API error occurred (including rate limiting or timeout).
 */
async function fetchByTitle(title: string): Promise<LookupResult> {
  const url = `${SEMANTIC_SCHOLAR_BASE}/paper/search/match?query=${encodeURIComponent(title)}&fields=tldr,paperId`;

  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    SEMANTIC_SCHOLAR_TIMEOUT_MS,
  );

  try {
    const response = await fetch(url, { signal: controller.signal });

    if (response.status === 404) {
      ztoolkit.log(`Title lookup: no match for "${title}"`);
      return { tldr: null, paperId: null, paperFound: false, error: false };
    }

    if (response.status === 429) {
      ztoolkit.log(`Title lookup: rate limited for "${title}"`);
      return { tldr: null, paperId: null, paperFound: false, error: true };
    }

    if (!response.ok) {
      ztoolkit.log(`Title lookup failed: ${response.status} for "${title}"`);
      return { tldr: null, paperId: null, paperFound: false, error: true };
    }

    const data = (await response.json()) as {
      data?: Array<{ tldr?: { text?: string }; paperId?: string }>;
    };

    if (!data?.data || data.data.length === 0) {
      return { tldr: null, paperId: null, paperFound: false, error: false };
    }

    const tldrText = data.data[0]?.tldr?.text || null;
    const paperId = data.data[0]?.paperId || null;
    return { tldr: tldrText, paperId, paperFound: true, error: false };
  } catch (error) {
    if ((error as any)?.name === "AbortError") {
      ztoolkit.log(
        `Title lookup timeout after ${SEMANTIC_SCHOLAR_TIMEOUT_MS}ms for "${title}"`,
      );
    } else {
      ztoolkit.log(`Title lookup error for "${title}":`, error);
    }
    return { tldr: null, paperId: null, paperFound: false, error: true };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Fetches and stores a TL;DR for a Zotero item in the item's Extra field.
 *
 * Attempts a Semantic Scholar lookup (preferring DOI, falling back to title)
 * and writes either the found TL;DR (appending `[SS:paperId]` when available)
 * or a standardized status message into the item's Extra field.
 *
 * This operation skips non-regular items and feed items, and will not overwrite
 * an existing TL;DR marker unless `force` is true.
 *
 * @param item - The Zotero item to fetch and save a TL;DR for
 * @param force - If true, refetch and overwrite an existing TL;DR marker
 */
export async function fetchTldrForItem(
  item: Zotero.Item,
  force: boolean = false,
): Promise<void> {
  // Skip non-regular items
  if (!item.isRegularItem()) {
    ztoolkit.log(`Skipping non-regular item: ${item.id}`);
    return;
  }

  // Skip feed items
  if ((item as any).isFeedItem) {
    ztoolkit.log(`Skipping feed item: ${item.id}`);
    return;
  }

  // Skip if already has TLDR (unless force)
  if (!force && hasTldrMarker(item)) {
    ztoolkit.log(`Item ${item.id} already has TLDR marker, skipping`);
    return;
  }

  const doi = item.getField("DOI") as string;
  const title = item.getField("title") as string;

  ztoolkit.log(
    `Fetching TL;DR for item ${item.id}: DOI=${doi || "none"}, Title="${title}"`,
  );

  // No DOI and no title - can't lookup
  if (!doi && !title) {
    await setTldrInExtra(item, TldrStatus.NOT_FOUND_NO_DOI_NO_TITLE);
    ztoolkit.log(`Item ${item.id}: no DOI or title available`);
    return;
  }

  let result: LookupResult = {
    tldr: null,
    paperId: null,
    paperFound: false,
    error: false,
  };

  // Try DOI first
  if (doi) {
    result = await fetchByDoi(doi);
  }

  // Fallback to title if DOI lookup didn't find the paper or had no TL;DR
  if (!result.tldr && title) {
    const titleResult = await fetchByTitle(title);
    // Only use title result if it found something DOI didn't
    if (titleResult.tldr || (!result.paperFound && titleResult.paperFound)) {
      result = titleResult;
    }
    // Merge error state - only if we haven't already found the paper
    result.error = result.error || (titleResult.error && !result.paperFound);
  }

  // Determine what to save
  let valueToSave: string;

  if (result.tldr) {
    // Include paper ID for Semantic Scholar link
    if (result.paperId) {
      valueToSave = `${result.tldr} [SS:${result.paperId}]`;
    } else {
      valueToSave = result.tldr;
    }
    ztoolkit.log(`TL;DR saved for item ${item.id}`);
  } else if (result.error) {
    valueToSave = TldrStatus.NOT_FOUND_API_ERROR;
    ztoolkit.log(`Item ${item.id}: API error during lookup`);
  } else if (result.paperFound) {
    valueToSave = TldrStatus.NOT_FOUND_NO_SUMMARY;
    ztoolkit.log(`Item ${item.id}: paper found but no TL;DR available`);
  } else {
    valueToSave = TldrStatus.NOT_FOUND_NOT_IN_DATABASE;
    ztoolkit.log(`Item ${item.id}: paper not found in Semantic Scholar`);
  }

  await setTldrInExtra(item, valueToSave);
}

/**
 * Extracts the Semantic Scholar paper ID appended to an item's TL;DR Extra line.
 *
 * @returns The `paperId` found inside a trailing `[SS:paperId]` suffix, or `null` if not present.
 */
export function getSemanticScholarId(item: Zotero.Item): string | null {
  const raw = getRawTldrFromExtra(item);
  if (!raw) return null;

  // Look for [SS:paperId] at the end
  const match = raw.match(/\[SS:([^\]]+)\]$/);
  return match ? match[1] : null;
}

/**
 * Constructs the Semantic Scholar paper URL for a Zotero item.
 *
 * @returns The full Semantic Scholar paper URL if the item contains a Semantic Scholar paper id, `null` otherwise.
 */
export function getSemanticScholarUrl(item: Zotero.Item): string | null {
  const paperId = getSemanticScholarId(item);
  if (!paperId) return null;
  return SEMANTIC_SCHOLAR_PAPER_URL + paperId;
}

/**
 * Return the TL;DR text from the item's Extra field with any trailing `[SS:paperId]` suffix removed.
 *
 * @returns The cleaned TL;DR string, or `null` if no TL;DR is present or the stored value is a status marker.
 */
export function getCleanTldrText(item: Zotero.Item): string | null {
  const raw = getRawTldrFromExtra(item);
  if (!raw || raw.startsWith("[")) return null;

  // Remove [SS:paperId] suffix if present
  return raw.replace(/\s*\[SS:[^\]]+\]$/, "").trim();
}

/**
 * Add a Zotero item to the TL;DR fetch queue and trigger queue processing.
 *
 * @param item - The Zotero item to fetch a TL;DR for
 * @param force - When `true`, fetch even if the item already contains a TL;DR marker
 */
export function queueTldrFetch(item: Zotero.Item, force: boolean = false) {
  fetchQueue.push({ item, force });
  processQueue();
}

/**
 * Retrieve the configured delay between API requests.
 *
 * Reads the "requestDelayMs" preference and returns its value.
 *
 * @returns The delay in milliseconds to wait between requests; defaults to 100 if the preference is not set.
 */
function getRequestDelay(): number {
  return getPref("requestDelayMs") || 100;
}

/**
 * Serially processes the TL;DR fetch queue, respecting the configured per-request delay.
 *
 * Processes queued fetch tasks one at a time (no-op if already running), invokes fetchTldrForItem for each task, waits the configured delay between requests, and schedules a retry pass for API-error entries after completion.
 */
async function processQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  const delay = getRequestDelay();

  while (fetchQueue.length > 0) {
    const task = fetchQueue.shift();
    if (task) {
      try {
        await fetchTldrForItem(task.item, task.force);
      } catch (error) {
        ztoolkit.log(`Error processing queue item:`, error);
      }
      // Delay between requests
      await Zotero.Promise.delay(delay);
    }
  }

  isProcessingQueue = false;

  // Schedule retry for API errors if enabled
  scheduleRetry();
}

/**
 * Schedule an automatic retry of items that previously failed due to API errors.
 *
 * Reads user preferences to determine whether retries are enabled and the retry delay (in minutes).
 * If retries are disabled or a retry is already scheduled, the function does nothing.
 */
function scheduleRetry() {
  if (retryTimeoutId) return; // Already scheduled

  const autoRetry = getPref("autoRetryErrors");
  if (!autoRetry) return;

  const retryDelayMinutes = getPref("retryDelayMinutes") || 30;
  const retryDelayMs = retryDelayMinutes * 60 * 1000;

  retryTimeoutId = setTimeout(async () => {
    await retryApiErrors();
    retryTimeoutId = null;
  }, retryDelayMs);

  ztoolkit.log(`Scheduled API error retry in ${retryDelayMinutes} minutes`);
}

/**
 * Scan all libraries and queue TL;DR fetches for items marked with the API error status.
 *
 * @returns The number of items queued for retry.
 */
export async function retryApiErrors(): Promise<number> {
  ztoolkit.log("Retrying items with API errors...");

  const libraries = Zotero.Libraries.getAll();
  let retriedCount = 0;

  for (const lib of libraries) {
    try {
      const items = await Zotero.Items.getAll(lib.libraryID);

      for (const item of items) {
        if (!item.isRegularItem()) continue;
        if ((item as any).isFeedItem) continue;

        const raw = getRawTldrFromExtra(item);
        if (isApiErrorStatus(raw)) {
          queueTldrFetch(item, true);
          retriedCount++;
        }
      }
    } catch (error) {
      ztoolkit.log(`Error scanning library ${lib.libraryID}:`, error);
    }
  }

  ztoolkit.log(`Queued ${retriedCount} items for retry`);
  return retriedCount;
}

/**
 * Queue TL;DR fetch tasks for multiple items.
 *
 * @param items - The Zotero items to enqueue for TL;DR retrieval
 * @param force - If `true`, enqueue fetches even for items that already have a TL;DR marker
 */
export function fetchTldrForItems(
  items: Zotero.Item[],
  force: boolean = false,
) {
  for (const item of items) {
    queueTldrFetch(item, force);
  }
}

/**
 * Scan all Zotero libraries and enqueue regular, non-feed items that do not have a TL;DR marker for background fetching.
 *
 * The function iterates every library and queues eligible items for later TL;DR retrieval, logs progress, and continues scanning other libraries if an error occurs while processing a library.
 */
export async function scanLibraryItems(): Promise<void> {
  ztoolkit.log("Starting library scan for TL;DR fetch...");

  const libraries = Zotero.Libraries.getAll();
  let queuedCount = 0;

  for (const lib of libraries) {
    try {
      const items = await Zotero.Items.getAll(lib.libraryID);

      for (const item of items) {
        if (!item.isRegularItem()) continue;
        if ((item as any).isFeedItem) continue;

        // Only queue items without a TLDR marker
        if (!hasTldrMarker(item)) {
          queueTldrFetch(item);
          queuedCount++;
        }
      }
    } catch (error) {
      ztoolkit.log(`Error scanning library ${lib.libraryID}:`, error);
    }
  }

  ztoolkit.log(
    `Library scan complete. Queued ${queuedCount} items for TL;DR fetch.`,
  );
}

/**
 * Retrieve aggregated TL;DR status counts across all libraries.
 *
 * @returns An object with counts for `totalItems`, `withTldr`, `notInDatabase`, `noSummary`, `apiErrors`, `noMetadata`, and `pending`
 */
export async function getStats(): Promise<TldrStats> {
  const stats: TldrStats = {
    totalItems: 0,
    withTldr: 0,
    notInDatabase: 0,
    noSummary: 0,
    apiErrors: 0,
    noMetadata: 0,
    pending: 0,
  };

  const libraries = Zotero.Libraries.getAll();

  for (const lib of libraries) {
    try {
      const items = await Zotero.Items.getAll(lib.libraryID);

      for (const item of items) {
        if (!item.isRegularItem()) continue;
        if ((item as any).isFeedItem) continue;

        stats.totalItems++;

        const raw = getRawTldrFromExtra(item);
        if (!raw) {
          stats.pending++;
        } else if (raw === TldrStatus.NOT_FOUND_NOT_IN_DATABASE) {
          stats.notInDatabase++;
        } else if (raw === TldrStatus.NOT_FOUND_NO_SUMMARY) {
          stats.noSummary++;
        } else if (raw === TldrStatus.NOT_FOUND_API_ERROR) {
          stats.apiErrors++;
        } else if (raw === TldrStatus.NOT_FOUND_NO_DOI_NO_TITLE) {
          stats.noMetadata++;
        } else {
          stats.withTldr++;
        }
      }
    } catch (error) {
      ztoolkit.log(`Error getting stats for library ${lib.libraryID}:`, error);
    }
  }

  return stats;
}

/**
 * Remove all TL;DR lines from every regular, non-feed item in all libraries.
 *
 * Iterates all libraries and items, clears TL;DR markers when present, and logs errors per library without throwing.
 *
 * @returns The total number of TL;DR markers that were removed
 */
export async function clearAllTldr(): Promise<number> {
  ztoolkit.log("Clearing all TL;DR markers...");

  const libraries = Zotero.Libraries.getAll();
  let clearedCount = 0;

  for (const lib of libraries) {
    try {
      const items = await Zotero.Items.getAll(lib.libraryID);

      for (const item of items) {
        if (!item.isRegularItem()) continue;
        if ((item as any).isFeedItem) continue;

        if (hasTldrMarker(item)) {
          await clearTldrFromExtra(item);
          clearedCount++;
        }
      }
    } catch (error) {
      ztoolkit.log(`Error clearing TL;DR in library ${lib.libraryID}:`, error);
    }
  }

  ztoolkit.log(`Cleared ${clearedCount} TL;DR markers`);
  return clearedCount;
}

/**
 * Retrieve the TL;DR suitable for UI display, falling back to a parent item if the current item has none.
 *
 * @returns An object containing:
 *  - `text` — cleaned TL;DR text without the Semantic Scholar `[SS:paperId]` suffix, or `null` if no text is available.
 *  - `status` — a status marker (for example one of the `TldrStatus` values) when no TL;DR text is present, or `null`.
 *  - `isFromParent` — `true` if the returned `text` or `status` was taken from the parent item, `false` if from the item itself.
 */
export function getTldrForDisplay(item: Zotero.Item): {
  text: string | null;
  status: string | null;
  isFromParent: boolean;
} {
  // Try current item first
  const raw = getRawTldrFromExtra(item);
  if (raw) {
    if (isNotFoundStatus(raw)) {
      return { text: null, status: raw, isFromParent: false };
    }
    // Get clean text without paper ID suffix
    const clean = getCleanTldrText(item);
    return { text: clean, status: null, isFromParent: false };
  }

  // Try parent item if this is an attachment or note
  const parentID = item.parentItemID;
  if (parentID) {
    const parentItem = Zotero.Items.get(parentID);
    if (parentItem) {
      const parentRaw = getRawTldrFromExtra(parentItem as Zotero.Item);
      if (parentRaw) {
        if (isNotFoundStatus(parentRaw)) {
          return { text: null, status: parentRaw, isFromParent: true };
        }
        const clean = getCleanTldrText(parentItem as Zotero.Item);
        return { text: clean, status: null, isFromParent: true };
      }
    }
  }

  return { text: null, status: null, isFromParent: false };
}

/**
 * Queue TL;DR updates for every regular (non-feed) child item in a collection.
 *
 * Enqueues a fetch task for each child item that is a regular item and not a feed item.
 * Tasks are queued with `force = false` so existing TL;DR markers are preserved unless explicitly forced elsewhere.
 *
 * @param collection - The collection whose child items will be scanned and queued for TL;DR updates
 */
export async function updateTldrForCollection(
  collection: Zotero.Collection,
): Promise<void> {
  const items = collection.getChildItems();
  ztoolkit.log(
    `Updating TL;DR for ${items.length} items in collection "${collection.name}"`,
  );

  for (const item of items) {
    if (item.isRegularItem() && !(item as any).isFeedItem) {
      queueTldrFetch(item, false);
    }
  }
}

/**
 * Queue a forced TL;DR fetch for each regular, non-feed item in the given list.
 */
export function forceUpdateTldrForItems(items: Zotero.Item[]): void {
  for (const item of items) {
    if (item.isRegularItem() && !(item as any).isFeedItem) {
      queueTldrFetch(item, true);
    }
  }
}

/**
 * Copy the item's cleaned TL;DR text to the clipboard.
 *
 * @param item - The Zotero item to read the TL;DR from
 * @returns `true` if TL;DR text was copied to the clipboard, `false` if no TL;DR was available
 */
export function copyTldrToClipboard(item: Zotero.Item): boolean {
  const tldr = getCleanTldrText(item);
  if (!tldr) return false;

  // Use Zotero's clipboard utility
  Zotero.Utilities.Internal.copyTextToClipboard(tldr);

  return true;
}
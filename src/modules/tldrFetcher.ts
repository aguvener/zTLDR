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
 * Get the raw TL;DR value from an item's Extra field (including status messages)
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
 * Get the TL;DR text from an item's Extra field (excludes status messages)
 */
export function getTldrFromExtra(item: Zotero.Item): string | null {
  const raw = getRawTldrFromExtra(item);
  if (!raw) return null;

  // Check if it's a status message (starts with [)
  if (raw.startsWith("[")) return null;

  return raw;
}

/**
 * Check if the TLDR value is a "not found" status
 */
export function isNotFoundStatus(value: string | null): boolean {
  if (!value) return false;
  return value.startsWith("[");
}

/**
 * Check if the TLDR value is an API error that can be retried
 */
export function isApiErrorStatus(value: string | null): boolean {
  if (!value) return false;
  return value === TldrStatus.NOT_FOUND_API_ERROR;
}

/**
 * Check if item has any TLDR marker (including status messages)
 */
export function hasTldrMarker(item: Zotero.Item): boolean {
  const extra = item.getField("extra") as string;
  if (!extra) return false;

  const lines = extra.split("\n");
  return lines.some((line) => line.startsWith(TLDR_LINE_PREFIX));
}

/**
 * Set the TL;DR text in an item's Extra field
 * Preserves all existing Extra content; only modifies the TLDR line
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
 * Clear TL;DR from an item's Extra field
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
 * Fetch TL;DR from Semantic Scholar using DOI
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
 * Fetch TL;DR from Semantic Scholar using title match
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
 * Fetch TL;DR for a single item
 * @param item The Zotero item
 * @param force If true, refetch even if already cached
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
 * Extract Semantic Scholar paper ID from stored TL;DR
 */
export function getSemanticScholarId(item: Zotero.Item): string | null {
  const raw = getRawTldrFromExtra(item);
  if (!raw) return null;

  // Look for [SS:paperId] at the end
  const match = raw.match(/\[SS:([^\]]+)\]$/);
  return match ? match[1] : null;
}

/**
 * Get Semantic Scholar paper URL
 */
export function getSemanticScholarUrl(item: Zotero.Item): string | null {
  const paperId = getSemanticScholarId(item);
  if (!paperId) return null;
  return SEMANTIC_SCHOLAR_PAPER_URL + paperId;
}

/**
 * Get clean TL;DR text without the paper ID suffix
 */
export function getCleanTldrText(item: Zotero.Item): string | null {
  const raw = getRawTldrFromExtra(item);
  if (!raw || raw.startsWith("[")) return null;

  // Remove [SS:paperId] suffix if present
  return raw.replace(/\s*\[SS:[^\]]+\]$/, "").trim();
}

/**
 * Queue an item for TL;DR fetch
 */
export function queueTldrFetch(item: Zotero.Item, force: boolean = false) {
  fetchQueue.push({ item, force });
  processQueue();
}

/**
 * Get request delay from preferences
 */
function getRequestDelay(): number {
  return getPref("requestDelayMs") || 100;
}

/**
 * Process the fetch queue with rate limiting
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
 * Schedule automatic retry of API errors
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
 * Retry all items with API error status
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
 * Fetch TL;DR for multiple items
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
 * Scan all libraries and queue items that need TL;DR fetch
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
 * Get TL;DR statistics for all libraries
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
 * Clear all TL;DR markers from all libraries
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
 * Get TL;DR for display (with parent fallback)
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
 * Update TL;DR for all items in a collection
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
 * Force update TL;DR for all provided items
 */
export function forceUpdateTldrForItems(items: Zotero.Item[]): void {
  for (const item of items) {
    if (item.isRegularItem() && !(item as any).isFeedItem) {
      queueTldrFetch(item, true);
    }
  }
}

/**
 * Copy TL;DR to clipboard
 */
export function copyTldrToClipboard(item: Zotero.Item): boolean {
  const tldr = getCleanTldrText(item);
  if (!tldr) return false;

  // Use Zotero's clipboard utility
  Zotero.Utilities.Internal.copyTextToClipboard(tldr);

  return true;
}

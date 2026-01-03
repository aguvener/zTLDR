import { getLocaleID, getString, initLocale } from "./utils/locale";
import { createZToolkit } from "./utils/ztoolkit";
import { getPref } from "./utils/prefs";
import {
  clearAllTldr,
  cleanup,
  copyTldrToClipboard,
  forceUpdateTldrForItems,
  getCleanTldrText,
  getSemanticScholarUrl,
  getStats,
  getTldrForDisplay,
  hasTldrMarker,
  queueTldrFetch,
  retryApiErrors,
  scanLibraryItems,
  updateTldrForCollection,
} from "./modules/tldrFetcher";

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  initLocale();

  registerPrefs();

  registerNotifier();

  registerItemPaneSection();

  registerSearchConditions();

  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  // Queue library scan after a delay to not impact startup
  Zotero.Promise.delay(5000)
    .then(() => scanLibraryItems())
    .catch((error) => {
      ztoolkit.log("Initial library scan failed", error);
    });

  addon.data.initialized = true;
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  // Create ztoolkit for every window
  addon.data.ztoolkit = createZToolkit();

  win.MozXULElement.insertFTLIfNeeded(
    `${addon.data.config.addonRef}-mainWindow.ftl`,
  );

  const popupWin = new ztoolkit.ProgressWindow(addon.data.config.addonName, {
    closeOnClick: true,
    closeTime: -1,
  })
    .createLine({
      text: getString("startup-begin"),
      type: "default",
      progress: 0,
    })
    .show();

  registerItemContextMenu();

  registerCollectionContextMenu();

  registerToolsMenu();

  await Zotero.Promise.delay(500);

  popupWin.changeLine({
    progress: 100,
    text: getString("startup-finish"),
  });
  popupWin.startCloseTimer(3000);
}

async function onMainWindowUnload(_win: Window): Promise<void> {
  ztoolkit.unregisterAll();
}

function onShutdown(): void {
  ztoolkit.unregisterAll();

  cleanup();

  // Unregister notifier
  if (addon.data.notifierID) {
    Zotero.Notifier.unregisterObserver(addon.data.notifierID);
    addon.data.notifierID = undefined;
  }

  addon.data.alive = false;
  // @ts-expect-error - Plugin instance is not typed
  delete Zotero[addon.data.config.addonInstance];
}

/**
 * Register preferences pane
 */
function registerPrefs() {
  Zotero.PreferencePanes.register({
    pluginID: addon.data.config.addonID,
    src: rootURI + "content/preferences.xhtml",
    label: getString("prefs-title"),
    image: `chrome://${addon.data.config.addonRef}/content/icons/favicon.png`,
  });
}

/**
 * Register notifier for item add events
 */
function registerNotifier() {
  const callback = {
    notify: async (
      event: string,
      type: string,
      ids: number[] | string[],
      _extraData: { [key: string]: any },
    ) => {
      if (!addon?.data.alive) {
        return;
      }

      // Auto-fetch TL;DR when items are added (if enabled)
      if (event === "add" && type === "item") {
        const autoFetch = getPref("autoFetchOnAdd");
        if (!autoFetch) return;

        // Delay to allow item to fully load
        await Zotero.Promise.delay(1000);

        for (const id of ids) {
          const item = Zotero.Items.get(id as number);
          if (item && item.isRegularItem() && !(item as any).isFeedItem) {
            queueTldrFetch(item);
          }
        }
      }
    },
  };

  addon.data.notifierID = Zotero.Notifier.registerObserver(callback, ["item"]);
}

/**
 * Register item context menu actions
 */
function registerItemContextMenu() {
  const menuIcon = `chrome://${addon.data.config.addonRef}/content/icons/favicon@0.5x.png`;

  // Update TL;DR
  ztoolkit.Menu.register("item", {
    tag: "menuitem",
    id: "zotero-itemmenu-ztldr-update",
    label: getString("menuitem-update-tldr"),
    commandListener: (_ev) => {
      const items = Zotero.getActiveZoteroPane()?.getSelectedItems() || [];
      if (items.length > 0) {
        forceUpdateTldrForItems(items);
        new ztoolkit.ProgressWindow(addon.data.config.addonName, {
          closeOnClick: true,
        })
          .createLine({
            text: getString("tldr-updating" as any, {
              args: { count: items.length },
            }),
            type: "default",
          })
          .show()
          .startCloseTimer(3000);
      }
    },
    icon: menuIcon,
  });

  // Copy TL;DR to clipboard
  ztoolkit.Menu.register("item", {
    tag: "menuitem",
    id: "zotero-itemmenu-ztldr-copy",
    label: getString("menuitem-copy-tldr"),
    commandListener: (_ev) => {
      const items = Zotero.getActiveZoteroPane()?.getSelectedItems() || [];
      if (items.length === 1) {
        const success = copyTldrToClipboard(items[0]);
        new ztoolkit.ProgressWindow(addon.data.config.addonName, {
          closeOnClick: true,
        })
          .createLine({
            text: success
              ? getString("tldr-copy-success")
              : getString("tldr-copy-fail"),
            type: success ? "success" : "fail",
          })
          .show()
          .startCloseTimer(2000);
      }
    },
    icon: menuIcon,
  });

  // Open in Semantic Scholar
  ztoolkit.Menu.register("item", {
    tag: "menuitem",
    id: "zotero-itemmenu-ztldr-open-ss",
    label: getString("menuitem-open-semantic-scholar"),
    commandListener: (_ev) => {
      const items = Zotero.getActiveZoteroPane()?.getSelectedItems() || [];
      if (items.length === 1) {
        const item = items[0];
        let url = getSemanticScholarUrl(item);
        if (!url && item.parentItemID) {
          const parentItem = Zotero.Items.get(item.parentItemID);
          if (parentItem) {
            url = getSemanticScholarUrl(parentItem as Zotero.Item);
          }
        }

        if (url) {
          Zotero.launchURL(url);
        } else {
          new ztoolkit.ProgressWindow(addon.data.config.addonName, {
            closeOnClick: true,
          })
            .createLine({
              text: getString("tldr-semantic-scholar-missing"),
              type: "fail",
            })
            .show()
            .startCloseTimer(2000);
        }
      }
    },
    icon: menuIcon,
  });
}

/**
 * Register collection context menu action
 */
function registerCollectionContextMenu() {
  const menuIcon = `chrome://${addon.data.config.addonRef}/content/icons/favicon@0.5x.png`;

  ztoolkit.Menu.register("collection", {
    tag: "menuitem",
    id: "zotero-collectionmenu-ztldr-update",
    label: getString("menuitem-update-collection-tldr"),
    commandListener: async (_ev) => {
      const collectionTreeRow =
        Zotero.getActiveZoteroPane()?.getCollectionTreeRow();
      if (collectionTreeRow?.isCollection()) {
        const collection = Zotero.Collections.get(
          collectionTreeRow.ref.id,
        ) as Zotero.Collection;
        if (collection) {
          await updateTldrForCollection(collection);
          new ztoolkit.ProgressWindow(addon.data.config.addonName, {
            closeOnClick: true,
          })
            .createLine({
              text: getString("tldr-updating-collection", {
                args: { name: collection.name },
              }),
              type: "default",
            })
            .show()
            .startCloseTimer(3000);
        }
      }
    },
    icon: menuIcon,
  });
}

/**
 * Register Tools menu actions
 */
function registerToolsMenu() {
  // Show statistics
  ztoolkit.Menu.register("menuTools", {
    tag: "menuitem",
    id: "zotero-toolsmenu-ztldr-stats",
    label: getString("menuitem-show-stats"),
    commandListener: async (_ev) => {
      const stats = await getStats();
      const successRate =
        stats.totalItems > 0
          ? Math.round((stats.withTldr / stats.totalItems) * 100)
          : 0;

      const msg =
        `TL;DR Statistics\n\n` +
        `Total items: ${stats.totalItems}\n` +
        `With TL;DR: ${stats.withTldr} (${successRate}%)\n` +
        `Not in database: ${stats.notInDatabase}\n` +
        `No summary available: ${stats.noSummary}\n` +
        `API errors (pending retry): ${stats.apiErrors}\n` +
        `No metadata: ${stats.noMetadata}\n` +
        `Pending fetch: ${stats.pending}`;

      Services.prompt.alert(
        Zotero.getMainWindow() as any,
        "TL;DR Statistics",
        msg,
      );
    },
  });

  // Retry failed items
  ztoolkit.Menu.register("menuTools", {
    tag: "menuitem",
    id: "zotero-toolsmenu-ztldr-retry",
    label: getString("menuitem-retry-failed"),
    commandListener: async (_ev) => {
      const count = await retryApiErrors();
      new ztoolkit.ProgressWindow(addon.data.config.addonName, {
        closeOnClick: true,
      })
        .createLine({
          text:
            count > 0
              ? `Retrying ${count} failed items...`
              : "No failed items to retry",
          type: count > 0 ? "default" : "fail",
        })
        .show()
        .startCloseTimer(3000);
    },
  });

  // Clear all TL;DR
  ztoolkit.Menu.register("menuTools", {
    tag: "menuitem",
    id: "zotero-toolsmenu-ztldr-clear",
    label: getString("menuitem-clear-all"),
    commandListener: async (_ev) => {
      const confirmed = Services.prompt.confirm(
        Zotero.getMainWindow() as any,
        getString("confirm-clear-all-tldr-title"),
        getString("confirm-clear-all-tldr-message"),
      );
      if (confirmed) {
        const count = await clearAllTldr();
        new ztoolkit.ProgressWindow(addon.data.config.addonName, {
          closeOnClick: true,
        })
          .createLine({
            text: getString("tldr-cleared", { args: { count } }),
            type: "success",
          })
          .show()
          .startCloseTimer(3000);
      }
    },
  });

  // Fetch all TL;DR
  ztoolkit.Menu.register("menuTools", {
    tag: "menuitem",
    id: "zotero-toolsmenu-ztldr-fetch-all",
    label: getString("menuitem-fetch-all"),
    commandListener: async (_ev) => {
      scanLibraryItems();
      new ztoolkit.ProgressWindow(addon.data.config.addonName, {
        closeOnClick: true,
      })
        .createLine({
          text: "Fetching TL;DR for all items...",
          type: "default",
        })
        .show()
        .startCloseTimer(3000);
    },
  });
}

/**
 * Register custom search conditions for filtering
 */
function registerSearchConditions() {
  try {
    const label = getString("search-has-tldr");

    // Use official API if available (feature detection)
    if (typeof (Zotero.Search as any).registerCondition === "function") {
      (Zotero.Search as any).registerCondition({
        id: "ztldr-has-tldr",
        label,
        operators: ["is", "isNot"],
        predicate: (item: Zotero.Item, operator: string) => {
          try {
            const hasTldr = hasTldrMarker(item);
            return operator === "is" ? hasTldr : !hasTldr;
          } catch (e) {
            ztoolkit.log("Error in TL;DR search predicate", e);
            return false;
          }
        },
      });
      return;
    }

    // Fallback to prototype mutation if official API is missing
    const proto = Zotero.Search.prototype as any;
    if (!proto._conditions) {
      proto._conditions = {};
    }

    if (!proto._conditions["ztldr-has-tldr"]) {
      proto._conditions["ztldr-has-tldr"] = {
        name: label,
        operators: {
          is: true,
          isNot: true,
        },
        predicate: (item: Zotero.Item, operator: string) => {
          try {
            const hasTldr = hasTldrMarker(item);
            return operator === "is" ? hasTldr : !hasTldr;
          } catch (e) {
            ztoolkit.log("Error in TL;DR search predicate", e);
            return false;
          }
        },
      };
    }
  } catch (error) {
    ztoolkit.log("Could not register search conditions:", error);
  }
}

/**
 * Register TL;DR item pane section
 */
function registerItemPaneSection() {
  Zotero.ItemPaneManager.registerSection({
    paneID: "ztldr-section",
    pluginID: addon.data.config.addonID,
    header: {
      l10nID: getLocaleID("item-section-tldr-head"),
      icon: `chrome://${addon.data.config.addonRef}/content/icons/favicon.png`,
    },
    sidenav: {
      l10nID: getLocaleID("item-section-tldr-sidenav"),
      icon: `chrome://${addon.data.config.addonRef}/content/icons/favicon.png`,
    },
    onInit: ({ item }) => {
      ztoolkit.log(`TL;DR section init for item ${item?.id}`);
    },
    onItemChange: ({ item, setEnabled }) => {
      // Enable for all items (will show parent TL;DR for attachments/notes)
      setEnabled(true);
      return true;
    },
    onRender: ({ body, item, setSectionSummary }) => {
      if (!item) {
        body.textContent = "";
        return;
      }

      const { text: tldr, status, isFromParent } = getTldrForDisplay(item);

      // Clear previous content
      body.replaceChildren();

      const doc = body.ownerDocument;
      if (!doc) return;

      const container = doc.createElement("div");
      container.style.cssText =
        "padding: 8px; font-size: 13px; line-height: 1.5;";

      if (tldr) {
        // Has actual TL;DR text
        const tldrText = doc.createElement("p");
        tldrText.style.cssText = "margin: 0; color: inherit;";
        tldrText.textContent = tldr;
        container.appendChild(tldrText);

        // Add Semantic Scholar link if available
        let ssUrl = getSemanticScholarUrl(item);
        if (!ssUrl && isFromParent && item.parentItemID) {
          const parentItem = Zotero.Items.get(item.parentItemID);
          if (parentItem) {
            ssUrl = getSemanticScholarUrl(parentItem as Zotero.Item);
          }
        }

        if (ssUrl) {
          const linkContainer = doc.createElement("p");
          linkContainer.style.cssText = "margin: 8px 0 0 0; font-size: 11px;";

          const link = doc.createElement("a");
          link.href = ssUrl;
          link.textContent = "View on Semantic Scholar →";
          link.style.cssText =
            "color: var(--link-color, -moz-nativehyperlinktext); text-decoration: none;";
          link.addEventListener("click", (e) => {
            e.preventDefault();
            Zotero.launchURL(ssUrl);
          });
          linkContainer.appendChild(link);
          container.appendChild(linkContainer);
        }

        if (isFromParent) {
          const parentNote = doc.createElement("p");
          parentNote.style.cssText =
            "margin: 8px 0 0 0; font-size: 11px; color: inherit; opacity: 0.7; font-style: italic;";
          parentNote.textContent = getString("tldr-from-parent");
          container.appendChild(parentNote);
        }

        setSectionSummary(
          tldr.substring(0, 100) + (tldr.length > 100 ? "..." : ""),
        );
      } else if (status) {
        // Has a status message (not found reason)
        const statusText = doc.createElement("p");
        statusText.style.cssText =
          "margin: 0; color: inherit; opacity: 0.7; font-style: italic;";
        statusText.textContent = status;
        container.appendChild(statusText);

        if (isFromParent) {
          const parentNote = doc.createElement("p");
          parentNote.style.cssText =
            "margin: 4px 0 0 0; font-size: 11px; color: inherit; opacity: 0.7; font-style: italic;";
          parentNote.textContent = getString("tldr-from-parent");
          container.appendChild(parentNote);
        }

        setSectionSummary(status);
      } else if (hasTldrMarker(item)) {
        // Fallback for old N/A format
        const notFound = doc.createElement("p");
        notFound.style.cssText =
          "margin: 0; color: inherit; opacity: 0.7; font-style: italic;";
        notFound.textContent = getString("tldr-not-found");
        container.appendChild(notFound);
        setSectionSummary(getString("tldr-not-found"));
      } else {
        // No marker yet - will be fetched
        const loading = doc.createElement("p");
        loading.style.cssText =
          "margin: 0; color: inherit; opacity: 0.7; font-style: italic;";
        loading.textContent = getString("tldr-loading");
        container.appendChild(loading);
        setSectionSummary(getString("tldr-loading"));
      }

      body.appendChild(container);
    },
    sectionButtons: [
      {
        type: "copy",
        icon: "chrome://zotero/skin/16/universal/copy.svg",
        l10nID: getLocaleID("item-section-tldr-copy"),
        onClick: ({ item }) => {
          if (item) {
            const success = copyTldrToClipboard(item);
            new ztoolkit.ProgressWindow(addon.data.config.addonName, {
              closeOnClick: true,
            })
              .createLine({
                text: success
                  ? getString("tldr-copy-success")
                  : getString("tldr-copy-fail"),
                type: success ? "success" : "fail",
              })
              .show()
              .startCloseTimer(1500);
          }
        },
      },
      {
        type: "refresh",
        icon: "chrome://zotero/skin/16/universal/sync.svg",
        l10nID: getLocaleID("item-section-tldr-refresh"),
        onClick: ({ item }) => {
          if (item && item.isRegularItem() && !(item as any).isFeedItem) {
            queueTldrFetch(item, true); // Force refresh
            new ztoolkit.ProgressWindow(addon.data.config.addonName, {
              closeOnClick: true,
            })
              .createLine({
                text: getString("tldr-refreshing"),
                type: "default",
              })
              .show()
              .startCloseTimer(2000);
          }
        },
      },
    ],
  });
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
};

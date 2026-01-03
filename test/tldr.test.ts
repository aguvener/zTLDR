import { assert } from "chai";
import { config } from "../package.json";

describe("zTLDR Plugin", function () {
    this.timeout(10000); // Increase timeout for API calls

    describe("Plugin Initialization", function () {
        it("should have plugin instance defined", function () {
            assert.isNotEmpty(Zotero[config.addonInstance]);
        });

        it("should have addon data initialized", function () {
            const addon = Zotero[config.addonInstance];
            assert.isTrue(addon.data.alive);
            assert.isTrue(addon.data.initialized);
        });

        it("should have notifier registered", function () {
            const addon = Zotero[config.addonInstance];
            assert.isString(addon.data.notifierID);
        });
    });

    describe("Preferences", function () {
        it("should have default preferences set", function () {
            const prefPrefix = config.prefsPrefix;
            assert.isTrue(
                Zotero.Prefs.get(`${prefPrefix}.autoFetchOnAdd`, true),
            );
            assert.isTrue(
                Zotero.Prefs.get(`${prefPrefix}.autoRetryErrors`, true),
            );
            assert.equal(
                Zotero.Prefs.get(`${prefPrefix}.requestDelayMs`, true),
                100,
            );
            assert.equal(
                Zotero.Prefs.get(`${prefPrefix}.retryDelayMinutes`, true),
                30,
            );
        });

        it("should be able to update preferences", function () {
            const prefPrefix = config.prefsPrefix;
            Zotero.Prefs.set(`${prefPrefix}.autoFetchOnAdd`, false, true);
            assert.isFalse(
                Zotero.Prefs.get(`${prefPrefix}.autoFetchOnAdd`, true),
            );
            // Restore default
            Zotero.Prefs.set(`${prefPrefix}.autoFetchOnAdd`, true, true);
        });
    });

    describe("Extra Field Management", function () {
        let testItem: Zotero.Item;

        beforeEach(async function () {
            // Create a test item
            testItem = new Zotero.Item("journalArticle");
            testItem.setField("title", "Test Article");
            testItem.setField("extra", "Some existing data");
            await testItem.saveTx();
        });

        afterEach(async function () {
            if (testItem) {
                await testItem.eraseTx();
            }
        });

        it("should preserve existing Extra field content", async function () {
            const { setTldrInExtra, getRawTldrFromExtra } =
                require("../src/modules/tldrFetcher");

            await setTldrInExtra(testItem, "Test TL;DR summary");
            const extra = testItem.getField("extra") as string;

            assert.include(extra, "TLDR: Test TL;DR summary");
            assert.include(extra, "Some existing data");
        });

        it("should correctly read TL;DR from Extra field", async function () {
            const { setTldrInExtra, getRawTldrFromExtra } =
                require("../src/modules/tldrFetcher");

            await setTldrInExtra(testItem, "Test summary");
            const tldr = getRawTldrFromExtra(testItem);

            assert.equal(tldr, "Test summary");
        });

        it("should update existing TL;DR without duplicating", async function () {
            const { setTldrInExtra, getRawTldrFromExtra } =
                require("../src/modules/tldrFetcher");

            await setTldrInExtra(testItem, "First summary");
            await setTldrInExtra(testItem, "Updated summary");

            const extra = testItem.getField("extra") as string;
            const tldr = getRawTldrFromExtra(testItem);

            assert.equal(tldr, "Updated summary");
            assert.equal(
                (extra.match(/TLDR:/g) || []).length,
                1,
                "Should have exactly one TLDR line",
            );
        });

        it("should detect TL;DR marker", async function () {
            const { setTldrInExtra, hasTldrMarker } =
                require("../src/modules/tldrFetcher");

            assert.isFalse(
                hasTldrMarker(testItem),
                "Should not have marker initially",
            );

            await setTldrInExtra(testItem, "Test summary");

            assert.isTrue(hasTldrMarker(testItem), "Should have marker after setting");
        });

        it("should handle status messages", async function () {
            const { setTldrInExtra, isNotFoundStatus, TldrStatus } =
                require("../src/modules/tldrFetcher");

            await setTldrInExtra(testItem, TldrStatus.NOT_FOUND_NOT_IN_DATABASE);

            assert.isTrue(
                isNotFoundStatus(TldrStatus.NOT_FOUND_NOT_IN_DATABASE),
                "Should recognize as status message",
            );
        });

        it("should clear TL;DR from Extra field", async function () {
            const { setTldrInExtra, clearTldrFromExtra, hasTldrMarker } =
                require("../src/modules/tldrFetcher");

            await setTldrInExtra(testItem, "Test summary");
            assert.isTrue(hasTldrMarker(testItem));

            await clearTldrFromExtra(testItem);
            assert.isFalse(hasTldrMarker(testItem));

            const extra = testItem.getField("extra") as string;
            assert.include(extra, "Some existing data");
            assert.notInclude(extra, "TLDR:");
        });
    });

    describe("Statistics", function () {
        it("should calculate statistics", async function () {
            const { getStats } = require("../src/modules/tldrFetcher");

            const stats = await getStats();

            assert.isObject(stats);
            assert.isNumber(stats.totalItems);
            assert.isNumber(stats.withTldr);
            assert.isNumber(stats.notInDatabase);
            assert.isNumber(stats.noSummary);
            assert.isNumber(stats.apiErrors);
            assert.isNumber(stats.noMetadata);
            assert.isNumber(stats.pending);
        });
    });

    describe("Helper Functions", function () {
        it("should extract Semantic Scholar ID from TL;DR", function () {
            const { getSemanticScholarId } = require("../src/modules/tldrFetcher");

            const testItem = new Zotero.Item("journalArticle");
            testItem.setField(
                "extra",
                "TLDR: Test summary [SS:abc123def456]",
            );

            const paperId = getSemanticScholarId(testItem);
            assert.equal(paperId, "abc123def456");
        });

        it("should generate Semantic Scholar URL", function () {
            const { getSemanticScholarUrl } = require("../src/modules/tldrFetcher");

            const testItem = new Zotero.Item("journalArticle");
            testItem.setField(
                "extra",
                "TLDR: Test summary [SS:abc123def456]",
            );

            const url = getSemanticScholarUrl(testItem);
            assert.equal(
                url,
                "https://www.semanticscholar.org/paper/abc123def456",
            );
        });

        it("should get clean TL;DR text", function () {
            const { getCleanTldrText } = require("../src/modules/tldrFetcher");

            const testItem = new Zotero.Item("journalArticle");
            testItem.setField(
                "extra",
                "TLDR: Test summary with details [SS:abc123]",
            );

            const clean = getCleanTldrText(testItem);
            assert.equal(clean, "Test summary with details");
            assert.notInclude(clean, "[SS:");
        });

        it("should identify API error status", function () {
            const { isApiErrorStatus, TldrStatus } =
                require("../src/modules/tldrFetcher");

            assert.isTrue(
                isApiErrorStatus(TldrStatus.NOT_FOUND_API_ERROR),
                "Should recognize API error status",
            );
            assert.isFalse(
                isApiErrorStatus(TldrStatus.NOT_FOUND_NOT_IN_DATABASE),
                "Should not recognize non-API-error status",
            );
            assert.isFalse(
                isApiErrorStatus("Regular TL;DR text"),
                "Should not recognize regular text",
            );
        });
    });

    describe("Display Functions", function () {
        let testItem: Zotero.Item;
        let parentItem: Zotero.Item;
        let attachment: Zotero.Item;

        beforeEach(async function () {
            parentItem = new Zotero.Item("journalArticle");
            parentItem.setField("title", "Parent Article");
            await parentItem.saveTx();

            attachment = await Zotero.Attachments.linkFromURL({
                parentItemID: parentItem.id,
                url: "https://example.com/test.pdf",
                title: "Test PDF",
            });
        });

        afterEach(async function () {
            if (attachment) await attachment.eraseTx();
            if (parentItem) await parentItem.eraseTx();
        });

        it("should get TL;DR from parent item", async function () {
            const { setTldrInExtra, getTldrForDisplay } =
                require("../src/modules/tldrFetcher");

            await setTldrInExtra(parentItem, "Parent TL;DR [SS:test123]");

            const result = getTldrForDisplay(attachment);

            assert.equal(result.text, "Parent TL;DR");
            assert.isTrue(result.isFromParent);
            assert.isNull(result.status);
        });

        it("should return status for items without TL;DR", async function () {
            const { setTldrInExtra, getTldrForDisplay, TldrStatus } =
                require("../src/modules/tldrFetcher");

            await setTldrInExtra(parentItem, TldrStatus.NOT_FOUND_NOT_IN_DATABASE);

            const result = getTldrForDisplay(parentItem);

            assert.isNull(result.text);
            assert.equal(result.status, TldrStatus.NOT_FOUND_NOT_IN_DATABASE);
            assert.isFalse(result.isFromParent);
        });
    });
});

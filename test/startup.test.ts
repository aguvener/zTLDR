import { assert } from "chai";
import { config } from "../package.json";

describe("Plugin Startup", function () {
  it("should have plugin instance defined", function () {
    assert.isNotEmpty(Zotero[config.addonInstance]);
    assert.isTrue(Zotero[config.addonInstance].data.alive);
  });

  it("should have required configuration", function () {
    const addon = Zotero[config.addonInstance];
    assert.equal(addon.data.config.addonID, config.addonID);
    assert.equal(addon.data.config.addonName, config.addonName);
  });

  it("should register search condition", function () {
    const conditions = Zotero.Search.prototype._conditions;
    assert.property(conditions, "ztldr-has-tldr");
    assert.equal(conditions["ztldr-has-tldr"].name, "Has TL;DR");
  });
});

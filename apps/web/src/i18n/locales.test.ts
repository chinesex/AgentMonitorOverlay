import { ClientSettingsSchema, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";

const decodeClientSettings = Schema.decodeSync(ClientSettingsSchema);

describe("resolveWebLocaleSelection", () => {
  it("starts new profiles in Simplified Chinese even on an English host", () => {
    expect(resolveWebLocaleSelection(DEFAULT_CLIENT_SETTINGS.language, ["en-US"])).toEqual({
      catalogLocale: "zh",
      formattingLocale: "zh",
    });
  });

  it.each(["en", "de", "system"])("preserves persisted %s settings", (language) => {
    expect(decodeClientSettings({ language }).language).toBe(language);
  });

  it.each([
    ["system", ["en-GB"], "en", undefined],
    ["system", ["zh-TW", "en-GB"], "en", undefined],
    ["en", ["en-GB"], "en", undefined],
    ["en", ["de-DE"], "en", "en"],
    ["de", ["en-US"], "de", "de"],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });
});

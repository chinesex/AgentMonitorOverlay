import { afterEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  ensureClientSettingsHydrated: vi.fn<() => Promise<void>>(),
  getClientSettings: vi.fn<() => { language: string }>(),
  getTranslationsSnapshot: vi.fn(),
}));

vi.mock("gt-react", () => ({ getTranslationsSnapshot: mocks.getTranslationsSnapshot }));
vi.mock("../hooks/useSettings", () => ({
  ensureClientSettingsHydrated: mocks.ensureClientSettingsHydrated,
  getClientSettings: mocks.getClientSettings,
  subscribeClientSettings: vi.fn(),
  updateClientSettings: vi.fn(),
}));
vi.mock("./initializeI18n", () => ({ initializeI18n: vi.fn() }));
vi.mock("./messages", () => ({ setActiveLocale: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

it("waits for the saved language before loading the startup catalog", async () => {
  vi.stubGlobal("navigator", { languages: ["en-US"] });
  const hydration = Promise.withResolvers<void>();
  mocks.ensureClientSettingsHydrated.mockReturnValue(hydration.promise);

  const { whenLocaleReady, getI18nSnapshot } = await import("./runtime");
  const ready = whenLocaleReady();

  expect(mocks.getClientSettings).not.toHaveBeenCalled();
  mocks.getClientSettings.mockReturnValue({ language: "en" });
  hydration.resolve();

  await ready;
  expect(getI18nSnapshot().locale).toBe("en");
  expect(mocks.getTranslationsSnapshot).not.toHaveBeenCalled();
});

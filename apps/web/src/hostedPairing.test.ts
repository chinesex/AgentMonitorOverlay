import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildHostedPairingUrl,
  clipboardAppOrigin,
  hasHostedPairingRequest,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads hosted pairing host and query token parameters", () => {
    const url = new URL("https://app.t3.codes/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });
    expect(hasHostedPairingRequest(url)).toBe(true);
  });

  it("prefers hash tokens so generated hosted links do not put credentials in search params", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");

    const link = buildHostedPairingUrl({
      host: "https://backend.example.com:3773",
      token: "pairing-token",
      label: "Workstation",
    });
    expect(link).not.toBeNull();
    const url = new URL(link!);

    expect(url.origin).toBe("https://preview.t3.codes");
    expect(url.pathname).toBe("/pair");
    expect(url.searchParams.get("host")).toBe("https://backend.example.com:3773");
    expect(url.searchParams.get("label")).toBe("Workstation");
    expect(url.searchParams.has("token")).toBe(false);
    expect(url.hash).toBe("#token=pairing-token");
  });

  it("uses the served HTTP origin for clipboard links and no web origin on desktop", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "");

    expect(clipboardAppOrigin(new URL("https://workbench.example.com/threads"))).toBe(
      "https://workbench.example.com",
    );
    expect(clipboardAppOrigin(new URL("xplatform://app/threads"))).toBeNull();
  });

  it("prefers an explicitly configured hosted app for clipboard links", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://workbench.example.com");

    expect(clipboardAppOrigin(new URL("xplatform://app"))).toBe("https://workbench.example.com");
  });
});

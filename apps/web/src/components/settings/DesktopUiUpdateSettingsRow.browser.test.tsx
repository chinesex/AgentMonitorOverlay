import type { DesktopUiUpdateManifest, DesktopUiUpdateState } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { DesktopUiUpdateSettingsRow } from "./DesktopUiUpdateSettingsRow";

it("applies exactly the checked interface revision and surfaces a refused update", async () => {
  const initial = {
    status: "idle",
    current: null,
    available: null,
    previous: null,
    problem: null,
  } satisfies DesktopUiUpdateState;
  const offer = {
    runtimeVersion: "1.2.0",
    revision: "a".repeat(40),
    sequence: 1,
    publishedAt: "2026-12-03T16:00:00.000Z",
    sha256: "b".repeat(64),
    bytes: 1024,
  } satisfies DesktopUiUpdateManifest;
  const apply = vi.fn(async (): Promise<DesktopUiUpdateState> => ({
    ...initial,
    status: "error",
    problem: "invalid",
  }));
  using _bridge = stubGlobal("desktopBridge", {
    getUiUpdateState: async () => initial,
    checkForUiUpdate: async (): Promise<DesktopUiUpdateState> => ({
      ...initial,
      status: "available",
      available: offer,
    }),
    applyUiUpdate: apply,
    rollbackUiUpdate: async () => initial,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });
  await using screen = await render(<DesktopUiUpdateSettingsRow />);

  const check = screen.getByRole("button", { name: "Check for interface updates" });
  const applyButton = screen.getByRole("button", { name: "Apply and reload" });
  await expect.element(check).toBeEnabled();
  await expect.element(applyButton).not.toBeInTheDocument();
  await check.click();
  await expect
    .element(screen.getByText(`Interface revision ${offer.revision} is available.`))
    .toBeVisible();
  expect(apply).not.toHaveBeenCalled();

  await applyButton.click();
  expect(apply).toHaveBeenCalledExactlyOnceWith(offer.revision);
  await expect
    .element(
      screen.getByText("The interface update could not be verified for this desktop version."),
    )
    .toBeVisible();
});

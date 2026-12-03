import type { DesktopBridge, DesktopUiUpdateState } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

type UiUpdateBridge = Required<
  Pick<
    DesktopBridge,
    "getUiUpdateState" | "checkForUiUpdate" | "applyUiUpdate" | "rollbackUiUpdate"
  >
>;
type UpdateAction =
  | { readonly type: "check" }
  | { readonly type: "apply"; readonly revision: string }
  | { readonly type: "rollback" };

export function DesktopUiUpdateSettingsRow() {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (
    typeof bridge?.getUiUpdateState !== "function" ||
    typeof bridge.checkForUiUpdate !== "function" ||
    typeof bridge.applyUiUpdate !== "function" ||
    typeof bridge.rollbackUiUpdate !== "function"
  )
    return null;

  return (
    <InterfaceUpdateControls
      getUiUpdateState={bridge.getUiUpdateState}
      checkForUiUpdate={bridge.checkForUiUpdate}
      applyUiUpdate={bridge.applyUiUpdate}
      rollbackUiUpdate={bridge.rollbackUiUpdate}
    />
  );
}

function InterfaceUpdateControls({
  getUiUpdateState,
  checkForUiUpdate,
  applyUiUpdate,
  rollbackUiUpdate,
}: UiUpdateBridge) {
  const gt = useGT();
  const [state, setState] = useState<DesktopUiUpdateState | null>(null);
  const [action, setAction] = useState<UpdateAction["type"] | null>(null);
  const [requestFailed, setRequestFailed] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the native updater's state when this panel opens.
  useEffect(() => {
    let active = true;
    void getUiUpdateState().then(
      (next) => {
        if (active) setState(next);
      },
      () => {
        if (active) setRequestFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [getUiUpdateState]);

  const run = async (request: UpdateAction) => {
    if (action !== null) return;
    setAction(request.type);
    setRequestFailed(false);
    try {
      const next = await (request.type === "apply"
        ? applyUiUpdate(request.revision)
        : request.type === "rollback"
          ? rollbackUiUpdate()
          : checkForUiUpdate());
      setState(next);
      if (
        next.problem === null &&
        (request.type === "apply"
          ? next.current?.revision === request.revision
          : request.type === "rollback" && next.current?.revision !== state?.current?.revision)
      )
        window.location.reload();
    } catch {
      setRequestFailed(true);
    } finally {
      setAction(null);
    }
  };

  const loading = state === null && !requestFailed;
  const available = state?.status === "available" ? state.available : null;
  const current = state?.current;
  const previous = state?.previous;
  const unsupported = state?.status === "unsupported";
  const canRestore = Boolean(current || previous);
  const problems = {
    network: gt("Could not reach the interface update service."),
    invalid: gt("The interface update could not be verified for this desktop version."),
    write: gt("Could not save the interface update on this device."),
  };
  const notices = {
    unsupported: gt("Interface updates are unavailable in this desktop build."),
    "up-to-date": gt("No compatible interface update was found."),
  };
  let status: string | null = null;
  if (requestFailed) {
    status = gt("Could not contact the desktop interface updater.");
  } else if (action === null) {
    if (state?.problem) status = problems[state.problem];
    else if (state?.status === "unsupported" || state?.status === "up-to-date") {
      status = notices[state.status];
    } else if (available) {
      status = gt("Interface revision {revision} is available.", {
        revision: available.revision,
      });
    }
  }

  return (
    <SettingsRow
      devicePreference
      title={gt("Interface updates")}
      description={
        <span className="block space-y-1">
          <span className="block">
            {gt("Updates the interface on this device and reloads this window.")}
          </span>
          {state ? (
            <span className="block break-words">
              {current
                ? gt("Installed interface revision {revision}", {
                    revision: current.revision,
                  })
                : gt("Using the bundled interface.")}
            </span>
          ) : null}
        </span>
      }
      status={
        status ? (
          <span role="status" className="break-words">
            {status}
          </span>
        ) : null
      }
      control={
        <div className="flex flex-wrap gap-2">
          {!unsupported ? (
            <Button
              variant="outline"
              size="sm"
              disabled={loading || action !== null}
              onClick={() => void run({ type: "check" })}
            >
              {action === "check" ? gt("Checking…") : gt("Check for interface updates")}
            </Button>
          ) : null}
          {available ? (
            <Button
              size="sm"
              disabled={action !== null}
              onClick={() => void run({ type: "apply", revision: available.revision })}
            >
              {action === "apply" ? gt("Applying interface update…") : gt("Apply and reload")}
            </Button>
          ) : null}
          {canRestore ? (
            <Button
              variant="outline"
              size="sm"
              disabled={action !== null}
              onClick={() => void run({ type: "rollback" })}
            >
              {action === "rollback"
                ? gt("Restoring interface…")
                : previous
                  ? gt("Restore previous interface")
                  : gt("Restore bundled interface")}
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

import type { ComponentPropsWithoutRef } from "react";

import xplatformLogo from "./xplatform-mark.svg";

export function XPlatformMark(props: Omit<ComponentPropsWithoutRef<"img">, "src" | "alt">) {
  return <img {...props} src={xplatformLogo} alt="" />;
}

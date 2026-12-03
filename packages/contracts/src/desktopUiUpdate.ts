import * as Schema from "effect/Schema";

export const DESKTOP_UI_UPDATE_ARCHIVE_MAX_BYTES = 90 * 1024 * 1024;

export const DesktopUiUpdateRevisionSchema = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{40}$/),
);

export const DesktopUiUpdateManifestSchema = Schema.Struct({
  runtimeVersion: Schema.String.check(
    Schema.isPattern(/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/),
  ),
  revision: DesktopUiUpdateRevisionSchema,
  sequence: Schema.Int.check(Schema.isGreaterThan(0)),
  publishedAt: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  bytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: DESKTOP_UI_UPDATE_ARCHIVE_MAX_BYTES }),
  ),
});
export type DesktopUiUpdateManifest = typeof DesktopUiUpdateManifestSchema.Type;

export const DesktopUiUpdateStateSchema = Schema.Struct({
  status: Schema.Literals([
    "unsupported",
    "idle",
    "checking",
    "up-to-date",
    "available",
    "applying",
    "error",
  ]),
  current: Schema.NullOr(DesktopUiUpdateManifestSchema),
  available: Schema.NullOr(DesktopUiUpdateManifestSchema),
  previous: Schema.NullOr(DesktopUiUpdateManifestSchema),
  problem: Schema.NullOr(Schema.Literals(["network", "invalid", "write"])),
});
export type DesktopUiUpdateState = typeof DesktopUiUpdateStateSchema.Type;

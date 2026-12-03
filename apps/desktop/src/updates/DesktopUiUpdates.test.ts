// @effect-diagnostics nodeBuiltinImport:off - Tests exercise real cache ownership and atomic rename behavior.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import type { DesktopUiUpdateManifest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { make } from "./DesktopUiUpdates.ts";

const runtimeVersion = "1.2.0";
const feed = `https://raw.githubusercontent.com/chinesex/AgentMonitorOverlay/xplatform-ui-updates/${runtimeVersion}`;

function archive(label: string, extra?: { readonly name: string; readonly mode?: number }) {
  const entries = [
    { name: "index.html", content: label, mode: 0o100644 },
    { name: `assets/${label}.js`, content: `${label} asset`, mode: 0o100644 },
    ...(extra === undefined
      ? []
      : [{ name: extra.name, content: "unexpected", mode: extra.mode ?? 0o100644 }]),
  ];
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const content = Buffer.from(entry.content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(NodeZlib.crc32(content), 14);
    header.writeUInt32LE(content.length, 18);
    header.writeUInt32LE(content.length, 22);
    header.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(0x0314, 4);
    header.copy(record, 6, 4, 30);
    record.writeUInt32LE(entry.mode * 65536, 38);
    record.writeUInt32LE(offset, 42);
    local.push(header, name, content);
    central.push(record, name);
    offset += header.length + name.length + content.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(
    central.reduce((total, part) => total + part.length, 0),
    12,
  );
  end.writeUInt32LE(offset, 16);
  return Uint8Array.from(Buffer.concat([...local, ...central, end]));
}

function release(sequence: number, bytes = archive(`revision-${sequence}`)) {
  return {
    bytes,
    manifest: {
      runtimeVersion,
      revision: sequence.toString(16).padStart(40, "0"),
      sequence,
      publishedAt: "2026-12-03T16:00:00.000Z",
      bytes: bytes.byteLength,
      sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
    } satisfies DesktopUiUpdateManifest,
  };
}

async function fixture() {
  const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "xp-ui-test-"));
  let offered: ReturnType<typeof release> | null = release(1);
  let artifactOverride: Uint8Array<ArrayBuffer> | undefined;
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    urls.push(url);
    expect(init?.redirect).toBe("error");
    if (url === `${feed}/manifest.json`) {
      return offered === null
        ? new Response(null, { status: 404 })
        : Response.json(offered.manifest);
    }
    if (offered !== null && url === `${feed}/renderer-${offered.manifest.sha256}.zip`) {
      return new Response(artifactOverride ?? offered.bytes);
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  return {
    stateDir,
    urls,
    offer(next: ReturnType<typeof release> | null) {
      offered = next;
    },
    overrideArtifact(bytes: Uint8Array<ArrayBuffer>) {
      artifactOverride = bytes;
    },
    start(
      options: {
        readonly runtimeVersion?: string;
        readonly enabled?: boolean;
        readonly loadCache?: boolean;
        readonly fs?: typeof NodeFSP;
      } = {},
    ) {
      return make({ stateDir, runtimeVersion, enabled: true, fetch, ...options });
    },
  };
}

const acquireFixture = Effect.acquireRelease(Effect.promise(fixture), ({ stateDir }) =>
  Effect.promise(() => NodeFSP.rm(stateDir, { recursive: true })),
);

describe("DesktopUiUpdates", () => {
  it.effect("installs verified compatible assets and restores prior assets after reopening", () =>
    Effect.gen(function* () {
      const f = yield* acquireFixture;
      const first = release(1);
      const second = release(2);
      const updates = yield* f.start();
      expect(yield* updates.getAssetDirectories).toEqual([]);
      expect(yield* updates.check).toMatchObject({
        status: "available",
        available: first.manifest,
      });
      expect(yield* updates.apply(first.manifest.revision)).toMatchObject({
        current: first.manifest,
      });
      f.offer(second);
      yield* updates.check;
      yield* updates.apply(second.manifest.revision);
      const reopened = yield* f.start();
      const [current, previous] = yield* reopened.getAssetDirectories;
      expect(
        yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(current!, "index.html"), "utf8"),
        ),
      ).toBe("revision-2");
      expect(
        yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(previous!, "index.html"), "utf8"),
        ),
      ).toBe("revision-1");
      expect(yield* reopened.rollback).toMatchObject({
        current: first.manifest,
        previous: null,
      });
      expect(yield* reopened.getAssetDirectories).toEqual([previous]);
      expect(yield* reopened.check).toMatchObject({
        status: "up-to-date",
        available: null,
      });
      expect(yield* reopened.rollback).toMatchObject({
        current: null,
        previous: null,
      });
      expect(yield* reopened.getAssetDirectories).toEqual([]);
    }),
  );

  it.effect("requires the reviewed revision before downloading an artifact", () =>
    Effect.gen(function* () {
      const f = yield* acquireFixture;
      const updates = yield* f.start();
      yield* updates.check;
      expect(yield* updates.apply(release(2).manifest.revision)).toMatchObject({
        problem: "invalid",
        current: null,
      });
      expect(f.urls).toEqual([`${feed}/manifest.json`]);
    }),
  );

  it.effect("preserves the active renderer when downloaded bytes fail the manifest digest", () =>
    Effect.gen(function* () {
      const f = yield* acquireFixture;
      const first = release(1);
      const second = release(2);
      const updates = yield* f.start();
      yield* updates.check;
      yield* updates.apply(first.manifest.revision);
      f.offer(second);
      yield* updates.check;
      f.overrideArtifact(Uint8Array.from(second.bytes, (byte) => byte ^ 1));
      expect(yield* updates.apply(second.manifest.revision)).toMatchObject({
        problem: "invalid",
        current: first.manifest,
      });
      expect(yield* (yield* f.start()).getState).toMatchObject({
        current: first.manifest,
      });
    }),
  );

  it.effect.each([
    { name: "../escape.html" },
    { name: "ASSETS/REVISION-1.JS" },
    { name: "assets/link", mode: 0o120777 },
  ])("rejects a matching-digest archive with unsafe entry $name", (entry) =>
    Effect.gen(function* () {
      const f = yield* acquireFixture;
      const unsafe = release(1, archive("revision-1", entry));
      f.offer(unsafe);
      const updates = yield* f.start();
      yield* updates.check;
      expect(yield* updates.apply(unsafe.manifest.revision)).toMatchObject({
        problem: "invalid",
        current: null,
      });
      expect(yield* updates.getAssetDirectories).toEqual([]);
    }),
  );

  it.effect("falls back from a modified script without reactivating an older offer", () =>
    Effect.gen(function* () {
      const f = yield* acquireFixture;
      const first = release(1);
      const second = release(2);
      const updates = yield* f.start();
      yield* updates.check;
      yield* updates.apply(first.manifest.revision);
      f.offer(second);
      yield* updates.check;
      yield* updates.apply(second.manifest.revision);
      const [current, previous] = yield* updates.getAssetDirectories;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(current!, "assets", "revision-2.js"), "revision-2 Asset"),
      );
      const reopened = yield* f.start();
      expect(yield* reopened.getState).toMatchObject({
        current: first.manifest,
        previous: null,
      });
      expect(yield* reopened.getAssetDirectories).toEqual([previous]);
      expect(yield* reopened.check).toMatchObject({
        status: "up-to-date",
        available: null,
      });
      expect(yield* reopened.resetToBundled).toMatchObject({
        current: null,
        previous: null,
      });
      const incompatible = yield* f.start({ runtimeVersion: "1.3.0" });
      expect(yield* incompatible.getAssetDirectories).toEqual([]);
    }),
  );

  it.effect("rejects symlinked cache assets after reopening", () =>
    Effect.gen(function* () {
      const f = yield* acquireFixture;
      const first = release(1);
      const updates = yield* f.start();
      yield* updates.check;
      yield* updates.apply(first.manifest.revision);
      const [current] = yield* updates.getAssetDirectories;
      yield* Effect.promise(async () => {
        const assets = NodePath.join(current!, "assets");
        const outside = NodePath.join(f.stateDir, "outside");
        await NodeFSP.rename(assets, outside);
        await NodeFSP.symlink(outside, assets, "junction");
      });
      const reopened = yield* f.start();
      expect(yield* reopened.getAssetDirectories).toEqual([]);
      expect(yield* reopened.getState).toMatchObject({ current: null });
    }),
  );

  it.effect("keeps the previous committed renderer when pointer publication fails", () =>
    Effect.gen(function* () {
      const f = yield* acquireFixture;
      const first = release(1);
      const second = release(2);
      const updates = yield* f.start();
      yield* updates.check;
      yield* updates.apply(first.manifest.revision);
      f.offer(second);
      const failing = yield* f.start({
        fs: {
          ...NodeFSP,
          rename(from, to) {
            return NodePath.basename(String(to)) === "state.json"
              ? Promise.reject(new Error("simulated pointer rename failure"))
              : NodeFSP.rename(from, to);
          },
        },
      });
      yield* failing.check;
      expect(yield* failing.apply(second.manifest.revision)).toMatchObject({
        current: first.manifest,
        problem: "write",
      });
      const reopened = yield* f.start();
      expect(yield* reopened.getState).toMatchObject({ current: first.manifest });
      yield* reopened.check;
      expect(yield* reopened.apply(second.manifest.revision)).toMatchObject({
        current: second.manifest,
      });
    }),
  );

  it.effect(
    "does not access the feed in development and treats an absent manifest as no update",
    () =>
      Effect.gen(function* () {
        const f = yield* acquireFixture;
        const disabled = yield* f.start({ loadCache: false });
        expect(yield* disabled.check).toMatchObject({ status: "unsupported" });
        expect(f.urls).toEqual([]);
        f.offer(null);
        expect(yield* (yield* f.start()).check).toMatchObject({
          status: "up-to-date",
        });
      }),
  );
});

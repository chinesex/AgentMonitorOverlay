// @effect-diagnostics nodeBuiltinImport:off - Verifying cache ownership and symlinks needs lstat and streaming file hashes.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { ARCHIVE_MAX_ENTRIES, boundedZip } from "@t3tools/client-runtime/zip/bounded-zip";
import {
  DESKTOP_UI_UPDATE_ARCHIVE_MAX_BYTES,
  DesktopUiUpdateManifestSchema,
  type DesktopUiUpdateState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { DesktopEnvironment } from "../app/DesktopEnvironment.ts";
import { DesktopUpdatePolicy } from "./DesktopUpdatePolicy.ts";

const FEED = "https://raw.githubusercontent.com/chinesex/AgentMonitorOverlay/xplatform-ui-updates";
const RUNTIME_VERSION = /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MANIFEST_LIMIT = 16 * 1024;
const INDEX_LIMIT = 256 * 1024;
const INVENTORY_LIMIT = 1024 * 1024;
const ARCHIVE_ENTRY_LIMIT = 40 * 1024 * 1024;
const ARCHIVE_TOTAL_LIMIT = 240 * 1024 * 1024;
const PATH_COMPONENT = /^[a-zA-Z0-9_@+().-]{1,128}$/;
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const text = new TextDecoder("utf-8", { fatal: true });
const CachedRendererSchema = Schema.Struct({
  manifest: DesktopUiUpdateManifestSchema,
  inventorySha256: Schema.String.check(Schema.isPattern(DIGEST)),
});
const InventorySchema = Schema.Array(
  Schema.Tuple([
    Schema.String,
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: ARCHIVE_ENTRY_LIMIT })),
    Schema.String.check(Schema.isPattern(DIGEST)),
  ]),
);
const CachePointerSchema = Schema.Struct({
  watermark: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  current: Schema.NullOr(CachedRendererSchema),
  previous: Schema.NullOr(CachedRendererSchema),
});
type CachedRenderer = typeof CachedRendererSchema.Type;
type CachePointer = typeof CachePointerSchema.Type;
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(DesktopUiUpdateManifestSchema),
);
const decodePointer = Schema.decodeUnknownSync(Schema.fromJsonString(CachePointerSchema));
const InventoryJson = Schema.fromJsonString(InventorySchema);
const decodeInventory = Schema.decodeUnknownSync(InventoryJson);
const encodeInventory = Schema.encodeSync(InventoryJson);

export class DesktopUiUpdates extends Context.Service<
  DesktopUiUpdates,
  {
    readonly getState: Effect.Effect<DesktopUiUpdateState>;
    readonly check: Effect.Effect<DesktopUiUpdateState>;
    readonly apply: (expectedRevision: string) => Effect.Effect<DesktopUiUpdateState>;
    readonly rollback: Effect.Effect<DesktopUiUpdateState>;
    readonly resetToBundled: Effect.Effect<DesktopUiUpdateState>;
    readonly getAssetDirectories: Effect.Effect<readonly string[]>;
  }
>()("@t3tools/desktop/updates/DesktopUiUpdates") {}

class UpdateProblem extends Schema.TaggedError<UpdateProblem, { readonly brand: unique symbol }>()(
  "DesktopUiUpdateProblem",
  { problem: Schema.Literals(["network", "invalid", "write"]) },
) {}
const isUpdateProblem = Schema.is(UpdateProblem);

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const digest = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

function pathParts(name: string): readonly string[] {
  const parts = name.split("/");
  if (
    name.length > 240 ||
    parts.length > 12 ||
    parts.some(
      (part) => !PATH_COMPONENT.test(part) || part.endsWith(".") || WINDOWS_DEVICE_NAME.test(part),
    )
  )
    throw new UpdateProblem({ problem: "invalid" });
  return parts;
}

async function readNetworkBytes(input: {
  readonly fetch: typeof globalThis.fetch;
  readonly url: string;
  readonly limit: number;
  readonly manifest: boolean;
  readonly signal: AbortSignal;
}): Promise<Uint8Array<ArrayBuffer> | null> {
  const signal = AbortSignal.any([
    input.signal,
    AbortSignal.timeout(input.manifest ? 15_000 : 120_000),
  ]);
  const response = await input.fetch(input.url, {
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal,
  });
  if (response.redirected || (response.url !== "" && response.url !== input.url)) {
    await response.body?.cancel();
    throw new UpdateProblem({ problem: "invalid" });
  }
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    if (input.manifest && response.status === 404) return null;
    throw new UpdateProblem({ problem: "network" });
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(input.limit);
  let offset = 0;
  try {
    if (Number(response.headers.get("content-length")) > input.limit)
      throw new UpdateProblem({ problem: "invalid" });
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return offset === bytes.length ? bytes : bytes.slice(0, offset);
      if (chunk.value.byteLength > bytes.length - offset)
        throw new UpdateProblem({ problem: "invalid" });
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function inspectArchive(bytes: Uint8Array<ArrayBuffer>): ReadonlyMap<string, boolean> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.byteLength - 22;
  // The publishing format is single-disk ZIP with no ZIP64 records or archive comment.
  if (
    end < 0 ||
    view.getUint32(end, true) !== 0x06054b50 ||
    view.getUint32(end + 4, true) !== 0 ||
    view.getUint16(end + 20, true) !== 0
  ) {
    throw new UpdateProblem({ problem: "invalid" });
  }
  const count = view.getUint16(end + 10, true);
  const start = view.getUint32(end + 16, true);
  if (
    count === 0 ||
    count > ARCHIVE_MAX_ENTRIES ||
    view.getUint16(end + 8, true) !== count ||
    start > end ||
    start + view.getUint32(end + 12, true) !== end
  ) {
    throw new UpdateProblem({ problem: "invalid" });
  }
  // Match raw names before JSZip can normalize traversal or collapse duplicate entries.
  const paths = new Map<string, { readonly name: string; readonly directory: boolean }>();
  const entries = new Map<string, boolean>();
  let offset = start;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50)
      throw new UpdateProblem({ problem: "invalid" });
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const nameEnd = offset + 46 + nameLength;
    if (
      nameLength === 0 ||
      nameLength > 240 ||
      nameEnd + extraLength + commentLength > end ||
      localOffset + 30 + nameLength > start ||
      view.getUint32(localOffset, true) !== 0x04034b50 ||
      view.getUint16(localOffset + 26, true) !== nameLength ||
      view.getUint16(offset + 34, true) !== 0
    ) {
      throw new UpdateProblem({ problem: "invalid" });
    }
    const rawName = bytes.subarray(offset + 46, nameEnd);
    if (rawName.some((byte, index) => byte !== bytes[localOffset + 30 + index]))
      throw new UpdateProblem({ problem: "invalid" });
    const name = text.decode(rawName);
    const directory = name.endsWith("/");
    const attributes = view.getUint32(offset + 38, true);
    const unixType = (attributes >>> 16) & 0o170000;
    if (
      (attributes & 0x08) !== 0 ||
      (!directory && (attributes & 0x10) !== 0) ||
      (unixType !== 0 && unixType !== (directory ? 0o040000 : 0o100000)) ||
      entries.has(name)
    ) {
      throw new UpdateProblem({ problem: "invalid" });
    }
    entries.set(name, directory);
    const parts = pathParts(name.replace(/\/$/, ""));
    let relativePath = "";
    for (const [part, component] of parts.entries()) {
      relativePath = relativePath ? `${relativePath}/${component}` : component;
      const key = relativePath.toLowerCase();
      const isDirectory = part < parts.length - 1 || directory;
      const existing = paths.get(key);
      if (
        existing !== undefined &&
        (existing.name !== relativePath || existing.directory !== isDirectory)
      ) {
        throw new UpdateProblem({ problem: "invalid" });
      }
      paths.set(key, { name: relativePath, directory: isDirectory });
    }
    offset = nameEnd + extraLength + commentLength;
  }
  if (
    offset !== end ||
    entries.get("index.html") !== false ||
    ![...entries].some(([name, directory]) => !directory && name.startsWith("assets/"))
  ) {
    throw new UpdateProblem({ problem: "invalid" });
  }
  return entries;
}

async function unpackRenderer(bytes: Uint8Array<ArrayBuffer>) {
  const entries = inspectArchive(bytes);
  const files = await boundedZip(bytes.buffer, ARCHIVE_ENTRY_LIMIT, {
    archiveLimit: DESKTOP_UI_UPDATE_ARCHIVE_MAX_BYTES,
    totalLimit: ARCHIVE_TOTAL_LIMIT,
    xmlLimit: ARCHIVE_ENTRY_LIMIT,
  });
  const indexSize = files.get("index.html")?.bytes.byteLength ?? 0;
  if (
    files.size !== entries.size ||
    [...files].some(([name, file]) => entries.get(name) !== file.directory) ||
    indexSize < 1 ||
    indexSize > INDEX_LIMIT
  )
    throw new UpdateProblem({ problem: "invalid" });
  return files;
}

const emptyPointer: CachePointer = { watermark: 0, current: null, previous: null };

export const make = Effect.fn("desktop.ui-updates.make")(function* (input: {
  readonly stateDir: string;
  readonly runtimeVersion: string;
  readonly enabled: boolean;
  readonly loadCache?: boolean;
  readonly fetch?: typeof globalThis.fetch;
  readonly fs?: typeof NodeFSP;
}): Effect.fn.Return<DesktopUiUpdates["Service"]> {
  const platform = yield* HostProcess.Platform;
  const uid = NodeProcess.geteuid?.();
  const isPrivate = (stat: { readonly mode: number; readonly uid: number }) =>
    platform === "win32" || (stat.uid === uid && (stat.mode & 0o022) === 0);
  const fs = input.fs ?? NodeFSP;
  const fetch = input.fetch ?? globalThis.fetch;
  const { runtimeVersion } = input;
  const compatible = RUNTIME_VERSION.test(runtimeVersion) && input.loadCache !== false;
  const enabled = compatible && input.enabled;
  const cacheParent = NodePath.join(input.stateDir, "renderer-updates");
  const cacheDir = NodePath.join(cacheParent, runtimeVersion);
  const pointerPath = NodePath.join(cacheDir, "state.json");
  const feed = `${FEED}/${runtimeVersion}`;
  const rendererRoot = (sha256: string) => NodePath.join(cacheDir, `renderer-${sha256}`);
  const assetDir = (canonicalCacheDir: string, cached: CachedRenderer) =>
    NodePath.join(canonicalCacheDir, `renderer-${cached.manifest.sha256}`, "dist");
  const initialStatus = enabled ? "idle" : "unsupported";
  const pointer = yield* Ref.make(emptyPointer);
  // The protocol can anchor path checks here without following a changed parent link.
  let pinnedCacheDir: string | null = null;
  const state = yield* Ref.make<DesktopUiUpdateState>({
    status: initialStatus,
    current: null,
    available: null,
    previous: null,
    problem: null,
  });
  const mutex = yield* Semaphore.make(1);

  const readCacheDirectory = async (directory: string) => {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || !isPrivate(stat)) throw new UpdateProblem({ problem: "write" });
  };
  const resolveCacheDirectory = async () => {
    await readCacheDirectory(cacheParent);
    await readCacheDirectory(cacheDir);
    const resolved = await fs.realpath(cacheDir);
    if (pinnedCacheDir !== null && resolved !== pinnedCacheDir)
      throw new UpdateProblem({ problem: "write" });
    return resolved;
  };
  const prepareCache = async () => {
    await fs.mkdir(input.stateDir, { recursive: true });
    for (const directory of [cacheParent, cacheDir]) {
      try {
        await fs.mkdir(directory, { mode: 0o700 });
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        await readCacheDirectory(directory);
      }
    }
    return await resolveCacheDirectory();
  };

  const validateCache = async (cached: CachedRenderer | null, watermark: number) => {
    if (
      cached === null ||
      cached.manifest.runtimeVersion !== runtimeVersion ||
      cached.manifest.sequence > watermark
    )
      return null;
    try {
      const canonicalCacheDir = await resolveCacheDirectory();
      const dir = assetDir(canonicalCacheDir, cached);
      await readCacheDirectory(NodePath.dirname(dir));
      const inventoryPath = NodePath.join(NodePath.dirname(dir), "inventory.json");
      const stat = await fs.lstat(inventoryPath);
      if (!stat.isFile() || !isPrivate(stat) || stat.size > INVENTORY_LIMIT) return null;
      const encoded = await fs.readFile(inventoryPath);
      if (digest(encoded) !== cached.inventorySha256) return null;
      const inventory = decodeInventory(text.decode(encoded));
      if (inventory.length === 0 || inventory.length > ARCHIVE_MAX_ENTRIES) return null;

      const expected = new Set<string>();
      for (const [name] of inventory) {
        const parts = pathParts(name);
        if (expected.has(name)) return null;
        expected.add(name);
        for (let depth = 1; depth < parts.length; depth++)
          expected.add(parts.slice(0, depth).join("/") + "/");
      }
      // Reject leftover, substituted and untracked paths as well as missing files.
      const checkPaths = async (directory: string, prefix: string): Promise<boolean> => {
        await readCacheDirectory(directory);
        for await (const entry of await fs.opendir(directory)) {
          const name = `${prefix}${entry.name}`;
          if (entry.isDirectory() && expected.delete(`${name}/`)) {
            if (!(await checkPaths(NodePath.join(directory, entry.name), `${name}/`))) return false;
          } else if (!entry.isFile() || !expected.delete(name)) {
            return false;
          }
        }
        return true;
      };
      if (!(await checkPaths(dir, "")) || expected.size > 0) return null;
      for (let i = 0; i < inventory.length; i += 24) {
        const verified = await Promise.all(
          inventory.slice(i, i + 24).map(async ([name, size, sha256]) => {
            const file = NodePath.join(dir, name);
            const info = await fs.lstat(file);
            if (!info.isFile() || !isPrivate(info) || info.size !== size) return false;
            const hash = NodeCrypto.createHash("sha256");
            const handle = await fs.open(file, "r");
            try {
              for await (const chunk of handle.createReadStream({ autoClose: false }))
                hash.update(chunk);
              return hash.digest("hex") === sha256;
            } finally {
              await handle.close();
            }
          }),
        );
        if (verified.includes(false)) return null;
      }
      return cached;
    } catch {
      return null;
    }
  };

  const storePointer = async (value: CachePointer) => {
    const canonicalCacheDir = await prepareCache();
    const temporary = await fs.mkdtemp(NodePath.join(cacheDir, ".pointer-"));
    try {
      const pending = NodePath.join(temporary, "state.json");
      const handle = await fs.open(pending, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(value));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(pending, pointerPath);
      pinnedCacheDir = canonicalCacheDir;
    } finally {
      await fs.rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const pruneUnreferenced = async (value: CachePointer) => {
    const canonicalCacheDir = await resolveCacheDirectory();
    const keep = new Set([value.current?.manifest.sha256, value.previous?.manifest.sha256]);
    for await (const entry of await fs.opendir(canonicalCacheDir)) {
      const match = /^renderer-([a-f0-9]{64})$/.exec(entry.name);
      if (!entry.isDirectory() || match === null || keep.has(match[1])) continue;
      const target = NodePath.join(canonicalCacheDir, entry.name);
      await readCacheDirectory(target);
      const inventory = await fs.lstat(NodePath.join(target, "inventory.json")).catch(() => null);
      // Leave unrecognized files and partially written trees alone.
      if (inventory?.isFile() && isPrivate(inventory))
        await fs.rm(target, { recursive: true, force: true });
    }
  };

  const writeTask = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: () => new UpdateProblem({ problem: "write" }) });
  const invalidTask = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: () => new UpdateProblem({ problem: "invalid" }) });
  const networkTask = (request: Omit<Parameters<typeof readNetworkBytes>[0], "signal" | "fetch">) =>
    Effect.tryPromise({
      try: (signal) => readNetworkBytes({ ...request, fetch, signal }),
      catch: (error) =>
        isUpdateProblem(error) ? error : new UpdateProblem({ problem: "network" }),
    });
  const updateState = (patch: Partial<DesktopUiUpdateState>) =>
    Ref.updateAndGet(state, (snapshot) => ({ ...snapshot, ...patch }));
  const showPointer = (value: CachePointer) =>
    updateState({
      current: value.current?.manifest ?? null,
      previous: value.previous?.manifest ?? null,
    });
  const showProblem = (error: UpdateProblem) =>
    updateState({ status: "error", problem: error.problem });
  const initialize = yield* Effect.cached(
    Effect.gen(function* () {
      if (!compatible) return;
      const loaded = yield* writeTask(async () => {
        pinnedCacheDir = await resolveCacheDirectory();
        const stat = await fs.lstat(pointerPath);
        if (!stat.isFile() || !isPrivate(stat) || stat.size > MANIFEST_LIMIT) return emptyPointer;
        return decodePointer(await fs.readFile(pointerPath, "utf8"));
      }).pipe(Effect.orElseSucceed(() => emptyPointer));
      const recovered = yield* Effect.promise(async (): Promise<CachePointer> => {
        const [current, previous] = await Promise.all([
          validateCache(loaded.current, loaded.watermark),
          validateCache(loaded.previous, loaded.watermark),
        ]);
        return {
          watermark: loaded.watermark,
          current: current ?? previous,
          previous: current === null ? null : previous,
        };
      });
      yield* Ref.set(pointer, recovered);
      yield* showPointer(recovered);
      if (loaded.current !== recovered.current || loaded.previous !== recovered.previous) {
        yield* writeTask(() => storePointer(recovered)).pipe(Effect.catch(showProblem));
      }
      if (loaded !== emptyPointer) {
        yield* writeTask(() => pruneUnreferenced(loaded)).pipe(Effect.ignore);
      }
    }),
  );

  const install = async (
    renderer: CachedRenderer,
    files: Awaited<ReturnType<typeof unpackRenderer>>,
    inventory: string,
  ) => {
    await prepareCache();
    const target = rendererRoot(renderer.manifest.sha256);
    if (await validateCache(renderer, renderer.manifest.sequence)) return;
    const staging = await fs.mkdtemp(NodePath.join(cacheDir, ".stage-"));
    try {
      const dist = NodePath.join(staging, "dist");
      for (const [name, entry] of files) {
        if (entry.directory) continue;
        const output = NodePath.join(dist, name);
        await fs.mkdir(NodePath.dirname(output), { recursive: true, mode: 0o700 });
        await fs.writeFile(output, entry.bytes, { flag: "wx", mode: 0o600 });
      }
      await fs.writeFile(NodePath.join(staging, "inventory.json"), inventory, {
        flag: "wx",
        mode: 0o600,
      });
      try {
        await fs.lstat(target);
        // Nothing outside this immutable content address is replaced on retry.
        await fs.rm(target, { recursive: true, force: true });
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
      await fs.rename(staging, target);
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const commit = Effect.fn("desktop.ui-updates.commit")(function* (
    value: CachePointer,
    patch: Partial<DesktopUiUpdateState>,
  ) {
    yield* writeTask(() => storePointer(value));
    yield* Ref.set(pointer, value);
    yield* showPointer(value);
    return yield* updateState(patch);
  }, Effect.uninterruptible);

  const check = Effect.gen(function* () {
    yield* initialize;
    if (!enabled) return yield* Ref.get(state);
    yield* updateState({ status: "checking", problem: null, available: null });
    const bytes = yield* networkTask({
      url: `${feed}/manifest.json`,
      limit: MANIFEST_LIMIT,
      manifest: true,
    });
    if (bytes === null) return yield* updateState({ status: "up-to-date" });
    const manifest = yield* invalidTask(async () => {
      const value = decodeManifest(text.decode(bytes));
      const date = DateTime.make(value.publishedAt);
      if (
        value.runtimeVersion !== runtimeVersion ||
        Option.isNone(date) ||
        DateTime.formatIso(date.value) !== value.publishedAt
      ) {
        throw new UpdateProblem({ problem: "invalid" });
      }
      return value;
    });
    const { watermark } = yield* Ref.get(pointer);
    return yield* updateState(
      manifest.sequence > watermark
        ? { status: "available", available: manifest }
        : { status: "up-to-date", available: null },
    );
  }).pipe(Effect.catch(showProblem), mutex.withPermits(1));

  const apply = Effect.fn("desktop.ui-updates.apply")(
    function* (expectedRevision: string) {
      yield* initialize;
      const snapshot = yield* Ref.get(state);
      if (!enabled) return snapshot;
      const manifest = snapshot.available;
      if (manifest === null || manifest.revision !== expectedRevision) {
        return snapshot.current?.revision === expectedRevision
          ? snapshot
          : yield* showProblem(new UpdateProblem({ problem: "invalid" }));
      }
      yield* updateState({ status: "applying", problem: null });
      const bytes = yield* networkTask({
        url: `${feed}/renderer-${manifest.sha256}.zip`,
        limit: manifest.bytes,
        manifest: false,
      });
      if (
        bytes === null ||
        bytes.byteLength !== manifest.bytes ||
        digest(bytes) !== manifest.sha256
      ) {
        return yield* showProblem(new UpdateProblem({ problem: "invalid" }));
      }
      const files = yield* invalidTask(() => unpackRenderer(bytes));
      const inventory = encodeInventory(
        [...files].flatMap(([name, entry]) =>
          entry.directory ? [] : [[name, entry.bytes.byteLength, digest(entry.bytes)] as const],
        ),
      );
      const renderer: CachedRenderer = {
        manifest,
        inventorySha256: digest(Buffer.from(inventory, "utf8")),
      };
      yield* writeTask(() => install(renderer, files, inventory));
      const { current, previous } = yield* Ref.get(pointer);
      const updated = yield* commit(
        { watermark: manifest.sequence, current: renderer, previous: current },
        { status: "up-to-date", available: null, problem: null },
      );
      if (
        previous !== null &&
        previous.manifest.sha256 !== renderer.manifest.sha256 &&
        previous.manifest.sha256 !== current?.manifest.sha256
      ) {
        yield* Effect.promise(() =>
          fs
            .rm(rendererRoot(previous.manifest.sha256), { recursive: true, force: true })
            .catch(() => undefined),
        );
      }
      return updated;
    },
    Effect.catch(showProblem),
    mutex.withPermits(1),
  );

  const restore = Effect.fn("desktop.ui-updates.restore")(
    function* (bundled: boolean) {
      yield* initialize;
      const stored = yield* Ref.get(pointer);
      if (stored.current === null) return yield* Ref.get(state);
      const previous = bundled
        ? null
        : yield* Effect.promise(() => validateCache(stored.previous, stored.watermark));
      return yield* commit(
        { ...stored, current: previous, previous: null },
        { status: initialStatus, available: null, problem: null },
      );
    },
    Effect.catch(showProblem),
    mutex.withPermits(1),
  );

  return DesktopUiUpdates.of({
    getState: initialize.pipe(Effect.andThen(Ref.get(state))),
    check,
    apply,
    rollback: restore(false),
    resetToBundled: restore(true),
    getAssetDirectories: initialize.pipe(
      Effect.andThen(Ref.get(pointer)),
      Effect.map(({ current, previous }) => {
        const canonicalCacheDir = pinnedCacheDir;
        return canonicalCacheDir === null
          ? []
          : [
              ...new Set(
                [current, previous].flatMap((cached) =>
                  cached === null ? [] : [assetDir(canonicalCacheDir, cached)],
                ),
              ),
            ];
      }),
    ),
  });
});

export const layer = Layer.effect(
  DesktopUiUpdates,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment;
    const policy = yield* DesktopUpdatePolicy;
    return yield* make({
      stateDir: environment.stateDir,
      runtimeVersion: environment.appVersion,
      enabled: policy.mode !== "off" && policy.feedUrl === undefined,
      loadCache: !environment.isDevelopment,
    });
  }),
);

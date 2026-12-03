import { execFile, execFileSync, spawnSync } from "node:child_process";

// The Host's model and MCP credentials use the current user's system store. The original Windows target name stays the
// same so old AMO model keys still work. Unix helpers receive secrets on stdin. PowerShell receives them in its own
// environment, separate from any agent process; its stdout is UTF-8 even on older Windows consoles.

export interface CredentialReader {
  /** The secret, or null when the entry does not exist. */
  read(credentialId: string): string | null;
  refresh?(): Promise<void> | void;
  statusError?(): string | undefined;
}

/** A reader that can also save and remove entries. */
export interface CredentialStore extends CredentialReader {
  write(credentialId: string, secret: string): void;
  remove(credentialId: string): void;
}

export const CREDENTIAL_TARGET_PREFIX = "AgentMonitorOverlay/model-provider/";

const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const HELPER_TIMEOUT_MS = 4_000;
const READ_RETRY_MS = 10_000;
const WINDOWS_CREDENTIAL_ERROR = "无法访问 Windows 凭据管理器。请确认系统可以运行 PowerShell，并启用了凭据管理器";

export class SystemCredentialError extends Error {}

function checkId(id: string): void {
  if (!ID_PATTERN.test(id)) throw new Error(`invalid credential id: ${id}`);
}

/** Does not require a keyring at startup. Writes use the system store or report how to enable it. */
export function createSystemCredentialStore(platform = process.platform): CredentialStore {
  if (platform === "win32") return new WindowsCredentialReader();
  if (platform === "darwin") return new NativeCredentialStore(macCredential);
  if (platform === "linux") return new NativeCredentialStore(linuxCredential);
  return new NativeCredentialStore(() => { throw new SystemCredentialError("此操作系统没有可用的系统凭据服务"); });
}

type CredentialAction = "read" | "write" | "remove";
type CredentialBackend = (action: CredentialAction, id: string, value?: string) => string | null;

class NativeCredentialStore implements CredentialStore {
  private readonly cache = new Map<string, string | null>();
  private retryReadAt = 0;
  private error: string | undefined;

  constructor(private readonly perform: CredentialBackend) {}

  read(id: string): string | null {
    checkId(id);
    const cached = this.cache.get(id);
    if (cached !== undefined) return cached;
    if (Date.now() < this.retryReadAt) return null;
    try {
      const secret = this.perform("read", id);
      this.cache.set(id, secret);
      this.error = undefined;
      return secret;
    } catch (error) {
      // Settings can ask for many keys at once. Retry later if the store times out or is locked.
      this.retryReadAt = Date.now() + READ_RETRY_MS;
      this.error = error instanceof SystemCredentialError ? error.message : "无法读取系统凭据";
      return null;
    }
  }

  refresh(): void {
    this.cache.clear();
    this.retryReadAt = 0;
  }

  statusError(): string | undefined {
    return this.error;
  }

  write(id: string, secret: string): void {
    checkId(id);
    const value = secret.trim();
    this.perform("write", id, value);
    this.cache.set(id, value || null);
    this.retryReadAt = 0;
    this.error = undefined;
  }

  remove(id: string): void {
    checkId(id);
    this.perform("remove", id);
    this.cache.set(id, null);
    this.retryReadAt = 0;
    this.error = undefined;
  }
}

// security add-generic-password puts the credential in argv, and its interactive mode limits the input line to 4 KiB.
// The built-in osascript bridge calls the Security framework and reads the password bytes from a private stdin pipe.
const MAC_KEYCHAIN_SCRIPT = String.raw`
ObjC.import("Foundation");
ObjC.import("Security");

function run(argv) {
  const [action, service, account] = argv;
  const query = $.NSMutableDictionary.new;
  query.setObjectForKey($.kSecClassGenericPassword, $.kSecClass);
  query.setObjectForKey($(service), $.kSecAttrService);
  query.setObjectForKey($(account), $.kSecAttrAccount);

  if (action === "read") {
    query.setObjectForKey($.NSNumber.numberWithBool(true), $.kSecReturnData);
    const result = Ref();
    const status = $.SecItemCopyMatching(query, result);
    const data = status === 0 ? ObjC.unwrap(result[0].base64EncodedStringWithOptions(0)) : undefined;
    return JSON.stringify({status, data});
  }
  if (action === "remove") return JSON.stringify({status: $.SecItemDelete(query)});

  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const values = $.NSMutableDictionary.new;
  values.setObjectForKey(data, $.kSecValueData);
  let status = $.SecItemUpdate(query, values);
  if (status === -25300) {
    const item = query.mutableCopy;
    item.addEntriesFromDictionary(values);
    status = $.SecItemAdd(item, null);
    if (status === -25299) status = $.SecItemUpdate(query, values);
  }
  return JSON.stringify({status});
}`;

function macCredential(action: CredentialAction, id: string, value?: string): string | null {
  const result = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_KEYCHAIN_SCRIPT, action, CREDENTIAL_TARGET_PREFIX, id], { encoding: "utf8", input: value, timeout: HELPER_TIMEOUT_MS, stdio: ["pipe", "pipe", "ignore"] });
  if (result.status === 0) {
    try {
      const record = JSON.parse(result.stdout) as { status?: number; data?: string };
      if (record.status === 0) return record.data ? Buffer.from(record.data, "base64").toString("utf8").trim() || null : null;
      if (record.status === -25300 && action !== "write") return null;
    } catch {
      // The helper's result is intentionally kept out of diagnostics.
    }
  }
  throw new SystemCredentialError("无法访问 macOS 钥匙串。请解锁钥匙串并确认 XPlatform 可以访问它");
}

function linuxCredential(action: CredentialAction, id: string, value?: string): string | null {
  const attributes = ["service", CREDENTIAL_TARGET_PREFIX, "credential", id];
  const args = action === "write" ? ["store", `--label=XPlatform · ${id}`, ...attributes] : [action === "read" ? "lookup" : "clear", ...attributes];
  const result = spawnSync("/usr/bin/secret-tool", args, { encoding: "utf8", input: value, timeout: HELPER_TIMEOUT_MS, stdio: ["pipe", "pipe", "pipe"] });
  if (result.status === 0) return action === "read" ? result.stdout.trim() || null : null;
  if (result.status === 1 && !result.stderr && action !== "write") return null;
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new SystemCredentialError("Linux 缺少 secret-tool。请安装 libsecret-tools 并启用桌面钥匙串服务");
  throw new SystemCredentialError("无法访问 Linux Secret Service。请启动并解锁桌面钥匙串服务");
}

const POWERSHELL_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "-"];

// The scripts go to PowerShell on stdin (`-Command -`), not as an encoded command (10-28: an antivirus took the encoded
// PowerShell elsewhere in Studio for a trojan). Stdin runs line by line and a here-string or a block over several lines
// breaks there, so each script is one line: the C# type on one line too, the whole in try/catch so that a failure exits
// non-zero. The script holds only ASCII (stdin is read in the console code page) and never a secret.
const CRED_STRUCT = [
  "[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]",
  "public struct CRED { public int Flags; public int Type; public string TargetName; public string Comment;",
  "public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;",
  "public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }",
];

/** A PowerShell single-quoted string. */
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** One line: UTF-8 out, the C# type compiled, then `run`; any error exits 1 with the message on stderr. */
function oneLine(csharp: string[], run: string): string {
  const type = ["using System; using System.Runtime.InteropServices; using System.Text;", ...csharp].join(" ");
  return `try { $ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Add-Type -TypeDefinition ${psQuote(type)}; ${run} } catch { [Console]::Error.WriteLine($_); exit 1 }\n`;
}

function readScript(target: string): string {
  return oneLine(
    [
      "public static class AmoCred {",
      ...CRED_STRUCT,
      '[DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool CredReadW(string t, int type, int f, out IntPtr c);',
      '[DllImport("advapi32.dll")] public static extern void CredFree(IntPtr c);',
      'public static string Read(string t) { IntPtr p; if (!CredReadW(t, 1, 0, out p)) { if (Marshal.GetLastWin32Error() == 1168) return ""; throw new Exception("CredRead failed"); }',
      "var c = (CRED)Marshal.PtrToStructure(p, typeof(CRED));",
      "var b = new byte[c.CredentialBlobSize]; Marshal.Copy(c.CredentialBlob, b, 0, b.Length);",
      "CredFree(p); return Encoding.UTF8.GetString(b); }",
      "}",
    ],
    `[Console]::Out.Write([AmoCred]::Read(${psQuote(target)}))`,
  );
}

// Every entry under the prefix at once (one C# compile instead of one per key): "<id>\t<base64 of the blob>" lines.
function enumerateScript(prefix: string): string {
  return oneLine(
    [
      "public static class AmoCredE {",
      ...CRED_STRUCT,
      '[DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool CredEnumerateW(string filter, int flags, out int count, out IntPtr creds);',
      '[DllImport("advapi32.dll")] public static extern void CredFree(IntPtr c);',
      "public static string List(string prefix) { int n; IntPtr list; var sb = new StringBuilder();",
      'if (!CredEnumerateW(prefix + "*", 0, out n, out list)) { if (Marshal.GetLastWin32Error() == 1168) return ""; throw new Exception("CredEnumerate failed"); }',
      "for (int i = 0; i < n; i++) {",
      "var c = (CRED)Marshal.PtrToStructure(Marshal.ReadIntPtr(list, i * IntPtr.Size), typeof(CRED));",
      "if (c.Type != 1 || c.TargetName == null || !c.TargetName.StartsWith(prefix)) continue;",
      "var b = new byte[c.CredentialBlobSize]; if (b.Length > 0) Marshal.Copy(c.CredentialBlob, b, 0, b.Length);",
      'sb.Append(c.TargetName.Substring(prefix.Length)).Append("\\t").Append(Convert.ToBase64String(b)).Append("\\n"); }',
      "CredFree(list); return sb.ToString(); }",
      "}",
    ],
    `[Console]::Out.Write([AmoCredE]::List(${psQuote(prefix)}))`,
  );
}

/** The child's environment variable that carries a secret being saved: never in the script, never on the command line. */
const SECRET_ENV = "AMO_STUDIO_CREDENTIAL_SECRET";

// Saves the secret from SECRET_ENV as a generic credential (UTF-8 blob, like old AMO's entries), or deletes the entry.
function writeScript(target: string, remove: boolean): string {
  return oneLine(
    [
      "public static class AmoCredW {",
      ...CRED_STRUCT,
      '[DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool CredWriteW(ref CRED c, int f);',
      '[DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool CredDeleteW(string t, int type, int f);',
      "public static void Write(string t, string secret) {",
      "var b = Encoding.UTF8.GetBytes(secret);",
      'var c = new CRED(); c.Type = 1; c.TargetName = t; c.UserName = "amo-studio"; c.Persist = 2;',
      "c.CredentialBlobSize = b.Length; c.CredentialBlob = Marshal.AllocHGlobal(b.Length);",
      'try { Marshal.Copy(b, 0, c.CredentialBlob, b.Length); if (!CredWriteW(ref c, 0)) throw new Exception("CredWrite failed: " + Marshal.GetLastWin32Error()); }',
      "finally { Marshal.FreeHGlobal(c.CredentialBlob); } }",
      'public static void Delete(string t) { if (!CredDeleteW(t, 1, 0) && Marshal.GetLastWin32Error() != 1168) throw new Exception("CredDelete failed"); }',
      "}",
    ],
    remove ? `[AmoCredW]::Delete(${psQuote(target)})` : `[AmoCredW]::Write(${psQuote(target)}, ([string]$env:${SECRET_ENV}).Trim())`,
  );
}

/**
 * Windows Credential Manager. Reads are cached for the life of the process; a write or removal refreshes the cache.
 * `preload()` (the Host awaits it before it serves) reads every entry in one PowerShell run that does not hold up the
 * event loop; after it, reads never start PowerShell (2026-10-20: each read took 0.7–2 s, blocking the Host).
 */
export class WindowsCredentialReader implements CredentialStore {
  private readonly cache = new Map<string, string | null>();
  /** Every entry is in the cache: one that is not there does not exist. */
  private complete = false;
  private generation = 0;
  private error: string | undefined;

  /** `prefix` is for tests, which use their own entries. */
  constructor(private readonly prefix = CREDENTIAL_TARGET_PREFIX) {}

  /**
   * Reads all entries under the prefix at once. Resolves when they are in, or after `waitMs` (a slow machine): the
   * run then finishes in the background, and reads meanwhile go to PowerShell one by one, as before; a failure too.
   */
  async preload(waitMs = 3000): Promise<void> {
    if (process.platform !== "win32") return;
    const generation = this.generation;
    const loaded = new Promise<void>((resolve) => {
      const child = execFile("powershell", POWERSHELL_ARGS, { encoding: "utf8", windowsHide: true, timeout: 20_000 }, (err, stdout) => {
        if (generation === this.generation) {
          if (err) this.error = WINDOWS_CREDENTIAL_ERROR;
          else this.fill(stdout);
        }
        resolve();
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(enumerateScript(this.prefix));
    });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([loaded, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);
  }

  async refresh(): Promise<void> {
    this.generation++;
    this.cache.clear();
    this.complete = false;
    await this.preload();
  }

  statusError(): string | undefined {
    return this.error;
  }

  private fill(out: string): void {
    for (const line of out.split("\n")) {
      const tab = line.indexOf("\t");
      if (tab <= 0) continue;
      const id = line.slice(0, tab);
      if (this.cache.has(id) || !ID_PATTERN.test(id)) continue;
      const secret = Buffer.from(line.slice(tab + 1).trim(), "base64").toString("utf8").trim();
      this.cache.set(id, secret.length ? secret : null);
    }
    this.complete = true;
    this.error = undefined;
  }

  read(credentialId: string): string | null {
    checkId(credentialId);
    if (this.cache.has(credentialId)) return this.cache.get(credentialId)!;
    if (process.platform !== "win32" || this.complete) return null;
    // The script holds only the target name; the secret comes back on stdout.
    try {
      const out = this.powershell(readScript(this.prefix + credentialId)).trim();
      const secret = out.length ? out : null;
      this.cache.set(credentialId, secret);
      this.error = undefined;
      return secret;
    } catch {
      this.error = WINDOWS_CREDENTIAL_ERROR;
      return null;
    }
  }

  write(credentialId: string, secret: string): void {
    checkId(credentialId);
    if (process.platform !== "win32") throw new Error("the Credential Manager is only available on Windows");
    if (Buffer.byteLength(secret.trim(), "utf8") > 2560) throw new SystemCredentialError("该凭证超过 Windows 凭据管理器的 2560 字节上限");
    this.powershell(writeScript(this.prefix + credentialId, false), secret);
    this.cache.set(credentialId, secret.trim());
    this.error = undefined;
  }

  remove(credentialId: string): void {
    checkId(credentialId);
    if (process.platform !== "win32") return;
    this.powershell(writeScript(this.prefix + credentialId, true));
    this.cache.set(credentialId, null);
    this.error = undefined;
  }

  private powershell(script: string, secret?: string): string {
    try {
      return execFileSync("powershell", POWERSHELL_ARGS, {
        encoding: "utf8",
        windowsHide: true,
        input: script,
        timeout: 20_000,
        stdio: ["pipe", "pipe", "ignore"],
        ...(secret === undefined ? {} : { env: { ...process.env, [SECRET_ENV]: secret } }),
      });
    } catch {
      throw new SystemCredentialError(WINDOWS_CREDENTIAL_ERROR);
    }
  }
}

/** Secrets in memory, for tests. */
export class StaticCredentialReader implements CredentialStore {
  constructor(private readonly secrets: Record<string, string>) {}
  read(credentialId: string): string | null {
    return this.secrets[credentialId] ?? null;
  }
  write(credentialId: string, secret: string): void {
    this.secrets[credentialId] = secret.trim();
  }
  remove(credentialId: string): void {
    delete this.secrets[credentialId];
  }
}

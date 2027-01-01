import { basename, join } from "node:path";
import { lstat, readFile, rm } from "node:fs/promises";
import { CredentialVault } from "../connections/credential-vault.mjs";
import type { VmBinding, VmTarget } from "../contracts/vm-hosting.mjs";
import { InputError } from "../requirements/core.mjs";
import { errorField, objectFields } from "../runtime/type-boundary.mjs";
import { atomicJSON, readJSON } from "./service-files.mjs";
import { isValidHostSecret } from "./vm-host-auth.mjs";
import { vmLogin, type VmLogin } from "./vm-ssh.mjs";

const scope = (target: VmTarget) => JSON.stringify(["vm", target.auth, target.host, target.sshPort, target.port, target.fingerprint]);
const pairScope = (bindingId: string, workspaceId: string, target: Pick<VmTarget, "host" | "port">) =>
  JSON.stringify(["vm-pair", bindingId, workspaceId, target.host, target.port]);
const unavailable = () => new InputError("无法访问本机加密登录信息，请检查钥匙串或关闭记住登录信息。");
const pairUnavailable = () => new InputError("无法读取本机保存的节点配对密钥，请重新填入或解绑后重新绑定。");

export class VmLoginStore {
  private vault: CredentialVault;
  private path(reference: string) {
    if (!/^[a-f0-9-]{36}$/.test(reference)) throw unavailable();
    return join(this.dataDir, "vm-login-" + reference + ".json");
  }

  constructor(private dataDir: string, keySource?: () => Promise<Buffer>) {
    // Keep the encrypted envelope outside every agent's files and deployment package.
    this.vault = new CredentialVault({ storage: {
      dataDir,
      readJson: (_scope, file) => readJSON(this.path(basename(file, ".json"))),
      writeJson: (_scope, file, value) => atomicJSON(this.path(basename(file, ".json")), value)
    }, keySource });
  }

  async save(target: VmTarget, login: VmLogin) {
    try { return await this.vault.put(scope(target), { secretValues: login }); }
    catch { throw unavailable(); }
  }
  async load(binding: VmBinding) {
    try {
      const credentials = await this.vault.get(scope(binding), binding.bindingId);
      return vmLogin(binding, credentials.secretValues);
    } catch { throw unavailable(); }
  }
  async remove(reference: string) {
    try { await rm(this.path(reference), { force: true }); }
    catch { throw new InputError("未能清除保存的登录信息，请检查本机工作空间权限。"); }
  }
}

export class VmPairingSecretStore {
  private readonly encrypted: boolean;
  private readonly vault: CredentialVault | null;
  private path(reference: string) {
    if (!/^[a-f0-9-]{36}$/.test(reference)) throw pairUnavailable();
    return join(this.dataDir, "vm-pair-" + reference + ".json");
  }

  constructor(private readonly dataDir: string, keySource?: () => Promise<Buffer>) {
    // Use macOS Keychain + AES-256-GCM on macOS (or when a custom keySource is provided);
    // on Linux/Windows desktops without Keychain, store in a strict 0600 private file outside agent directories.
    this.encrypted = process.platform === "darwin" || Boolean(keySource);
    this.vault = this.encrypted
      ? new CredentialVault({
        storage: {
          dataDir,
          readJson: (_scope, file) => readJSON(this.path(basename(file, ".json"))),
          writeJson: (_scope, file, value) => atomicJSON(this.path(basename(file, ".json")), value),
        },
        keySource,
      })
      : null;
  }

  async save(bindingId: string, workspaceId: string, target: Pick<VmTarget, "host" | "port">, secret: string) {
    if (!isValidHostSecret(secret)) throw new InputError("节点配对密钥格式无效，请核对后重试。");
    const boundScope = pairScope(bindingId, workspaceId, target);
    if (this.vault) {
      try {
        const ref = await this.vault.put(boundScope, { secret });
        await atomicJSON(this.path(bindingId), { version: 1, mode: "vault", ref });
        return;
      } catch { throw pairUnavailable(); }
    }
    await atomicJSON(this.path(bindingId), { version: 1, mode: "file", scope: boundScope, secret });
  }

  async load(binding: VmBinding): Promise<string> {
    const file = this.path(binding.bindingId);
    const boundScope = pairScope(binding.bindingId, binding.workspaceId, binding);
    let info;
    try { info = await lstat(file); }
    catch (error) {
      if (errorField(error, "code") === "ENOENT") throw pairUnavailable();
      throw pairUnavailable();
    }
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 16 * 1024) throw pairUnavailable();
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) throw pairUnavailable();
    let raw: Record<string, unknown>;
    try { raw = objectFields(JSON.parse(await readFile(file, "utf8"))); } catch { throw pairUnavailable(); }
    if (raw.version === 1 && raw.mode === "vault" && typeof raw.ref === "string" && this.vault) {
      try {
        const creds = await this.vault.get(boundScope, raw.ref);
        if (!isValidHostSecret(creds.secret)) throw pairUnavailable();
        return creds.secret;
      } catch { throw pairUnavailable(); }
    }
    if (raw.version === 1 && raw.mode === "file" && raw.scope === boundScope && isValidHostSecret(raw.secret)) {
      return raw.secret;
    }
    throw pairUnavailable();
  }

  async remove(bindingId: string) {
    if (!/^[a-f0-9-]{36}$/.test(bindingId)) return;
    const file = this.path(bindingId);
    const raw = await readJSON(file).catch(() => null);
    const fields = objectFields(raw);
    if (fields.mode === "vault" && typeof fields.ref === "string" && /^[a-f0-9-]{36}$/.test(fields.ref)) {
      await rm(this.path(fields.ref), { force: true }).catch(() => {});
    }
    await rm(file, { force: true }).catch(() => {});
  }
}

import { basename, join } from "node:path";
import { rm } from "node:fs/promises";
import { CredentialVault } from "../connections/credential-vault.mjs";
import type { VmBinding, VmTarget } from "../contracts/vm-hosting.mjs";
import { InputError } from "../requirements/core.mjs";
import { atomicJSON, readJSON } from "./service-files.mjs";
import { vmLogin, type VmLogin } from "./vm-ssh.mjs";

const scope = (target: VmTarget) => JSON.stringify(["vm", target.auth, target.host, target.sshPort, target.port, target.fingerprint]);
const unavailable = () => new InputError("无法访问本机加密登录信息，请检查钥匙串或关闭记住登录信息。");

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

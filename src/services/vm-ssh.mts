import { createHash } from "node:crypto";
import { createServer, type Socket } from "node:net";
import ssh2, { type Client, type ConnectConfig } from "ssh2";
import type { VmTarget } from "../contracts/vm-hosting.mjs";
import { InputError } from "../requirements/core.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import type { VmForwardFailure, VmTunnel } from "./vm-tunnel.mjs";

export type VmLogin = { password: string } | { privateKey: string; passphrase?: string };
const invalidKey = () => new InputError("请选择有效的 OpenSSH 或 PEM 私钥文件，并核对私钥口令。");
const networkError = () => new InputError("SSH 服务器未响应，请检查地址、SSH 端口和网络。");

export function classifyForwardError(error: unknown): VmForwardFailure {
  const fields = objectFields(error);
  const message = typeof fields.message === "string" ? fields.message : "";
  const reason = fields.reason;
  if (reason === 1 || reason === "ADMINISTRATIVELY_PROHIBITED" || /administratively prohibited/i.test(message)) return "prohibited";
  if (reason === 2 || reason === "CONNECT_FAILED" || /connect failed|connection refused|econnrefused/i.test(message)) return "refused";
  return "other";
}

export function vmLogin(target: VmTarget, value: unknown): VmLogin | undefined {
  if (!target.auth || target.auth === "system") return undefined;
  if (!target.fingerprint) throw new InputError("请先核对 SSH 主机指纹。");
  const { password, privateKey, passphrase } = objectFields(value);
  if (target.auth === "password") {
    if (typeof password !== "string" || !password || password.length > 1024 || password.includes("\0"))
      throw new InputError("请输入 SSH 登录密码。");
    return { password };
  }
  if (typeof privateKey !== "string" || Buffer.byteLength(privateKey) > 64 * 1024
    || !/^-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY-----/.test(privateKey.trimStart())
    || passphrase !== undefined && (typeof passphrase !== "string" || passphrase.length > 1024)) throw invalidKey();
  return { privateKey, ...(passphrase ? { passphrase } : {}) };
}

function authenticate(client: Client, target: VmTarget, signal: AbortSignal,
  verify: (fingerprint: string) => boolean, login?: VmLogin) {
  const [username, host] = target.host.split("@");
  const config: ConnectConfig = {
    username: username!, host: host!, port: target.sshPort ?? 22, readyTimeout: 12000,
    keepaliveInterval: 15000, keepaliveCountMax: 2,
    authHandler: !login ? [] : "password" in login ? ["password"] : ["publickey"],
    ...login,
    hostVerifier: (key: Buffer) => verify("SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, ""))
  };
  return new Promise<void>((resolve, reject) => {
    const abort = () => { client.destroy(); reject(signal.reason); };
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener("abort", abort, { once: true });
    const done = () => signal.removeEventListener("abort", abort);
    client.once("ready", () => { done(); resolve(); });
    client.once("close", () => { done(); reject(networkError()); });
    client.on("error", (error: Error) => {
      done();
      reject(objectFields(error).level === "client-authentication"
        ? new InputError("SSH 登录失败，请核对用户名、登录方式及服务器允许的认证方式。") : networkError());
    });
    try { client.connect(config); }
    catch { done(); reject(target.auth === "key" ? invalidKey() : networkError()); }
  });
}

// The discovery handshake always rejects the host before authentication. The user
// verifies this fingerprint independently, then a new connection must match it.
export async function discoverFingerprint(target: VmTarget, signal: AbortSignal) {
  if (target.auth !== "key" && target.auth !== "password") throw new InputError("系统 SSH 使用已有的主机指纹记录。");
  let found = "";
  const client = new ssh2.Client();
  try {
    await authenticate(client, target, signal, fingerprint => { found = fingerprint; return false; });
  } catch (error) {
    signal.throwIfAborted();
    if (!found) throw error;
  } finally { client.destroy(); }
  if (!found) throw networkError();
  return found;
}

export async function openDirectTunnel(target: VmTarget, signal: AbortSignal, localPort = 0, login?: VmLogin): Promise<VmTunnel> {
  const credentials = vmLogin(target, login);
  if (!credentials) throw new InputError("缺少 SSH 登录信息。");
  const client = new ssh2.Client(), sockets = new Set<Socket>();
  let alive = true, mismatch = false, lastForwardFailure: VmForwardFailure | undefined;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    try {
      client.forwardOut("127.0.0.1", socket.remotePort ?? 0, "127.0.0.1", target.port, (error, channel) => {
        if (error) { lastForwardFailure = classifyForwardError(error); socket.destroy(); return; }
        lastForwardFailure = undefined;
        channel.on("error", () => socket.destroy());
        channel.once("close", () => socket.destroy());
        socket.once("close", () => channel.destroy());
        if (socket.destroyed) { channel.destroy(); return; }
        socket.pipe(channel).pipe(socket);
      });
    } catch (error) { lastForwardFailure = classifyForwardError(error); socket.destroy(); }
  });
  function close() {
    if (!alive) return;
    alive = false;
    if (server.listening) server.close();
    for (const socket of sockets) socket.destroy();
    client.destroy();
  }
  try {
    client.once("close", close);
    await authenticate(client, target, signal, fingerprint => {
      mismatch = fingerprint !== target.fingerprint;
      return !mismatch;
    }, credentials);
    signal.throwIfAborted();
    client.on("error", close);
    await new Promise<void>((resolve, reject) => {
      server.once("error", () => { close(); reject(new InputError("本机转发端口不可用，请检查端口占用后重连。")); });
      server.listen({ host: "127.0.0.1", port: localPort, exclusive: true }, resolve);
    });
    signal.throwIfAborted();
    const address = server.address();
    if (!alive || !address || typeof address === "string") throw networkError();
    return { port: address.port, alive: () => alive, close, forwardFailure: () => lastForwardFailure };
  } catch (error) {
    close();
    if (server.listening) server.close();
    if (mismatch) throw new InputError("SSH 主机指纹已变化，已阻止登录。请通过云服务商核实服务器身份。");
    throw error;
  }
}

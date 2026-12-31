import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { InputError } from "../requirements/core.mjs";
import { isInteger, objectFields } from "../runtime/type-boundary.mjs";

export interface VmTarget { host: string; port: number }
export interface VmTunnel { port: number; alive(): boolean; close(): void }
export type OpenTunnel = (target: VmTarget, signal: AbortSignal, localPort?: number) => Promise<VmTunnel>;

export function vmTarget(input: unknown): VmTarget {
  const { host, port } = objectFields(input);
  if (typeof host !== "string" || host.length > 255 || !/^(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][\w.-]*$/.test(host)
    || !isInteger(port) || port < 1 || port > 65535) throw new InputError("请填写 SSH 主机别名或 用户名@主机，以及有效的 NEUMA 端口。");
  return { host, port };
}

export function sshArguments(target: VmTarget, localPort: number) {
  const { host, port } = vmTarget(target);
  return ["-NTax", "-S", "none", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "PermitLocalCommand=no", "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=8",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
    "-L", "127.0.0.1:" + localPort + ":127.0.0.1:" + port, "--", host];
}

async function choosePort(port = 0) {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", () => reject(new InputError("本机转发端口不可用，请检查端口占用后重连。")));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, resolve);
  });
  const address = server.address();
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (!address || typeof address === "string") throw new InputError("无法分配本机转发端口。");
  return address.port;
}

export const openVmTunnel: OpenTunnel = async (target, signal, localPort) => {
  const port = await choosePort(localPort);
  signal.throwIfAborted();
  const child = spawn("ssh", sshArguments(target, port), { stdio: "ignore", windowsHide: true });
  let active = true, missing = false;
  const close = () => {
    if (active) child.kill();
    active = false;
    process.removeListener("exit", close);
  };
  child.once("error", error => { missing = objectFields(error).code === "ENOENT"; close(); });
  child.once("close", () => { active = false; close(); });
  process.once("exit", close);
  try {
    for (let attempt = 0; attempt < 50 && active; attempt++) {
      signal.throwIfAborted();
      try {
        const response = await fetch("http://127.0.0.1:" + port + "/api/health", {
          redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(1500)])
        });
        await response.body?.cancel();
        if (active && response.ok) return { port, alive: () => active, close };
        break;
      } catch { await delay(200, undefined, { signal }); }
    }
    throw new InputError(missing ? "本机未找到 OpenSSH 客户端。" : "SSH 连接失败。请检查主机指纹、免密登录、端口转发和虚拟机上的 NEUMA 服务。");
  } catch (error) { close(); throw error; }
};

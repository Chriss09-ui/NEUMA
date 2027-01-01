import type { InstanceInfo } from "./instance-lock.mjs";
import type { LocalApplication } from "./installation-runtime.mjs";
import { objectFields, errorField } from "../runtime/type-boundary.mjs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { request } from "node:http";
import { APP_VERSION } from "../app-metadata.mjs";
import { DataDirectoryBusyError } from "./instance-lock.mjs";
import { installShutdownSignals, startLocalApplication } from "./installation-runtime.mjs";

const HELP = `NEUMA ${APP_VERSION}

用法：
  neuma                         启动服务并打开浏览器；Ctrl+C 停止
  neuma --no-open                启动服务，不自动打开浏览器
  neuma --port 3010              使用并保存指定端口
  neuma --data-dir <目录>        使用独立的数据目录
  neuma doctor                  检查系统与安全执行能力
  neuma vm setup                在 Linux 虚拟机上配置常驻托管服务（支持 --public-url / --rotate-secret）
  neuma vm status               查看 Linux 虚拟机托管服务与健康状态（--show-secret 查看配对密钥）
  neuma migrate --from <源码目录>  复制旧数据；请先关闭旧服务
  neuma --help                  显示帮助
  neuma --version               显示版本

${process.platform === "win32" ? "Windows 版需要 x64 Node.js 26+。请在已登录的桌面会话中运行。" : "需要 Node.js 22.22.2+（22.x）、24.15+（24.x）或 26+。"}
数据默认保存在用户主目录下的 .neuma。
更新后重新启动；更新与卸载程序均不会删除用户数据。
`;

export function parseCliArgs(args: string[], { home = homedir() } = {}) {
  if (args.some((value, index) => value === "--port" && /^-\d/.test(args[index + 1] ?? "")))
    throw new Error("端口必须是 1 到 65535 的整数。");
  if (args.some((value, index) => value === "--memory" && /^-\d/.test(args[index + 1] ?? "")))
    throw new Error("--memory 必须是 256 到 65536 的整数（单位 MiB）。");
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
      "no-open": { type: "boolean" }, port: { type: "string" },
      "data-dir": { type: "string" }, from: { type: "string" },
      memory: { type: "string" }, "public-url": { type: "string" }, "dry-run": { type: "boolean" },
      "rotate-secret": { type: "boolean" }, "show-secret": { type: "boolean" },
    } });
  } catch { throw new Error("命令参数无法识别，请运行 neuma --help 查看用法。"); }
  const { values, positionals } = parsed;
  const command = positionals[0] ?? "start";
  const subcommand = command === "vm" ? positionals[1] : undefined;
  if (!["start", "doctor", "migrate", "vm"].includes(command)) throw new Error("命令无法识别，请运行 neuma --help 查看用法。");
  if (command !== "vm" && positionals.length > 1) throw new Error("命令无法识别，请运行 neuma --help 查看用法。");
  if (command === "vm" && !values.help && !values.version) {
    if (positionals.length !== 2 || (subcommand !== "setup" && subcommand !== "status"))
      throw new Error("请使用 neuma vm setup 或 neuma vm status；运行 neuma --help 查看用法。");
  }
  if (values["data-dir"] !== undefined && (!values["data-dir"].trim() || values["data-dir"].includes("\0"))) throw new Error("请提供有效的数据目录。");
  let port;
  if (values.port !== undefined) {
    if (!/^\d{1,5}$/.test(values.port) || Number(values.port) < 1 || Number(values.port) > 65535) throw new Error("端口必须是 1 到 65535 的整数。");
    port = Number(values.port);
    if (command !== "start" && command !== "vm") throw new Error("--port 只用于启动服务或虚拟机托管命令。");
  }
  let memory;
  if (values.memory !== undefined) {
    if (command !== "vm" || subcommand !== "setup") throw new Error("--memory 只用于 neuma vm setup。");
    if (!/^\d{1,5}$/.test(values.memory) || Number(values.memory) < 256 || Number(values.memory) > 65536)
      throw new Error("--memory 必须是 256 到 65536 的整数（单位 MiB）。");
    memory = Number(values.memory);
  }
  if (values["dry-run"] && (command !== "vm" || subcommand !== "setup")) throw new Error("--dry-run 只用于 neuma vm setup。");
  if (values["rotate-secret"] && (command !== "vm" || subcommand !== "setup")) throw new Error("--rotate-secret 只用于 neuma vm setup。");
  if (values["show-secret"] && command !== "vm") throw new Error("--show-secret 只用于 neuma vm setup 或 neuma vm status。");
  const publicUrl = values["public-url"];
  if (publicUrl !== undefined) {
    if (command !== "vm" || subcommand !== "setup") throw new Error("--public-url 只用于 neuma vm setup。");
    if (!publicUrl.trim()) throw new Error("请为 --public-url 提供有效的 https:// 域名根地址。");
  }
  if (values.from !== undefined && command !== "migrate") throw new Error("--from 只用于迁移。");
  if (command === "migrate" && !values.help && !values.version && !values.from?.trim()) throw new Error("迁移需要 --from <源码目录>；请先关闭旧服务。");
  return { command, subcommand, help: values.help, version: values.version, open: !values["no-open"], port,
    memory, publicUrl, dryRun: !!values["dry-run"], rotateSecret: !!values["rotate-secret"], showSecret: !!values["show-secret"],
    dataDir: resolve(values["data-dir"] ?? resolve(home, ".neuma")), from: values.from };
}

async function existingInstanceReady(instance: InstanceInfo) {
  if (instance.purpose !== "service" || instance.state !== "ready" || !Number.isInteger(instance.port)) return false;
  return new Promise((done) => {
    const client = request({ hostname: "127.0.0.1", port: instance.port!, path: "/api/health", agent: false,
      timeout: 1500 }, (response) => {
      const chunks: Buffer[] = []; let size = 0;
      response.on("data", (chunk) => { size += chunk.length; if (size > 4096) response.destroy(); else chunks.push(chunk); });
      response.on("error", () => done(false));
      response.on("end", () => {
        try {
          const health = objectFields(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          done(response.statusCode === 200 && health.ok === true && health.state === "ready" && health.instanceId === instance.instanceId);
        } catch { done(false); }
      });
    });
    const deadline = setTimeout(() => client.destroy(new Error("实例探测超时")), 1500);
    client.once("close", () => clearTimeout(deadline));
    client.on("timeout", () => client.destroy()); client.on("error", () => done(false)); client.end();
  });
}

async function openPage(url: string, output: Pick<NodeJS.WriteStream, "write">) {
  try {
    const { openProjectPage } = await import("../projects/projects.mjs");
    await openProjectPage(url);
  } catch { output.write(`浏览器未能自动打开，请访问 ${url}\n`); }
}

export async function runCli(args = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr }: { stdout?: Pick<NodeJS.WriteStream, "write">; stderr?: Pick<NodeJS.WriteStream, "write"> } = {}) {
  let options;
  try { options = parseCliArgs(args); }
  catch (error) { stderr.write(`${String(errorField(error, "message"))}\n`); process.exitCode = 1; return; }
  if (options.help) { stdout.write(HELP); return; }
  if (options.version) { stdout.write(`${APP_VERSION}\n`); return; }
  if (options.command === "doctor") {
    const { DevelopmentExecutor } = await import("../development/development-executor.mjs");
    const executor = new DevelopmentExecutor();
    const isolation = await executor.probe();
    stdout.write(`NEUMA ${APP_VERSION}；Node.js ${process.versions.node}；${process.platform}/${process.arch}\n`);
    stdout.write(`数据目录：${options.dataDir}\n`);
    stdout.write(`安全执行：${isolation.available ? "探测通过" : "不可用，生成程序将被阻止执行"}\n`);
    if (isolation.reason) stdout.write(`${isolation.reason}\n`);
    if (!isolation.available) process.exitCode = 1;
    if (["win32", "linux"].includes(process.platform)) {
      try {
        const { requireProjectHelper } = await import("../projects/project-platform.mjs");
        await requireProjectHelper(); stdout.write("项目与文件夹辅助程序：已安装\n");
      } catch { stdout.write("项目与文件夹辅助程序：缺失，请使用完整安装包。\n"); process.exitCode = 1; }
    }
    return;
  }
  if (options.command === "vm") {
    const { inspectVmHost, setupVmHost } = await import("./vm-host-setup.mjs");
    try {
      const outcome = options.subcommand === "setup"
        ? await setupVmHost({
          port: options.port, dataDir: options.dataDir, memoryMaxMiB: options.memory,
          publicUrl: options.publicUrl, dryRun: options.dryRun,
          rotateSecret: options.rotateSecret, showSecret: options.showSecret,
          output: stdout,
        })
        : await inspectVmHost({ port: options.port, dataDir: options.dataDir, showSecret: options.showSecret, output: stdout });
      if (!outcome.ok) process.exitCode = 1;
    } catch (error) {
      stderr.write(`${String(errorField(error, "message"))}\n`);
      process.exitCode = 1;
    }
    return;
  }
  let application: LocalApplication | undefined;
  const controller = new AbortController();
  const removeSignals = installShutdownSignals({ abort: () => controller.abort(), getApplication: () => application, output: stderr });
  try {
    if (options.command === "migrate") {
      const { migrateInstallation } = await import("./installation-migration.mjs");
      const result = await migrateInstallation({ from: options.from, dataDir: options.dataDir, signal: controller.signal });
      stdout.write(`已复制 ${result.agents} 个 Agent，${result.files} 个文件到 ${result.dataDir}。\n源文件已保留；模型配置请在新设置页重新填写。SDK 临时数据和凭据未复制。\n`);
      removeSignals();
      return;
    }
    try {
      application = await startLocalApplication({ dataDir: options.dataDir, port: options.port,
        rememberPort: options.port !== undefined, signal: controller.signal });
    } catch (error) {
      if (!(error instanceof DataDirectoryBusyError) || controller.signal.aborted ||
        (options.port !== undefined && options.port !== error.instance.port) || !await existingInstanceReady(error.instance)) throw error;
      const url = `http://127.0.0.1:${error.instance.port}/`;
      stdout.write(`这个数据目录的 NEUMA 已在运行：${url}\n`);
      if (options.open) await openPage(url, stderr);
      removeSignals();
      return;
    }
    application.server.once("close", removeSignals);
    stdout.write(`NEUMA ${APP_VERSION}：${application.url}\n数据目录：${application.dataDir}\n保持终端打开，按 Ctrl+C 停止。\n`);
    if (options.open && !controller.signal.aborted) await openPage(application.url, stderr);
  } catch (error) {
    removeSignals();
    stderr.write(`${controller.signal.aborted ? "NEUMA 操作已取消。" : String(errorField(error, "message"))}\n`);
    process.exitCode = controller.signal.aborted ? 0 : 1;
  }
}

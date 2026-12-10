import { createApplicationApi } from "./application-api.js";
import { installApplicationHostBridge } from "./application-bridge.js";
import { activateApplicationContext, applicationTaskEvent, getApplicationActionContext, releaseApplicationContext, setApplicationContext } from "./application-context.js";
import { createApplicationTasks } from "./application-tasks.js";
import type { ApplicationInstance } from "./ui-types.js";

const session = location.pathname.slice(1);
const response = await fetch(`/${session}/instance`);
if (!response.ok) throw new Error("候选页面实例读取失败");
const { agentId, instance }: { agentId: string; instance: ApplicationInstance } = await response.json();
const api = createApplicationApi((url, options) => fetch(url, {
  ...options, headers: { ...options?.headers, "x-neuma-verification": session },
}));
const frame = document.createElement("iframe");
frame.title = "候选应用";
frame.setAttribute("sandbox", "allow-scripts");
frame.referrerPolicy = "no-referrer";
activateApplicationContext(agentId, instance);
const tasks = createApplicationTasks({ document, api, list: document.createElement("div"), status: document.createElement("span"),
  onChanged: task => bridge.notifyTask(applicationTaskEvent(agentId, task)) });
const bridge = installApplicationHostBridge({ window, frame, instance, agentId, api, opaqueSandbox: true,
  getContext: () => getApplicationActionContext(agentId), onTasks: tasks.refresh,
  onAssistantContext: snapshot => {
    const receipt = setApplicationContext(agentId, instance.instanceId, snapshot);
    document.body.dataset.contextRevision = String(receipt.revision);
    return receipt;
  },
});
frame.src = instance.url;
document.body.append(frame);
tasks.start(agentId);
window.addEventListener("pagehide", () => { tasks.stop(); bridge(); releaseApplicationContext(agentId, instance.instanceId); });

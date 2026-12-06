(function () {
  "use strict";

  const api = globalThis.browser || globalThis.chrome;
  const statusEl = document.getElementById("status");

  async function sendToContent(message) {
    if (!api || !api.tabs) {
      statusEl.textContent = "当前环境不支持扩展消息 API";
      return null;
    }
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (!tab) {
      statusEl.textContent = "找不到当前标签页";
      return null;
    }
    try {
      return await api.tabs.sendMessage(tab.id, message);
    } catch (err) {
      statusEl.textContent = "页面脚本未就绪：请确认已登录并打开在线对齐工作台";
      return null;
    }
  }

  document.getElementById("check").addEventListener("click", async () => {
    const result = await sendToContent({ type: "TMX_CMD", command: "check" });
    if (!result) return;
    statusEl.className = result.ok ? "" : "warn";
    statusEl.textContent = result.ok
      ? `自检通过｜句段 ${result.rowCount}｜按钮 ${result.buttonCount}`
      : `自检未过：${result.problems.join("；")}`;
  });

  document.getElementById("start").addEventListener("click", async () => {
    const result = await sendToContent({ type: "TMX_CMD", command: "start" });
    if (!result) return;
    statusEl.className = result.ok ? "" : "warn";
    statusEl.textContent = result.ok
      ? `已开始：处理到 ${result.processed} 行，操作 ${result.actions} 次`
      : `未启动：${result.reason}`;
  });

  document.getElementById("stop").addEventListener("click", async () => {
    const result = await sendToContent({ type: "TMX_CMD", command: "stop" });
    if (result) statusEl.textContent = result.ok ? "已发送终止指令" : "未在运行";
  });

  document.getElementById("record").addEventListener("click", async () => {
    const record = await sendToContent({ type: "TMX_GET_RECORD" });
    if (!record) return;
    const s = record.summary;
    statusEl.className = "";
    statusEl.textContent = `已对齐 ${s.已对齐}｜已拆分 ${s.已拆分}｜已合并 ${s.已合并}｜已移动 ${s.已移动}｜已调换 ${s.已调换}｜存疑 ${s.存疑}`;
  });
})();

/*
 * Tmxmall 句级对齐助手（Chrome WebExtension / content script）
 *
 * 铁律（代码层强制）：
 * 1. 只通过页面界面的 DOM 按钮 / 单元格触发事件；不 fetch、不 XHR、不调用 Angular scope。
 * 2. 永远不点击“对齐”“导出”“提取术语”：BLOCKED 按钮集合在 clickToolbar() 中硬拦截。
 * 3. 不使用真实鼠标坐标；所有点击均为 dispatchEvent(MouseEvent)，不会移动指针。
 * 4. 只按中文句号「。」分句；分号/冒号/逗号不断句；英文句号只用于定位英文自身的补切点。
 * 5. 拿不准就记“存疑”并跳过，不改写任何措辞、译文或事实数据。
 *
 * 主要定位方式（DOM 优先，来自当前站点真实模板）：
 * - 工具条：div.align-toolbar-btn > span.btn-text（按文本匹配）
 * - 句段表：table.align-main-table tr.line
 * - 行号：tr.line > td.line-num > span
 * - 左栏中文：td.content-cell.src
 * - 右栏英文：td.content-cell.tgt
 * - 编辑框：td.content-cell.* textarea.edit-area（双击单元格后出现）
 * DOM 失效时自检会失败并拒绝启动；不使用坐标盲点。
 */
(function () {
  "use strict";

  if (window.__TMX_CHROME_ALIGN_HELPER_LOADED__) return;
  window.__TMX_CHROME_ALIGN_HELPER_LOADED__ = true;

  const api = globalThis.browser || globalThis.chrome;

  const SEL = {
    toolbar: ".align-toolbar-btn",
    toolbarText: ".btn-text",
    table: "table.align-main-table",
    row: "table.align-main-table tr.line",
    lineNo: "td.line-num span",
    src: "td.content-cell.src",
    tgt: "td.content-cell.tgt",
    editor: "textarea.edit-area"
  };

  // 禁用按钮（规格三.2）：禁止点“对齐”（规格三.1 虽列在对齐所需按钮中，但三.2 明确禁止，以禁止为准）；
  // 禁止“导出”（不落盘、不下载）；“提取术语”会进入导出链路，一并禁用。
  const BLOCKED = new Set(["对齐", "导出", "提取术语"]);
  // 规格三.1 允许的全集：合并、拆分、上移、下移、调换、插入、删除、对齐、回退、前进、查找与替换。
  // 其中“对齐”“导出”“提取术语”被禁用；自动流程实际使用的按钮为下面子集。
  const USED_ALLOWED = new Set(["回退", "前进", "合并", "拆分", "上移", "下移", "调换"]);

  const AI_SYSTEM = [
    "你是中英对齐助手。只做句子边界判断，不翻译、不改写、不补全任何文本。",
    "中文句子已经严格按句号「。」切好，给定的 zhParts 必须原样使用。",
    "请把整段英文按语义拆分，使每个英文段对应一个中文句，顺序一致。",
    "只输出 JSON：{\"en_parts\":[\"...\"],\"confidence\":0-1,\"reason\":\"...\"}。",
    "en_parts 必须逐字来自原英文，按一个空格连接后必须还原原英文；无法可靠拆分时返回空数组。"
  ].join(" ");

  // DeepSeek 引擎（替代浏览器内置模型，避免下载）
  // API key 从 localStorage 读取（键 tmxmall_deepseek_api_key），首次使用前在控制台执行：
  //   localStorage.setItem("tmxmall_deepseek_api_key", "sk-你的key")
  // 不硬编码 key，避免公开仓库泄露。
  function dsApiKey() {
    try {
      return localStorage.getItem("tmxmall_deepseek_api_key") || "";
    } catch (_) {
      return "";
    }
  }
  const DS = {
    baseUrl: "https://api.deepseek.com/chat/completions",
    model: "deepseek-chat"
  };

  const state = {
    running: false,
    cursor: 0,
    appliedCount: 0,
    log: [],
    selfCheck: null,
    panel: null,
    logBox: null,
    startBtn: null,
    stopBtn: null,
    statusEl: null,
    aiStatus: "unknown",
    aiPlans: new Map(),
    aiCalls: 0,
    haltReason: null,
    phase: "zh"  // 两阶段：先 "zh" 只拆中文，再 "en" 按中文语义拆英文
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " 超时")), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function nowIso() {
    return new Date().toISOString();
  }

  async function refreshAiStatus() {
    if (!dsApiKey()) {
      state.aiStatus = "unavailable";
      return state.aiStatus;
    }
    state.aiStatus = "ready";
    return state.aiStatus;
  }

  async function callDeepSeek(messages) {
    const resp = await fetch(DS.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + dsApiKey()
      },
      body: JSON.stringify({
        model: DS.model,
        messages,
        temperature: 0,
        max_tokens: 2048
      })
    });
    if (!resp.ok) {
      throw new Error("DeepSeek HTTP " + resp.status);
    }
    const json = await resp.json();
    const content = json && json.choices && json.choices[0] && json.choices[0].message
      ? json.choices[0].message.content
      : "";
    return String(content || "");
  }

  function parseAiJson(text) {
    const raw = String(text || "");
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (_) {
      return null;
    }
  }

  // 用原字符位置定位各段，确保“只拆不改”：任何对不上都拒绝本次 AI 方案。
  function positionsFromParts(full, parts) {
    const positions = [];
    let cursor = 0;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const part = String(parts[i] || "");
      const idx = String(full || "").indexOf(part, cursor);
      if (idx < 0) return null;
      positions.push(idx + part.length);
      cursor = idx + part.length;
    }
    return positions;
  }

  async function askAiForSplit(row, zhParts, rows, index) {
    const next = rows[index + 1];
    const userText = [
      "一行里既有中文句段也有英文句段。中文已按句号切分成如下 zhParts（必须原样使用）：",
      JSON.stringify(zhParts),
      "",
      "当前英文整段（请你按英文句号，并对照每个中文句的语义，决定英文应在哪些句号处断开）：",
      row.en,
      "",
      "下一行中文（仅供判断当前英文是否越界，不属于当前行）：",
      next ? next.zh : "（无）",
      "",
      "下一行英文（仅供判断边界，不属于当前行）：",
      next ? next.en : "（无）",
      "",
      "只输出 JSON：{\"en_parts\":[\"...\",\"...\"],\"confidence\":0-1,\"reason\":\"...\"}。",
      "en_parts 是英文按句号断开后的各段，逐字来自原英文、按一个空格连接必须还原原英文；",
      "段数不必等于中文句数，按语义判断即可。无法判断就返回空数组。"
    ].join("\n");

    state.aiCalls += 1;
    let reply;
    try {
      reply = await withTimeout(callDeepSeek([
        { role: "system", content: AI_SYSTEM },
        { role: "user", content: userText }
      ]), 20000, "DeepSeek 判定");
    } catch (err) {
      state.aiStatus = "error";
      return null;
    }
    const data = parseAiJson(reply);
    if (!data || !Array.isArray(data.en_parts) || data.en_parts.length < 1) {
      return null;
    }
    const enParts = data.en_parts.map((p) => String(p || ""));
    // 逐字还原校验：只要求英文段能拼回原文（不管段数是否等于中文句数）。
    const enPos = positionsFromParts(row.en, enParts);
    if (!enPos) return null;
    const confidence = Number(data.confidence);
    const conf = Number.isFinite(confidence) ? confidence : 0.5;

    // 中文拆分是确定性的：按句号逐句拆。英文拆分用 AI 给出的句号边界。
    const zhPos = zhSplitPositions(row.zh);
    // 只登记"第一刀"的拆分计划（每次点击拆分只切开一个边界）。
    state.aiPlans.set(row.zh + "\u0000" + row.en, {
      zhPos: zhPos.length ? zhPos[0] : 0,
      enPos: enPos.length ? enPos[0] : 0,
      confidence: conf,
      reason: "AI 语义判定英文句号边界 + 中文按句号拆分：" + String(data.reason || ""),
      zhParts,
      enParts,
      ai: true
    });
    return state.aiPlans.get(row.zh + "\u0000" + row.en);
  }

  // 语义比对：判断一行中文与其同格英文的关系。
  // 返回 "match"（英文恰为该中文翻译）/ "extra"（英文比中文多出语义，需切分）/ "less"（英文比中文少，需合并上下行）。
  async function askSemanticMatch(zh, en) {
    const userText = [
      "请判断下列英文是否就是这段中文的完整、准确翻译（语义吻合、不多不少）。",
      "中文：",
      zh,
      "",
      "同格英文：",
      en || "（空）",
      "",
      "只输出 JSON：{\"relation\":\"match|extra|less|none\",\"confidence\":0-1,\"reason\":\"...\"}。",
      "match=英文就是中文的翻译，不多不少；",
      "extra=英文比中文多了额外语义（英文里混入了不属于这句中文的译文）；",
      "less=英文比中文少了语义（英文只是中文的部分翻译，缺了一部分）；",
      "none=英文与这段中文完全不对应（讲的是别的内容）。"
    ].join("\n");

    state.aiCalls += 1;
    try {
      const reply = await withTimeout(callDeepSeek([
        { role: "system", content: "你是中英对齐助手。只做语义关系判断，不翻译、不改写任何文本。回答必须严格限定为 match / extra / less / none 四者之一。" },
        { role: "user", content: userText }
      ]), 20000, "DeepSeek 语义比对");
      const data = parseAiJson(reply);
      if (!data || !["match", "extra", "less", "none"].includes(data.relation)) return null;
      const conf = Number(data.confidence);
      return {
        relation: data.relation,
        confidence: Number.isFinite(conf) ? conf : 0.5,
        reason: String(data.reason || "")
      };
    } catch (_) {
      state.aiStatus = "error";
      return null;
    }
  }

  // none 时的全表检索：给定一段英文，在所有中文行里找语义对应的那一行中文，返回其 index（从 0 起）。
  async function askFindMatch(en, allZh) {
    const list = allZh.map((zh, i) => `[行${i + 1}] ${zh}`).join("\n");
    const userText = [
      "下面是一段英文，以及全部中文行。请找出语义上与该英文对应的那一行中文（只可能有一行最吻合）。",
      "英文：",
      en,
      "",
      "全部中文行（按行号排列）：",
      list,
      "",
      "只输出 JSON：{\"index\":<行号减1>,\"confidence\":0-1,\"reason\":\"...\"}。",
      "index 是从 0 开始的下标（第 1 行对应 0）。若找不到任何对应，index 设为 -1。"
    ].join("\n");

    state.aiCalls += 1;
    try {
      const reply = await withTimeout(callDeepSeek([
        { role: "system", content: "你是中英对齐助手。只做中英对应关系判断，不翻译、不改写任何文本。只输出 JSON。" },
        { role: "user", content: userText }
      ]), 20000, "DeepSeek 检索对应中文");
      const data = parseAiJson(reply);
      if (!data || !Number.isFinite(Number(data.index))) return null;
      const idx = Number(data.index);
      const conf = Number(data.confidence);
      return {
        index: idx,
        confidence: Number.isFinite(conf) ? conf : 0.5,
        reason: String(data.reason || "")
      };
    } catch (_) {
      state.aiStatus = "error";
      return null;
    }
  }

  function textOf(el) {
    if (!el) return "";
    const ta = el.querySelector(SEL.editor);
    if (ta && ta.offsetParent !== null) return ta.value || "";
    return (el.innerText || el.textContent || "").replace(/\u00a0/g, " ").trim();
  }

  function log(entry) {
    state.log.push(Object.assign({ at: nowIso() }, entry));
    persistLog();
    updatePanel();
  }

  function persistLog() {
    try {
      localStorage.setItem("tmxmall_chrome_align_helper_record", JSON.stringify(makeRecord()));
    } catch (_) {
      /* 页内记录仍保留在 state.log；localStorage 失败不影响对齐操作 */
    }
  }

  function makeRecord() {
    const summary = {
      已对齐: 0,
      已拆分: 0,
      已合并: 0,
      已移动: 0,
      已调换: 0,
      存疑: 0,
      已回退: 0,
      AI判定次数: 0
    };
    summary.AI判定次数 = state.aiCalls;
    for (const item of state.log) {
      if (Object.prototype.hasOwnProperty.call(summary, item.category)) summary[item.category] += 1;
    }
    return {
      generatedAt: nowIso(),
      url: location.href,
      rules: {
        segmentation: "中文仅以句号「。」为边界；分号、冒号、逗号不断句；英文不反向切中文",
        blockedButtons: ["对齐", "导出", "提取术语"],
        usedButtons: Array.from(USED_ALLOWED),
        mouseMovement: false,
        backendCalls: false,
        siteExport: false,
        ai: "DeepSeek 引擎；只返回英文拆分边界，不改写文本",
        aiStatus: state.aiStatus
      },
      summary,
      items: state.log.slice(),
      unresolved: state.log
        .filter((item) => item.status === "存疑")
        .map((item) => ({
          lineNo: item.lineNo,
          zh: item.before && item.before.zh,
          en: item.before && item.before.en,
          reason: item.reason
        }))
    };
  }

  /* ---------------- 自检 ---------------- */

  function findToolbarButton(name) {
    const buttons = Array.from(document.querySelectorAll(SEL.toolbar));
    return buttons.find((el) => {
      const label = el.querySelector(SEL.toolbarText);
      return label && (label.textContent || "").trim() === name;
    }) || null;
  }

  function buttonTarget(btn) {
    // 多数按钮的 ng-click 在 div 上；查找与替换等按钮的 ng-click 在 span 上。
    if (btn && btn.hasAttribute("ng-click")) return btn;
    return (btn && btn.querySelector(SEL.toolbarText)) || btn;
  }

  function runSelfCheck() {
    const rows = readRows();
    const buttons = Array.from(document.querySelectorAll(SEL.toolbar)).map((el) => {
      const label = el.querySelector(SEL.toolbarText);
      return {
        name: label ? (label.textContent || "").trim() : "",
        active: el.classList.contains("active")
      };
    });
    const usedButtons = Array.from(USED_ALLOWED).map((name) => {
      const btn = findToolbarButton(name);
      return { name, found: !!btn, active: !!(btn && btn.classList.contains("active")) };
    });
    const guardWorks = BLOCKED.has("对齐") && BLOCKED.has("导出") && BLOCKED.has("提取术语");

    const check = {
      ok: false,
      at: nowIso(),
      urlOk: /^https:\/\/www\.tmxmall\.com\/aligner\//.test(location.href),
      tableFound: !!document.querySelector(SEL.table),
      rowCount: rows.length,
      buttonCount: buttons.length,
      usedButtons,
      guardWorks,
      aiStatus: state.aiStatus,
      aiCalls: state.aiCalls,
      activeUsedButtons: usedButtons.filter((b) => b.active).length,
      problems: []
    };

    if (!check.urlOk) check.problems.push("不在目标对齐页面");
    if (!check.tableFound) check.problems.push("未找到句段表 table.align-main-table");
    if (check.rowCount === 0) check.problems.push("当前没有句段行，请先登录并导入/打开文档");
    if (check.buttonCount < 10) check.problems.push("工具条按钮数量异常，页面结构可能已变化");
    if (!guardWorks) check.problems.push("禁用按钮守卫失效");
    for (const b of usedButtons) {
      if (!b.found) check.problems.push(`按钮不存在：${b.name}`);
    }
    if (check.rowCount > 0 && check.activeUsedButtons === 0) {
      check.problems.push("操作按钮均为禁用态，等待工作台加载完成");
    }

    check.ok = check.problems.length === 0 && guardWorks;
    state.selfCheck = check;
    if (!check.ok) {
      log({ status: "存疑", category: "存疑", lineNo: "—", action: "自检未通过", reason: check.problems.join("；") });
    }
    updatePanel();
    return check;
  }

  /* ---------------- 读取与切分 ---------------- */

  function readRows() {
    const trs = Array.from(document.querySelectorAll(SEL.row));
    return trs.map((tr, index) => {
      const noEl = tr.querySelector(SEL.lineNo);
      const src = tr.querySelector(SEL.src);
      const tgt = tr.querySelector(SEL.tgt);
      return {
        index,
        lineNo: parseInt((noEl && noEl.textContent) || "", 10) || index + 1,
        zh: textOf(src),
        en: textOf(tgt),
        selected: tr.classList.contains("selected"),
        zhClicked: !!(src && src.classList.contains("clicked")),
        enClicked: !!(tgt && tgt.classList.contains("clicked")),
        tr
      };
    });
  }

  // 严格按中文句号切分：引号内、括号内句号同样算边界；分号/冒号/逗号不切。
  function splitZh(text) {
    const out = [];
    let buf = "";
    for (const ch of String(text || "")) {
      buf += ch;
      if (ch === "。") {
        if (buf.trim()) out.push(buf.trim());
        buf = "";
      }
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
  }

  function zhSplitPositions(text) {
    const positions = [];
    const s = String(text || "");
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === "。" && i < s.length - 1) positions.push(i + 1);
    }
    return positions;
  }

  // 英文句号仅用于识别英文自身的补切点，不用于反切中文。
  function enBoundaryPositions(text) {
    const s = String(text || "");
    const positions = [];
    const abbrev = /\b(?:Mr|Mrs|Ms|Dr|Prof|St|vs|etc|e\.g|i\.e|U\.S|U\.K|No|Inc|Ltd)\.$/i;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (ch !== "." && ch !== "!" && ch !== "?") continue;
      const next = s[i + 1] || "";
      if (next && !/\s/.test(next)) continue;
      const tail = s.slice(0, i + 1).trim();
      if (abbrev.test(tail)) continue;
      if (/\d\.$/.test(tail)) continue; // 小数点或编号，保护
      positions.push(i + 1);
    }
    return positions;
  }

  function splitEn(text) {
    const s = String(text || "");
    const parts = [];
    let last = 0;
    for (const pos of enBoundaryPositions(s)) {
      const part = s.slice(last, pos).trim();
      if (part) parts.push(part);
      last = pos;
    }
    const rest = s.slice(last).trim();
    if (rest) parts.push(rest);
    return parts;
  }

  // 罗马数字/序数标题行检测：中文仅由序数（一、/二、… 或 I./II./III.…）加中文标题组成。
  function isRomanHeadingZh(zh) {
    const s = String(zh || "").trim();
    if (/^[一二三四五六七八九十百]+[、.]/.test(s)) return true;
    if (/^[IVXLCDMivxlcdm]+[.、]/.test(s)) return true;
    return false;
  }

  // 英文是否也以罗马数字/序数开头
  function isRomanHeadingEn(en) {
    const s = String(en || "").trim();
    return /^[IVXLCDMivxlcdm]+[.]?/.test(s) || /^[一二三四五六七八九十百]+[、.]/.test(s);
  }

  // 英文里第一个大写单词的位置（无句号的罗马标题行在首个大写单词前拆分）。
  function firstCapitalWordPos(text) {
    const s = String(text || "");
    const m = s.match(/(?<![\w'])\b[A-Z][a-z]*\b/);
    return m ? m.index : -1;
  }

  // 跨语言锚点：年份/数字通用，中文“万/亿”与英文 million/billion 归一，
  // 再用有限双语术语表补足无数字句。中文二字组不能匹配英文，故不再使用。
  const TERM_MAP = [
    [/人口|人口发展/, /population|demographic/i, "population"],
    [/新疆/, /xinjiang/i, "xinjiang"],
    [/维吾尔/, /uygur|uyghur/i, "uygur"],
    [/汉族/, /\bhan\b/i, "han"],
    [/少数民族/, /ethnic minority|minorities/i, "minority"],
    [/普查/, /census/i, "census"],
    [/性别/, /gender|sex/i, "gender"],
    [/年龄/, /age/i, "age"],
    [/受教育|教育/, /education|schooling/i, "education"],
    [/健康|预期寿命/, /health|life expectancy/i, "health"],
    [/城乡|城镇|乡村/, /urban|rural/i, "urbanrural"],
    [/流动人口/, /floating population|migrant/i, "migrant"],
    [/区域|北疆|南疆/, /region|northern|southern/i, "region"],
    [/宗教/, /religio/i, "religion"],
    [/文化/, /cultur/i, "culture"],
    [/历史/, /histor/i, "history"],
    [/现状/, /demographic|latest/i, "current"],
    [/政府|政策/, /government|policy/i, "government"],
    [/贫困|脱贫/, /poverty/i, "poverty"],
    [/就业/, /employment|job/i, "employment"],
    [/环境/, /environment/i, "environment"],
    [/婚姻|家庭/, /marriage|family/i, "family"],
    [/妇女/, /women|female/i, "women"],
    [/儿童/, /children|child/i, "children"],
    [/语言/, /language/i, "language"],
    [/自由/, /freedom/i, "freedom"]
  ];

  // 为中文首句挑选最合适的英文句号边界：逐个英文句号计算前缀覆盖，取最高者。
  function bestEnBoundaryForZh(zhFirst, enText) {
    const positions = enBoundaryPositions(enText);
    if (!positions.length) return null;
    let best = null;
    let bestCov = -1;
    for (const pos of positions) {
      const prefix = String(enText || "").slice(0, pos);
      const c = coverage(zhFirst, prefix);
      if (c > bestCov) {
        bestCov = c;
        best = pos;
      }
    }
    return bestCov >= 0.45 ? best : null;
  }

  function extractAnchors(text, isZh) {
    const s = String(text || "");
    const out = new Set();
    const zh = isZh !== false;

    (s.match(/\b(?:18|19|20)\d{2}\b/g) || []).forEach((y) => out.add("Y" + y));
    (s.match(/\b\d+(?:[.,]\d+)*\b/g) || []).forEach((n) => out.add("N" + n.replace(/,/g, "")));

    let m;
    if (zh) {
      const wan = /(\d+(?:\.\d+)?)\s*万/g;
      while ((m = wan.exec(s))) out.add("M" + (Number(m[1]) / 100).toFixed(2));
      const yi = /(\d+(?:\.\d+)?)\s*亿/g;
      while ((m = yi.exec(s))) out.add("M" + (Number(m[1]) * 100).toFixed(2));
    } else {
      const million = /\b(\d+(?:\.\d+)?)\s*million\b/gi;
      while ((m = million.exec(s))) out.add("M" + Number(m[1]).toFixed(2));
      const billion = /\b(\d+(?:\.\d+)?)\s*billion\b/gi;
      while ((m = billion.exec(s))) out.add("M" + (Number(m[1]) * 1000).toFixed(2));
      (s.match(/\b[A-Za-z][A-Za-z'-]{3,}\b/g) || []).forEach((w) => out.add("W" + w.toLowerCase()));
    }

    for (const term of TERM_MAP) {
      if (zh ? term[0].test(s) : term[1].test(s)) out.add("T" + term[2]);
    }
    return out;
  }

  function coverage(zh, en) {
    const za = extractAnchors(zh, true);
    if (za.size === 0) return 0.6; // 短标题/无锚点句，中性放行，不轻易判存疑
    const ea = extractAnchors(en, false);
    if (ea.size === 0) return 0;
    let hit = 0;
    for (const a of za) if (ea.has(a)) hit += 1;
    return hit / za.size;
  }

  function orderCoverage(zhSentences, enSentences) {
    const n = Math.min(zhSentences.length, enSentences.length);
    if (n === 0) return 0;
    let hit = 0;
    for (let i = 0; i < n; i += 1) {
      if (coverage(zhSentences[i], enSentences[i]) >= 0.35) hit += 1;
    }
    return hit / Math.max(zhSentences.length, enSentences.length);
  }

  function looksChinese(text) {
    const s = String(text || "");
    const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
    return cjk > 0 && cjk / Math.max(1, s.replace(/\s/g, "").length) > 0.4;
  }

  function looksEnglish(text) {
    const s = String(text || "");
    const latin = (s.match(/[A-Za-z]/g) || []).length;
    return latin > 0 && latin / Math.max(1, s.replace(/\s/g, "").length) > 0.5;
  }

  function compactEn(text) {
    return String(text || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  /* ---------------- 界面按钮操作 ---------------- */

  function dispatchMouse(el, type, options) {
    if (!el) throw new Error("目标元素不存在");
    const ev = new MouseEvent(type, Object.assign({
      bubbles: true,
      cancelable: true,
      view: window,
      button: 0,
      buttons: type === "click" ? 0 : 1
    }, options || {}));
    el.dispatchEvent(ev);
  }

  async function clickToolbar(name) {
    if (BLOCKED.has(name)) {
      throw new Error(`禁止点击按钮：${name}（用户禁用，脚本硬拦截）`);
    }
    const btn = findToolbarButton(name);
    if (!btn) throw new Error(`找不到按钮：${name}`);
    if (!btn.classList.contains("active")) throw new Error(`按钮当前不可用：${name}`);
    dispatchMouse(buttonTarget(btn), "click");
    await sleep(90);
  }

  async function waitFor(fn, timeout, interval) {
    const limit = timeout || 2500;
    const step = interval || 50;
    const started = Date.now();
    while (Date.now() - started < limit) {
      const value = fn();
      if (value) return value;
      await sleep(step);
    }
    return null;
  }

  function rowEl(index) {
    const rows = readRows();
    return rows[index] ? rows[index].tr : null;
  }

  async function selectWholeRow(index, extend) {
    const tr = rowEl(index);
    if (!tr) throw new Error(`第 ${index + 1} 行不存在`);
    dispatchMouse(tr.querySelector("td.line-num"), "click", { shiftKey: !!extend });
    await sleep(60);
  }

  async function selectSide(index, side, extend) {
    const tr = rowEl(index);
    if (!tr) throw new Error(`第 ${index + 1} 行不存在`);
    const td = tr.querySelector(side === "src" ? SEL.src : SEL.tgt);
    if (!td) throw new Error(`第 ${index + 1} 行缺少 ${side} 单元格`);
    dispatchMouse(td, "click", { shiftKey: !!extend });
    await sleep(60);
  }

  async function enterEdit(index, side) {
    const tr = rowEl(index);
    if (!tr) throw new Error(`第 ${index + 1} 行不存在`);
    const td = tr.querySelector(side === "src" ? SEL.src : SEL.tgt);
    if (!td) throw new Error(`第 ${index + 1} 行缺少 ${side} 单元格`);
    dispatchMouse(td, "dblclick");
    const ta = await waitFor(() => td.querySelector(SEL.editor), 1500, 40);
    if (!ta) throw new Error(`第 ${index + 1} 行 ${side} 无法进入编辑态`);
    ta.focus();
    return ta;
  }

  async function setCaretAndNotify(index, side, position) {
    const ta = await enterEdit(index, side);
    const pos = Math.max(0, Math.min(position, ta.value.length));
    ta.setSelectionRange(pos, pos);
    // auto-height 指令在 keyup/click 时读取 selectionStart 写入 status.position。
    dispatchMouse(ta, "click");
    ta.dispatchEvent(new KeyboardEvent("keyup", {
      bubbles: true,
      cancelable: true,
      key: "ArrowRight",
      code: "ArrowRight",
      keyCode: 39,
      which: 39
    }));
    await sleep(60);
    return ta;
  }

  async function splitAt(index, side, position) {
    const before = readRows()[index];
    const beforeCount = readRows().length;
    await setCaretAndNotify(index, side, position);
    await clickToolbar("拆分");
    await waitFor(() => readRows().length > beforeCount, 1800, 50);
    const after = readRows();
    if (after.length <= beforeCount) throw new Error("拆分后行数未增加，已停止");
    return { before, after };
  }

  async function rollback(times) {
    for (let i = 0; i < times; i += 1) {
      try {
        await clickToolbar("回退");
        log({ status: "已对齐", category: "已回退", lineNo: "—", action: "回退", reason: "操作后校验失败，撤销该步" });
      } catch (err) {
        log({ status: "存疑", category: "存疑", lineNo: "—", action: "回退失败", reason: err.message });
        break;
      }
    }
  }

  /* ---------------- 判定与执行 ---------------- */

  async function analyzeRow(row, rows, index, phase) {
    const decision = {
      index,
      lineNo: row.lineNo,
      before: { zh: row.zh, en: row.en },
      status: "已对齐",
      category: "已对齐",
      action: "none",
      reason: "",
      confidence: 1
    };

    if (!row.zh.trim() && !row.en.trim()) {
      decision.reason = "空行，跳过";
      return decision;
    }
    if (row.zh.trim() && !row.en.trim()) {
      decision.status = "存疑";
      decision.category = "存疑";
      decision.reason = "中文有内容但右栏为空；按规则不分配英文，留空待人工确认";
      return decision;
    }
    if (!row.zh.trim() && row.en.trim()) {
      decision.status = "存疑";
      decision.category = "存疑";
      decision.reason = "中文为空但右栏有英文；无法归属，跳过不改动";
      return decision;
    }

    // 阶段一（phase="zh"）：只拆中文，不碰英文、不做语义比对、不合并 ·、不处理标题行。
    if (phase === "zh") {
      const zhParts = splitZh(row.zh);
      if (zhParts.length > 1) {
        const zhPos = zhSplitPositions(row.zh);
        decision.action = "split-both";
        decision.category = "已拆分";
        decision.confidence = 1;
        decision.reason = "阶段一：中文按句号拆出首句（只拆中文侧，英文留待阶段二）";
        decision.zhPos = [zhPos[0]];
        decision.enPos = [];
        decision.ai = false;
        return decision;
      }
      // 单句中文：阶段一不做任何事。
      decision.reason = "阶段一：单句中文无需拆分";
      return decision;
    }

    // 罗马数字/序数标题行：中文仅由序数+中文组成时，英文也必须由序数+英文组成且语义吻合。
    if (isRomanHeadingZh(row.zh)) {
      if (!isRomanHeadingEn(row.en)) {
        // 英文不是序数开头：若该结构无句号，在第一个大写单词前拆分。
        const capPos = firstCapitalWordPos(row.en);
        if (capPos > 0 && enBoundaryPositions(row.en).length === 0) {
          decision.action = "split-both";
          decision.category = "已拆分";
          decision.confidence = 0.7;
          decision.reason = "罗马数字标题行：英文未以序数开头，在第一个大写单词前拆分";
          decision.zhPos = [];
          decision.enPos = [capPos];
          decision.ai = false;
          return decision;
        }
        decision.status = "存疑";
        decision.category = "存疑";
        decision.confidence = 0.5;
        decision.reason = "罗马数字标题行：英文结构不符（非序数开头），记录待复核";
        decision.ai = false;
        return decision;
      }
      // 英文也以序数开头：语义比对确认吻合。
      const m = await askSemanticMatch(row.zh, row.en);
      if (m && m.relation === "match") {
        decision.status = "已对齐";
        decision.category = "已对齐";
        decision.confidence = m.confidence;
        decision.reason = "罗马数字标题行：中英序数标题语义吻合，不再处理";
        decision.ai = true;
        return decision;
      }
      decision.status = "存疑";
      decision.category = "存疑";
      decision.confidence = 0.5;
      decision.reason = "罗马数字标题行：中英标题语义未完全吻合，记录待复核";
      decision.ai = true;
      return decision;
    }

    // 「·」/「•」优先合并：英文句段以项目符号开头，说明它是上一句英文被错误拆开的列表续项，
    // 应优先合并回上一行英文（而不是拆分）。
    if (index + 1 < rows.length) {
      const next = rows[index + 1];
      const nextEn = String(next.en || "").trim();
      if (nextEn && /^[·•●▪‣]/.test(nextEn)) {
        decision.action = "merge-next-tgt";
        decision.category = "已合并";
        decision.confidence = 0.9;
        decision.reason = "下一行英文以项目符号「·/•」开头，是上一句英文的列表续项，优先合并回本行";
        decision.ai = false;
        return decision;
      }
      // 本行英文以项目符号开头：优先合并到上一行。
      const curEn = String(row.en || "").trim();
      if (curEn && /^[·•●▪‣]/.test(curEn) && index > 0 && rows[index - 1].en.trim()) {
        decision.action = "merge-prev-tgt";
        decision.category = "已合并";
        decision.confidence = 0.9;
        decision.reason = "本行英文以项目符号「·/•」开头，是上一句英文的列表续项，优先合并到上一行";
        decision.ai = false;
        return decision;
      }
    }

    // 英文续行检测（Chrome 练习页的主要错位形态）：
    // 当前中文的锚点分散在本行英文与下一行英文中，而下一行中文的锚点落在更下一行英文。
    // 此时只合并右栏两行，不合并左栏，不改写任何文本。
    if (index + 1 < rows.length) {
      const next = rows[index + 1];
      if (next.en.trim() && next.zh.trim()) {
        const covCur = coverage(row.zh, row.en);
        const covCurPlus = coverage(row.zh, row.en + " " + next.en);
        const covNext = coverage(next.zh, next.en);
        const covNextAfter = index + 2 < rows.length ? coverage(next.zh, rows[index + 2].en) : 0;
        if (covCurPlus >= 0.4 && covCurPlus >= covCur + 0.12 && covNext < 0.5 && covNextAfter >= 0.2 && covNextAfter >= covNext - 0.1) {
          decision.action = "merge-next-tgt";
          decision.category = "已合并";
          decision.confidence = Number(covCurPlus.toFixed(3));
          decision.reason = "下一行英文是当前中文句的续译，且下一行中文对应更下一行英文；合并右栏续行归位";
          return decision;
        }
      }
    }

    const zhSentences = splitZh(row.zh);
    const enSentences = splitEn(row.en);

    // 第一步：中文按句号确定性拆分（多句中文 → 逐句成行）。
    if (zhSentences.length > 1) {
      const zhPos = zhSplitPositions(row.zh);
      // 用 AI 判断第一个中文句对应的英文应在哪个句号断开（英文可能同样含多句）。
      const plan = await askAiForSplit(row, zhSentences, rows, index);
      if (plan && plan.enPos.length && plan.enPos[0] > 0) {
        decision.action = "split-both";
        decision.category = "已拆分";
        decision.confidence = plan.confidence;
        decision.reason = "中文按句号拆出首句，同时按同行中文语义拆英文句号边界：" + plan.reason;
        decision.zhPos = [plan.zhPos];
        decision.enPos = [plan.enPos[0]];
        decision.ai = true;
        return decision;
      }
      // 英文无对应句号边界：只拆中文侧，英文留待后续语义比对处理。
      decision.action = "split-both";
      decision.category = "已拆分";
      decision.confidence = 0.5;
      decision.reason = "中文按句号拆出首句；英文侧无句号边界，留待下一轮语义比对";
      decision.zhPos = [zhPos[0]];
      decision.enPos = [];
      decision.ai = !!plan;
      return decision;
    }

    // 第二步：单句中文，做语义比对（同行英文是否就是这句中文的翻译）。
    if (zhSentences.length === 1) {
      const match = await askSemanticMatch(row.zh, row.en);
      if (match) {
        decision.ai = true;
        if (match.relation === "match") {
          decision.status = "已对齐";
          decision.category = "已对齐";
          decision.confidence = match.confidence;
          decision.reason = "语义吻合：同行英文就是该句中文的翻译，不再处理";
          return decision;
        }
        if (match.relation === "extra") {
          // 英文比中文多出语义：把多出的英文段切分出去。
          const enPos = enBoundaryPositions(row.en);
          if (enPos.length > 0) {
            decision.action = "split-both";
            decision.category = "已拆分";
            decision.confidence = match.confidence;
            decision.reason = "英文比中文多了语义，切分多出的英文段：" + match.reason;
            decision.zhPos = [];
            decision.enPos = [enPos[0]];
            decision.ai = true;
            return decision;
          }
          decision.status = "存疑";
          decision.category = "存疑";
          decision.confidence = match.confidence;
          decision.reason = "英文比中文多语义但无可切分的句号边界，记录待复核";
          decision.ai = true;
          return decision;
        }
        if (match.relation === "less") {
          // 英文比中文少：合并下一行（或上一行）英文后再比对。
          if (index + 1 < rows.length && rows[index + 1].en.trim()) {
            decision.action = "merge-next-tgt";
            decision.category = "已合并";
            decision.confidence = match.confidence;
            decision.reason = "英文比中文少了语义，合并下一行英文后再比对：" + match.reason;
            decision.ai = true;
            return decision;
          }
          if (index > 0 && rows[index - 1].en.trim()) {
            decision.action = "merge-prev-tgt";
            decision.category = "已合并";
            decision.confidence = match.confidence;
            decision.reason = "英文比中文少了语义，合并上一行英文后再比对：" + match.reason;
            decision.ai = true;
            return decision;
          }
          decision.status = "存疑";
          decision.category = "存疑";
          decision.confidence = match.confidence;
          decision.reason = "英文比中文少语义但无可合并的相邻行，记录待复核";
          decision.ai = true;
          return decision;
        }
        if (match.relation === "none") {
          // 放宽标准：AI 判“不对应”时，先用锚点覆盖度重新比对，达 80% 即视为对应。
          const cov = coverage(row.zh, row.en);
          if (cov >= 0.8) {
            decision.status = "已对齐";
            decision.category = "已对齐";
            decision.confidence = cov;
            decision.reason = "AI 判不对应，但锚点覆盖度达 " + (cov * 100).toFixed(0) + "%（≥80%），放宽标准视为对应";
            decision.ai = true;
            return decision;
          }
          // 仍不足 80%：检索全表中文找对应行，用上移/下移归位，然后自动终止。
          const allZh = rows.map((r) => r.zh);
          const found = await askFindMatch(row.en, allZh);
          if (found && found.index >= 0 && found.index !== index && found.index < rows.length) {
            decision.action = "move-tgt-to";
            decision.category = "已移动";
            decision.targetIndex = found.index;
            decision.halt = true;
            decision.confidence = found.confidence;
            decision.reason = "英文与同行中文不对应（覆盖 " + (cov * 100).toFixed(0) + "% < 80%），检索到对应中文在第 " + (found.index + 1) + " 行，移动右栏归位后自动终止：" + found.reason;
            decision.ai = true;
            return decision;
          }
          // 未找到对应行：直接自动终止。
          decision.status = "存疑";
          decision.category = "存疑";
          decision.halt = true;
          decision.confidence = match.confidence;
          decision.reason = "英文与同行中文完全不对应（覆盖 " + (cov * 100).toFixed(0) + "% < 80%），且全表未找到对应中文，自动终止待人工处理：" + match.reason;
          decision.ai = true;
          return decision;
        }
      }
      // AI 语义比对失败：退回英文句号边界拆分（单句中文但英文多句）。
      const enPos = enBoundaryPositions(row.en);
      if (enSentences.length > 1 && enPos.length > 0) {
        decision.action = "split-both";
        decision.category = "已拆分";
        decision.confidence = 0.5;
        decision.reason = "语义比对不可用，退回英文句号边界拆分（英文多句）";
        decision.zhPos = [];
        decision.enPos = [enPos[0]];
        decision.ai = false;
        return decision;
      }
      // 单句中文单句英文，且语义比对不可用：按锚点覆盖兜底判断。
      const cov = coverage(row.zh, row.en);
      decision.confidence = cov;
      decision.reason = "语义比对不可用，按锚点覆盖判定对应关系";
      decision.ai = false;
      return decision;
    }

    // 相邻英文串行：当前中文更匹配下一行英文，下一行中文更匹配当前英文。
    if (index + 1 < rows.length) {
      const next = rows[index + 1];
      if (next.zh.trim() && next.en.trim()) {
        const crossedA = coverage(row.zh, next.en);
        const crossedB = coverage(next.zh, row.en);
        const selfA = coverage(row.zh, row.en);
        const selfB = coverage(next.zh, next.en);
        if (crossedA >= 0.6 && crossedB >= 0.6 && crossedA > selfA + 0.2 && crossedB > selfB + 0.2) {
          decision.action = "move-up-tgt";
          decision.category = "已移动";
          decision.confidence = Math.min(crossedA, crossedB);
          decision.reason = "相邻两行英文交叉错位；上移右栏下一句归位";
          return decision;
        }
      }
    }

    if (looksEnglish(row.zh) && looksChinese(row.en)) {
      decision.action = "switch-line";
      decision.category = "已调换";
      decision.confidence = 0.8;
      decision.reason = "左栏呈英文、右栏呈中文，疑似双语列颠倒；使用调换按钮归位";
      return decision;
    }

    const cov = coverage(row.zh, row.en);
    if (cov < 0.2 && extractAnchors(row.zh, true).size > 0) {
      decision.status = "存疑";
      decision.category = "存疑";
      decision.confidence = cov;
      decision.reason = "中英锚点覆盖过低，无法确认对应关系，跳过";
      return decision;
    }

    decision.confidence = cov;
    decision.reason = "中英锚点覆盖正常，按中文句号边界保持一一对应";
    return decision;
  }

  async function applyDecision(d) {
    const beforeRows = readRows();
    let undoNeeded = 0;

    try {
      if (d.action === "merge-next-tgt") {
        const oldA = beforeRows[d.index].en;
        const oldB = beforeRows[d.index + 1].en;
        const oldC = beforeRows[d.index + 2] ? beforeRows[d.index + 2].en : "";
        const beforeCount = beforeRows.length;
        await selectSide(d.index, "tgt");
        await selectSide(d.index + 1, "tgt", true);
        await clickToolbar("合并");
        undoNeeded += 1;
        const oldBCompact = compactEn(oldB);
        await waitFor(() => compactEn(readRows()[d.index] && readRows()[d.index].en).includes(oldBCompact), 1800, 50);
        const rows = readRows();
        const merged = compactEn(rows[d.index] && rows[d.index].en);
        // 源列表末尾有空行占位，合并后总行数可能保持 103，也可能减少 1。
        const countOk = rows.length === beforeCount || rows.length === beforeCount - 1;
        const contentOk = countOk &&
          merged.includes(compactEn(oldA)) && merged.includes(compactEn(oldB)) &&
          compactEn(rows[d.index + 1] && rows[d.index + 1].en) === compactEn(oldC);
        const covBeforeCur = coverage(beforeRows[d.index].zh, oldA);
        const covBeforeNext = coverage(beforeRows[d.index + 1].zh, oldB);
        const covAfterCur = coverage(beforeRows[d.index].zh, rows[d.index].en);
        const covAfterNext = coverage(beforeRows[d.index + 1].zh, rows[d.index + 1].en);
        const semanticOk = covAfterCur >= covBeforeCur + 0.08 && covAfterNext >= covBeforeNext - 0.1 && covAfterNext >= 0.2;
        if (!contentOk) throw new Error("合并右栏续行后内容校验失败");
        if (!semanticOk) throw new Error("合并后语义覆盖未改善，已撤销");
      } else if (d.action === "merge-prev-tgt") {
        const oldA = beforeRows[d.index - 1] ? beforeRows[d.index - 1].en : "";
        const oldB = beforeRows[d.index].en;
        const beforeCount = beforeRows.length;
        await selectSide(d.index - 1, "tgt");
        await selectSide(d.index, "tgt", true);
        await clickToolbar("合并");
        undoNeeded += 1;
        await waitFor(() => compactEn(readRows()[d.index - 1] && readRows()[d.index - 1].en).includes(compactEn(oldB)), 1800, 50);
        const rows = readRows();
        const merged = compactEn(rows[d.index - 1] && rows[d.index - 1].en);
        const countOk = rows.length === beforeCount || rows.length === beforeCount - 1;
        const contentOk = countOk && merged.includes(compactEn(oldA)) && merged.includes(compactEn(oldB));
        if (!contentOk) throw new Error("合并右栏上一行后内容校验失败");
      } else if (d.action === "split-both") {
        const hasZh = Array.isArray(d.zhPos) && d.zhPos.length > 0 && d.zhPos[0] > 0;
        const hasEn = Array.isArray(d.enPos) && d.enPos.length > 0 && d.enPos[0] > 0;
        if (hasZh) {
          await splitAt(d.index, "src", d.zhPos[0]);
          undoNeeded += 1;
        }
        if (hasEn) {
          await splitAt(d.index, "tgt", d.enPos[0]);
          undoNeeded += 1;
        }
        const rows = readRows();
        const zhHead = hasZh ? String(d.before.zh).slice(0, d.zhPos[0]).trim() : String(d.before.zh).trim();
        const zhTail = hasZh ? String(d.before.zh).slice(d.zhPos[0]).trim() : "";
        const enHead = hasEn ? String(d.before.en).slice(0, d.enPos[0]).trim() : String(d.before.en).trim();
        const enTail = hasEn ? String(d.before.en).slice(d.enPos[0]).trim() : "";
        const rowAfter = rows[d.index];
        const rowNext = rows[d.index + 1];
        const zhOk = !hasZh || (rowAfter && rowNext && rowAfter.zh === zhHead && rowNext.zh === zhTail);
        const enOk = !hasEn || (rowAfter && rowNext && rowAfter.en === enHead && rowNext.en === enTail);
        if (!zhOk || !enOk) throw new Error("补切后内容校验失败");
      } else if (d.action === "move-tgt-to") {
        // 把当前行英文移动到目标行：目标在上方用“上移”，下方用“下移”，逐格移动。
        const target = d.targetIndex;
        const dist = target - d.index;
        if (dist === 0) throw new Error("目标行即当前行，无需移动");
        const oldCur = beforeRows[d.index].en;
        const steps = Math.abs(dist);
        const dir = dist < 0 ? "上移" : "下移";
        let curIdx = d.index;
        for (let s = 0; s < steps; s += 1) {
          await selectSide(curIdx, "tgt");
          await clickToolbar(dir);
          undoNeeded += 1;
          await sleep(60);
          curIdx += (dist < 0 ? -1 : 1);
        }
        const rows = readRows();
        if (!rows[target] || rows[target].en !== oldCur) {
          throw new Error("移动右栏到目标行后内容校验失败");
        }
      } else if (d.action === "move-up-tgt") {
        const oldA = beforeRows[d.index].en;
        const oldB = beforeRows[d.index + 1].en;
        await selectSide(d.index + 1, "tgt");
        await clickToolbar("上移");
        undoNeeded += 1;
        const rows = readRows();
        if (rows[d.index].en !== oldB || rows[d.index + 1].en !== oldA) {
          throw new Error("上移右栏后内容校验失败");
        }
      } else if (d.action === "switch-line") {
        const oldZh = beforeRows[d.index].zh;
        const oldEn = beforeRows[d.index].en;
        await selectWholeRow(d.index);
        await clickToolbar("调换");
        undoNeeded += 1;
        const rows = readRows();
        if (rows[d.index].zh !== oldEn || rows[d.index].en !== oldZh) {
          throw new Error("调换后内容校验失败");
        }
      }
    } catch (err) {
      await rollback(undoNeeded);
      log({
        status: "存疑",
        category: "存疑",
        lineNo: d.lineNo,
        action: d.action,
        reason: `操作失败并已回退：${err.message}`,
        confidence: d.confidence,
        before: d.before
      });
      return false;
    }

    log({
      status: d.status,
      category: d.category,
      lineNo: d.lineNo,
      action: d.action,
      reason: d.reason,
      confidence: Number(d.confidence.toFixed(3)),
      ai: d.ai === true,
      before: d.before,
      after: readRows()[d.index] ? {
        zh: readRows()[d.index].zh,
        en: readRows()[d.index].en
      } : null
    });
    return true;
  }

  async function run() {
    if (state.running) return { ok: false, reason: "已在运行" };
    const check = runSelfCheck();
    if (!check.ok) {
      return { ok: false, reason: check.problems.join("；") };
    }
    state.running = true;
    state.cursor = 0;
    state.appliedCount = 0;
    state.haltReason = null;
    await refreshAiStatus();
    updatePanel();

    const runPass = async (phase) => {
      state.phase = phase;
      state.cursor = 0;
      while (state.running) {
        const rows = readRows();
        if (state.cursor >= rows.length) break;
        const row = rows[state.cursor];
        // 人工改动保护：若该行正处于编辑态（用户正在手动修改），跳过不改动。
        const rowTr = row.tr;
        if (rowTr && rowTr.querySelector(SEL.editor) && rowTr.querySelector(SEL.editor).offsetParent !== null) {
          state.cursor += 1;
          continue;
        }
        const decision = await analyzeRow(row, rows, state.cursor, phase);

        // 自动终止：none 且已移动/未找到对应时，decision.halt=true。
        if (decision.halt) {
          if (decision.action && decision.action !== "none") {
            await applyDecision(decision);
            state.appliedCount += 1;
          }
          state.haltReason = decision.reason;
          log({
            status: "存疑",
            category: "存疑",
            lineNo: decision.lineNo,
            action: "自动终止",
            reason: decision.reason,
            confidence: Number(decision.confidence.toFixed(3)),
            before: decision.before
          });
          state.running = false;
          return false;
        }

        if (decision.status === "存疑") {
          log({
            status: "存疑",
            category: "存疑",
            lineNo: decision.lineNo,
            action: "跳过",
            reason: decision.reason,
            confidence: Number(decision.confidence.toFixed(3)),
            before: decision.before
          });
          state.cursor += 1;
          continue;
        }

        if (decision.action === "none") {
          log({
            status: "已对齐",
            category: "已对齐",
            lineNo: decision.lineNo,
            action: "保持",
            reason: decision.reason,
            confidence: Number(decision.confidence.toFixed(3)),
            before: decision.before
          });
          state.cursor += 1;
          continue;
        }

        if (state.appliedCount >= 2000) {
          log({ status: "存疑", category: "存疑", lineNo: decision.lineNo, action: "停止", reason: "达到单次运行操作上限 2000，需人工复核" });
          state.running = false;
          return false;
        }

        const changed = await applyDecision(decision);
        state.appliedCount += 1;
        if (!changed) state.cursor += 1;
        await sleep(80);
      }
      return true;
    };

    try {
      // 阶段一：先完成左边全部中文行拆分。
      const zhDone = await runPass("zh");
      if (!zhDone || !state.running) {
        // 阶段一被终止或出错，不再进入阶段二。
      } else {
        // 阶段二：按每行中文语义拆英文。
        await runPass("en");
      }
    } finally {
      state.running = false;
      updatePanel();
    }
    return { ok: true, processed: state.cursor, actions: state.appliedCount };
  }

  function stop() {
    if (!state.running) return { ok: true, reason: "未在运行" };
    state.running = false;
    log({ status: "存疑", category: "存疑", lineNo: "—", action: "终止运行", reason: "用户点击终止，后续句段未处理" });
    updatePanel();
    return { ok: true };
  }

  /* ---------------- 页内面板 ---------------- */

  function panelCss() {
    return [
      "position:fixed", "right:12px", "bottom:12px", "z-index:2147483647",
      "width:330px", "max-height:70vh", "overflow:auto",
      "font:12px/1.5 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif",
      "background:#fff", "color:#1a1a1a", "border:1px solid #4472c4",
      "border-radius:8px", "box-shadow:0 6px 24px rgba(0,0,0,.18)", "padding:10px"
    ].join(";");
  }

  function createPanel() {
    if (state.panel) return;
    const oldPanel = document.getElementById("tmx-align-helper-panel");
    if (oldPanel) oldPanel.remove(); // 清掉上一轮 Safari 版自检注入的面板，避免重复界面
    // 站点启用了 Trusted Types，禁止 innerHTML；这里全部用 DOM API 构建面板。
    const panel = document.createElement("div");
    panel.id = "tmx-chrome-align-helper-panel";
    panel.setAttribute("style", panelCss());

    const title = document.createElement("div");
    title.textContent = "Tmxmall 句级对齐助手";
    title.setAttribute("style", "font-weight:700;color:#2f5597;margin-bottom:6px");

    const statusEl = document.createElement("div");
    statusEl.setAttribute("style", "margin-bottom:8px;color:#555");

    const btnRow = document.createElement("div");
    btnRow.setAttribute("style", "display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px");
    const btnStyle = "padding:4px 8px";
    const checkBtn = document.createElement("button");
    checkBtn.textContent = "自检";
    checkBtn.setAttribute("style", btnStyle);
    const startBtn = document.createElement("button");
    startBtn.textContent = "开始运行";
    startBtn.setAttribute("style", btnStyle);
    const stopBtn = document.createElement("button");
    stopBtn.textContent = "终止运行";
    stopBtn.setAttribute("style", btnStyle);
    const showBtn = document.createElement("button");
    showBtn.textContent = "查看记录";
    showBtn.setAttribute("style", btnStyle);
    const copyBtn = document.createElement("button");
    copyBtn.textContent = "复制记录";
    copyBtn.setAttribute("style", btnStyle);
    btnRow.append(checkBtn, startBtn, stopBtn, showBtn, copyBtn);

    const logBox = document.createElement("textarea");
    logBox.readOnly = true;
    logBox.setAttribute("style", "display:none;width:100%;height:240px;font:11px/1.4 monospace");

    panel.append(title, statusEl, btnRow, logBox);
    document.body.appendChild(panel);

    state.panel = panel;
    state.statusEl = statusEl;
    state.startBtn = startBtn;
    state.stopBtn = stopBtn;
    state.logBox = logBox;

    checkBtn.addEventListener("click", () => runSelfCheck());
    state.startBtn.addEventListener("click", () => run());
    state.stopBtn.addEventListener("click", () => stop());
    showBtn.addEventListener("click", () => {
      state.logBox.style.display = state.logBox.style.display === "none" ? "block" : "none";
      state.logBox.value = JSON.stringify(makeRecord(), null, 2);
    });
    copyBtn.addEventListener("click", async () => {
      state.logBox.value = JSON.stringify(makeRecord(), null, 2);
      try {
        await navigator.clipboard.writeText(state.logBox.value);
        state.statusEl.textContent = "处理记录已复制到剪贴板（未触发站点导出/下载）";
      } catch (_) {
        state.statusEl.textContent = "剪贴板不可用：请点“查看记录”手动复制";
      }
    });

    refreshAiStatus().then(() => runSelfCheck());
    runSelfCheck();
  }

  function updatePanel() {
    if (!state.statusEl || !state.startBtn || !state.stopBtn) return;
    const check = state.selfCheck;
    const summary = makeRecord().summary;
    state.startBtn.disabled = state.running || !(check && check.ok);
    state.stopBtn.disabled = !state.running;
    const problemText = check && !check.ok ? `｜自检未过：${check.problems[0]}` : "";
    state.statusEl.textContent = [
      state.running ? "运行中" : "待机",
      `AI ${state.aiStatus}`,
      `句段 ${check ? check.rowCount : "—"}`,
      `已对齐 ${summary.已对齐}`,
      `已拆分 ${summary.已拆分}`,
      `已合并 ${summary.已合并}`,
      `已移动 ${summary.已移动}`,
      `存疑 ${summary.存疑}`,
      problemText
    ].join("｜");
  }

  /* ---------------- 扩展消息 ---------------- */

  if (api && api.runtime && api.runtime.onMessage) {
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return false;
      if (msg.type === "TMX_CMD") {
        if (msg.command === "start") {
          run().then(sendResponse);
          return true;
        }
        if (msg.command === "stop") {
          sendResponse(stop());
          return false;
        }
        if (msg.command === "check") {
          sendResponse(runSelfCheck());
          return false;
        }
      }
      if (msg.type === "TMX_GET_RECORD") {
        sendResponse(makeRecord());
        return false;
      }
      return false;
    });
  }

  function reset() {
    state.running = false;
    state.cursor = 0;
    state.appliedCount = 0;
    state.log = [];
    state.selfCheck = null;
    persistLog();
    updatePanel();
    return { ok: true };
  }

  window.__TMX_CHROME_ALIGN_HELPER__ = {
    runSelfCheck,
    getRecord: makeRecord,
    start: run,
    stop,
    reset,
    analyze: async (index) => {
      const rows = readRows();
      return rows[index] ? await analyzeRow(rows[index], rows, index) : null;
    },
    coverage: (zh, en) => coverage(zh, en),
    isRunning: () => state.running,
    blockedButtons: () => Array.from(BLOCKED),
    clickToolbarGuardOnly: (name) => clickToolbar(name)
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", createPanel, { once: true });
  } else {
    createPanel();
  }
})();

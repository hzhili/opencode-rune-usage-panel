"use strict";

// 用量面板(Rune 原生插件, 窗口半):
// 以胶囊形式挂在会话输入框上方, 显示当前会话的速率、输入/输出 token、
// 缓存命中率与上下文占用; 点击胶囊弹出上下文三段拆分明细。
// 速率按客户端源码口径: 整轮 (output+reasoning) 总和 / 各步 (streamed-firstToken) 时长和,
// 任一步缺 streamed 则该轮无速率; 累计 token 取会话对象自带的 tokens,
// 上下文占用取上下文用量接口的 measured/limit, 拆分取 context/raw 的三段汇总。

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const fmt = require("./format");

const CATS = [
  { slot: "system", key: "cat.system", color: "#9CA3AF" },
  { slot: "tools", key: "cat.tools", color: "#8B5CF6" },
  { slot: "messages", key: "cat.messages", color: "#3B82F6" },
];

module.exports = plugin.defineWindow(function (ctx) {
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Models = ctx.GetService("Models");
  const I18n = ctx.GetService("I18n");
  const Store = ctx.GetService("Store");
  const ConsoleSvc = ctx.GetService("Console");
  const changed = ctx.CreateSignal();

  let stats = null;
  let lastKey = "";
  let countsFor = null;
  let counts = { turns: 0, steps: 0 };
  let fullList = null;
  let fullFor = null;
  let refreshing = false;
  let lastRawAt = 0;
  let rawFor = null;
  const limitCache = {};
  let stickyRate = null;
  let localeTick = 0;
  let lastRateText = "";
  const lastRateStore = Store.Value("last-rate", null);
  try {
    const savedRate = lastRateStore.Get();
    if (typeof savedRate === "number" && savedRate > 0) stickyRate = savedRate;
  } catch (e) {}

  function asList(json) {
    if (Array.isArray(json)) return json;
    if (json && Array.isArray(json.data)) return json.data;
    if (json && Array.isArray(json.messages)) return json.messages;
    return [];
  }

  function msgInfo(m) {
    return m && m.info ? m.info : m || {};
  }

  function msgRole(m) {
    const i = msgInfo(m);
    return i.role || i.type || "";
  }

  function lightOf(m) {
    const i = msgInfo(m);
    const t = i.time || {};
    const tk = i.tokens || {};
    return {
      id: String(i.id || ""),
      type: i.type || i.role || "",
      output: fmt.num(tk.output),
      reasoning: fmt.num(tk.reasoning),
      input: fmt.num(tk.input),
      cacheRead: fmt.num(tk.cache && tk.cache.read),
      cacheWrite: fmt.num(tk.cache && tk.cache.write),
      created: fmt.num(t.created),
      firstToken: t.firstToken || null,
      streamed: t.streamed || null,
      completed: t.completed || null,
    };
  }

  // 分页拉全部消息的轻量条目(只留统计要用的字段), 按 created 升序
  function fetchAllLight(sessionId) {
    return (async function () {
      const byId = {};
      let cursor;
      let altCursor;
      for (let page = 0; page < 60; page++) {
        let path =
          "/api/session/" +
          Server.EncodeUri(sessionId) +
          "/message?limit=100&order=desc";
        if (cursor) path += "&cursor=" + Server.EncodeUri(cursor);
        const res = await Server.RequestAsync("GET", path);
        if (!res || !res.ok) {
          if (altCursor && altCursor !== cursor) {
            cursor = altCursor;
            altCursor = undefined;
            continue;
          }
          break;
        }
        const list = asList(res.json);
        if (list.length === 0) {
          if (altCursor && altCursor !== cursor) {
            cursor = altCursor;
            altCursor = undefined;
            continue;
          }
          break;
        }
        let added = 0;
        for (const m of list) {
          const lm = lightOf(m);
          if (lm.id && !byId[lm.id]) {
            byId[lm.id] = lm;
            added++;
          }
        }
        const cur = (res.json && res.json.cursor) || {};
        const primary = cur.next || cur.previous || undefined;
        const secondary = primary === cur.next ? cur.previous : cur.next;
        altCursor = secondary && secondary !== primary ? secondary : undefined;
        if (!primary || primary === cursor) break;
        if (added === 0) {
          if (altCursor && altCursor !== cursor) {
            cursor = altCursor;
            altCursor = undefined;
            continue;
          }
          break;
        }
        cursor = primary;
      }
      const all = Object.values(byId).sort(function (a, b) {
        return a.created - b.created;
      });
      let turns = 0;
      let steps = 0;
      for (const m of all) {
        if (m.type === "user") turns++;
        else if (m.type === "assistant") steps++;
      }
      return { list: all, turns: turns, steps: steps };
    })();
  }

  // 活动窗口(已有结果: 最新页里尚不存在于全量缓存的消息)并入全量表
  function mergeLight(list) {
    if (!fullList) return;
    const have = {};
    for (const m of fullList) have[m.id] = true;
    let added = false;
    for (const m of list) {
      const lm = lightOf(m);
      if (lm.id && !have[lm.id]) {
        fullList.push(lm);
        have[lm.id] = true;
        added = true;
        if (lm.type === "user") counts.turns++;
        else if (lm.type === "assistant") counts.steps++;
      }
    }
    if (added) {
      fullList.sort(function (a, b) {
        return a.created - b.created;
      });
    }
  }

  // 回合起点: 与客户端 input_index 一致(空闲标记分界, 无空闲标记时最近输入, 下标+1 为起点)
  function turnStartIndex(msgs) {
    let legacy = true;
    for (const m of msgs) {
      if (m.type === "idle") {
        legacy = false;
        break;
      }
    }
    let found = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.type === "idle") {
        return (found >= 0 ? found : i) + 1;
      }
      const isInput = m.type === "user" || m.type === "synthetic";
      if (!isInput) continue;
      if (legacy) return i + 1;
      found = i;
    }
    return found >= 0 ? found + 1 : 0;
  }

  async function fetchCtxUsage(enc) {
    try {
      let res = await Server.RequestAsync(
        "GET",
        "/api/experimental/session/" + enc + "/context/usage?topItems=0",
      );
      if (!res || !res.ok) {
        res = await Server.RequestAsync(
          "GET",
          "/api/experimental/session/" + enc + "/context/usage",
        );
      }
      if (!res || !res.ok) return null;
      const d = res.json && res.json.data ? res.json.data : res.json;
      const w = d && d.window;
      if (!w || !w.limit) return null;
      return { measured: fmt.num(w.measured), limit: fmt.num(w.limit) };
    } catch (e) {
      return null;
    }
  }

  async function fetchRaw(enc) {
    try {
      const res = await Server.RequestAsync(
        "GET",
        "/api/experimental/session/" + enc + "/context/raw",
      );
      if (!res || !res.ok) return null;
      const raw = res.json && res.json.data ? res.json.data : res.json;
      const agg = { system: 0, tools: 0, messages: 0 };
      const parts = (raw && raw.parts) || [];
      for (const p of parts) {
        if (p && p.slot in agg) agg[p.slot] += fmt.num(p.tokens);
      }
      return {
        system: agg.system,
        tools: agg.tools,
        messages: agg.messages,
        measured: raw && raw.measuredPrompt ? fmt.num(raw.measuredPrompt) : null,
      };
    } catch (e) {
      return null;
    }
  }

  async function refresh() {
    if (refreshing) return;
    let routed = null;
    try {
      routed = Sessions.Routed();
    } catch (e) {
      return;
    }
    if (!routed) {
      if (stats) {
        stats = null;
        changed.Fire();
      }
      countsFor = null;
      fullFor = null;
      fullList = null;
      rawFor = null;
      return;
    }
    refreshing = true;
    try {
      const sessionId = routed.id;
      const enc = Server.EncodeUri(sessionId);

      const infoRes = await Server.RequestAsync("GET", "/api/session/" + enc);
      const infoJson = infoRes && infoRes.ok ? infoRes.json : null;
      const info = infoJson && infoJson.data ? infoJson.data : infoJson;
      const t = (info && info.tokens) || {};
      const cacheRead = fmt.num(t.cache && t.cache.read);
      const cacheWrite = fmt.num(t.cache && t.cache.write);
      const prompt = fmt.num(t.input) + cacheRead + cacheWrite;
      const output = fmt.num(t.output);
      const hitPct = prompt > 0 ? (cacheRead / prompt) * 100 : null;

      const msgRes = await Server.RequestAsync(
        "GET",
        "/api/session/" + enc + "/message?limit=20&order=desc",
      );
      const list = msgRes && msgRes.ok ? asList(msgRes.json) : [];

      // 全量表: 会话切换时分页拉一次, 之后每轮把最新页的新消息并进来
      if (fullFor !== sessionId) {
        const fetched = await fetchAllLight(sessionId);
        fullList = fetched.list;
        counts = { turns: fetched.turns, steps: fetched.steps };
        if (fetched.list.length > 0) {
          countsFor = sessionId;
          fullFor = sessionId;
          rawFor = null;
          lastRawAt = 0;
        }
      } else {
        mergeLight(list);
      }

      const assistants = list
        .filter(function (m) {
          return msgRole(m) === "assistant";
        })
        .sort(function (a, b) {
          return fmt.num(msgInfo(b).time && msgInfo(b).time.created) -
            fmt.num(msgInfo(a).time && msgInfo(a).time.created);
        });
      const last = assistants[0];
      let rateText = "—";
      let rateTip = "";
      let lastPrompt = 0;
      let limit = null;
      let ctxMeasured = null;
      if (last) {
        const li = msgInfo(last);
        const lt = li.tokens || {};
        lastPrompt =
          fmt.num(lt.input) +
          fmt.num(lt.cache && lt.cache.read) +
          fmt.num(lt.cache && lt.cache.write);

        const modelRef = li.model || {};
        const providerId = modelRef.providerID || routed.usageProviderId || routed.providerId;
        const modelId = modelRef.id || routed.usageModelId || routed.modelId;
        if (providerId && modelId) {
          const mk = providerId + "/" + modelId;
          if (mk in limitCache) {
            limit = limitCache[mk];
          } else {
            try {
              const mi = Models.Get(providerId, modelId);
              limit = mi && mi.contextLimit ? mi.contextLimit : null;
            } catch (e) {
              limit = null;
            }
            limitCache[mk] = limit;
          }
        }
      }

      // 速率(对齐客户端 tokens_per_second): 任一步缺 streamed 则本轮无数率;
      // 本轮未完成时沿用上一轮速率(原生尾注只在整轮 stream 完后出现)
      if (fullList && fullList.length > 0) {
        const rateOf = function (steps) {
          let num = 0;
          let den = 0;
          let missing = false;
          for (const m of steps) {
            if (!m.streamed) missing = true;
            num += m.output + m.reasoning;
            if (m.streamed) den += Math.max(0, m.streamed - (m.firstToken || m.created));
          }
          return { num: num, denMs: den, missing: missing };
        };
        const start = turnStartIndex(fullList);
        const curSteps = fullList.slice(start).filter(function (m) {
          return m.type === "assistant";
        });
        const cur = rateOf(curSteps);
        const curLast = curSteps[curSteps.length - 1];
        const curFinished = !!(curLast && curLast.completed);
        if (curSteps.length > 0 && !cur.missing && cur.num > 0 && cur.denMs > 0) {
          stickyRate = cur.num / (cur.denMs / 1000);
          try { lastRateStore.Set(stickyRate); } catch (e) {}
          rateText = fmt.fmtRate(stickyRate);
          rateTip =
            I18n.T("rate.tipTurn", { tokens: fmt.fmtTokens(cur.num), seconds: (cur.denMs / 1000).toFixed(1) });
        } else {
          // 本轮进行中: 显示上一轮的速率(重启后也从全量消息历史算出, 不依赖内存)
          let shown = null;
          let shownTip = "";
          if (start > 0) {
            let prevEnd = start;
            while (prevEnd > 0) {
              const pm = fullList[prevEnd - 1];
              if (pm.type === "idle" || pm.type === "user" || pm.type === "synthetic") prevEnd--;
              else break;
            }
            const prevStart = prevEnd > 0 ? turnStartIndex(fullList.slice(0, prevEnd)) : 0;
            const prevSteps = fullList.slice(prevStart, prevEnd).filter(function (m) {
              return m.type === "assistant";
            });
            const prev = rateOf(prevSteps);
            if (prevSteps.length > 0 && !prev.missing && prev.num > 0 && prev.denMs > 0) {
              shown = prev.num / (prev.denMs / 1000);
              try { lastRateStore.Set(shown); } catch (e) {}
              shownTip =
                I18n.T("rate.tipPrevTurn", { tokens: fmt.fmtTokens(prev.num), seconds: (prev.denMs / 1000).toFixed(1) });
            }
          }
          if (shown === null) {
            const pageLight = list.map(lightOf).sort(function (a, b) { return a.created - b.created; });
            const pStart = turnStartIndex(pageLight);
            let pEnd = pStart;
            while (pEnd > 0) {
              const pm = pageLight[pEnd - 1];
              if (pm.type === "idle" || pm.type === "user" || pm.type === "synthetic") pEnd--;
              else break;
            }
            const pPrevStart = pEnd > 0 ? turnStartIndex(pageLight.slice(0, pEnd)) : 0;
            const pPrevSteps = pageLight.slice(pPrevStart, pEnd).filter(function (m) { return m.type === "assistant"; });
            const pPrev = rateOf(pPrevSteps);
            if (pPrevSteps.length > 0 && !pPrev.missing && pPrev.num > 0 && pPrev.denMs > 0) {
              shown = pPrev.num / (pPrev.denMs / 1000);
              shownTip = I18n.T("rate.tipPrevTurn", { tokens: fmt.fmtTokens(pPrev.num), seconds: (pPrev.denMs / 1000).toFixed(1) });
              try { lastRateStore.Set(shown); } catch (e) {}
            }
          }
          if (shown === null && stickyRate !== null) shown = stickyRate;
          if (shown !== null) {
            rateText = fmt.fmtRate(shown);
            rateTip = shownTip;
          }
        }
        if (rateText === "—" && lastRateText !== "—") {
          try {
            ConsoleSvc.Warn(
              "usage-panel rate unavailable: full=" + (fullList ? fullList.length : 0) +
              " start=" + start + " curSteps=" + curSteps.length +
              " curMissing=" + cur.missing + " curNum=" + cur.num +
              " curFinished=" + curFinished,
            );
          } catch (e) {}
        }
        lastRateText = rateText;
      }

      const usage = await fetchCtxUsage(enc);
      if (usage) {
        ctxMeasured = usage.measured;
        limit = usage.limit;
      }
      const ctxBase = ctxMeasured !== null ? ctxMeasured : lastPrompt;
      const ctxPct = limit && ctxBase > 0 ? Math.min(100, (ctxBase / limit) * 100) : null;

      let breakdown = stats && stats.sessionId === sessionId ? stats.breakdown : null;
      if (rawFor !== sessionId || Date.now() - lastRawAt > 30000) {
        const raw = await fetchRaw(enc);
        if (raw) {
          breakdown = raw;
          rawFor = sessionId;
          lastRawAt = Date.now();
          if (raw.measured) ctxMeasured = raw.measured;
        }
      }

      const next = {
        sessionId: sessionId,
        turns: counts.turns,
        steps: counts.steps,
        prompt: prompt,
        output: output,
        cacheRead: cacheRead,
        cacheWrite: cacheWrite,
        hitPct: hitPct,
        rateText: rateText,
        rateTip: rateTip,
        ctxPct: ctxPct,
        ctxMeasured: ctxMeasured,
        limit: limit,
        breakdown: breakdown,
      };
      const key = JSON.stringify(next);
      if (key !== lastKey) {
        lastKey = key;
        stats = next;
        changed.Fire();
      }
    } catch (e) {
      // 保留上一帧数据, 下一轮刷新周期会重试
    } finally {
      refreshing = false;
    }
  }

  try {
    I18n.Changed.Connect(function () {
      localeTick++;
      changed.Fire();
    });
  } catch (e) {}
  try {
    Sessions.RoutedChanged.Connect(function () {
      countsFor = null;
      fullFor = null;
      fullList = null;
      rawFor = null;
      lastRawAt = 0;
      task.spawn(refresh);
    });
  } catch (e) {}
  try {
    Sessions.Changed.Connect(function () {
      task.spawn(refresh);
    });
  } catch (e) {}

  task.spawn(async function () {
    while (true) {
      await refresh();
      await task.wait(2);
    }
  });

  function buildContextCard(s) {
    const pct = s.ctxPct !== null ? Math.round(s.ctxPct) : null;
    const header = ui.row({ justify: "between", w: "full", gap: 12 }, [
      ui.text(pct !== null ? I18n.T("card.contextUsed", { pct: pct }) : I18n.T("card.contextUsedPlain"), { size: 13 }),
      ui.text(
        s.ctxMeasured && s.limit
          ? "~" + fmt.fmtTokens(s.ctxMeasured) + " / " + fmt.fmtTokens(s.limit)
          : "",
        { size: 12, color: "text-weak" },
      ),
    ]);
    const cardStyle = {
      gap: 10,
      pad: 12,
      w: "full",
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
      radius: 12,
    };
    const b = s.breakdown;
    if (!b) {
      return ui.col(cardStyle, [
        header,
        ui.text(I18n.T("card.breakdownLoading"), { size: 12, color: "text-weak" }),
      ]);
    }
    const children = [header];
    const segs = [];
    for (const c of CATS) {
      const v = fmt.num(b[c.slot]);
      if (v > 0) segs.push(ui.box({ grow: v, h: 6, fill: ui.hex(c.color), radius: 3 }));
    }
    // 剩余上下文单独成段(浅色), 条形图按窗口上限比例而不是归一化铺满
    const remain = s.limit && s.ctxMeasured ? Math.max(0, fmt.num(s.limit) - fmt.num(s.ctxMeasured)) : 0;
    if (remain > 0) segs.push(ui.box({ grow: remain, h: 6, fill: "surface-4", radius: 3 }));
    if (segs.length > 0) children.push(ui.row({ gap: 2, w: "full" }, segs));
    for (const c of CATS) {
      const v = fmt.num(b[c.slot]);
      children.push(
        ui.row({ justify: "between", w: "full", gap: 8 }, [
          ui.row({ gap: 8 }, [
            ui.box({ w: 8, h: 8, fill: ui.hex(c.color), radius: 2 }),
            ui.text(I18n.T(c.key), { size: 12 }),
          ]),
          ui.text("~" + fmt.fmtTokens(v), { size: 12, color: "text-weak" }),
        ]),
      );
    }
    children.push(ui.divider({}));
    children.push(
      ui.row({ justify: "between", w: "full", gap: 8 }, [
        ui.text(I18n.T("metric.total"), { size: 12, color: "text-weak" }),
        ui.text("~" + fmt.fmtTokens(s.prompt + s.output) + " tok", { size: 12 }),
      ]),
    );
    children.push(
      ui.row({ justify: "between", w: "full", gap: 8 }, [
        ui.text(I18n.T("metric.input"), { size: 12, color: "text-weak" }),
        ui.text("~" + fmt.fmtTokens(s.prompt) + " tok", { size: 12 }),
      ]),
    );
    children.push(
      ui.row({ justify: "between", w: "full", gap: 8 }, [
        ui.text(I18n.T("metric.output"), { size: 12, color: "text-weak" }),
        ui.text("~" + fmt.fmtTokens(s.output) + " tok", { size: 12 }),
      ]),
    );
    children.push(
      ui.row({ justify: "between", w: "full", gap: 8 }, [
        ui.text(I18n.T("metric.cacheRead"), { size: 12, color: "text-weak" }),
        ui.text("~" + fmt.fmtTokens(s.cacheRead || 0) + " tok", { size: 12 }),
      ]),
    );
    children.push(
      ui.row({ justify: "between", w: "full", gap: 8 }, [
        ui.text(I18n.T("metric.cacheWrite"), { size: 12, color: "text-weak" }),
        ui.text("~" + fmt.fmtTokens(s.cacheWrite || 0) + " tok", { size: 12 }),
      ]),
    );
    children.push(
      ui.row({ justify: "between", w: "full", gap: 8, help: s.rateTip ? s.rateTip : undefined }, [
        ui.text(I18n.T("metric.rate"), { size: 12, color: "text-weak" }),
        ui.text(s.rateText + " tok/s", { size: 12 }),
      ]),
    );
    children.push(
      ui.row({ justify: "between", w: "full", gap: 8 }, [
        ui.text(I18n.T("metric.session"), { size: 12, color: "text-weak" }),
        ui.text(I18n.T("metric.turnsSteps", { turns: s.turns, steps: s.steps }), { size: 12 }),
      ]),
    );
    return ui.col(cardStyle, children);
  }

  ctx.AddComposerPill({
    id: "usage-pill",
    order: 10,
    show: function (props) {
      const s = stats;
      if (!s || (props.sessionId && s.sessionId !== props.sessionId)) return null;
      const hitText = s.hitPct !== null ? Math.round(s.hitPct) + "%" : "—";
      const parts = [];
      if (s.ctxPct !== null) parts.push(Math.round(s.ctxPct) + "%");
      parts.push(I18n.T("pill.cacheHit", { hit: hitText }));
      parts.push(s.rateText + " tok/s");
      const label = parts.join(" · ");
      let icon;
      if (s.ctxPct !== null) {
        const bucket = Math.min(100, Math.max(0, Math.round(s.ctxPct / 10) * 10));
        icon = "pie-" + bucket;
      }
      return { label: label, icon: icon, title: label };
    },
    renderMenu: function (view, props) {
      const s = stats;
      if (!s || (props.sessionId && s.sessionId !== props.sessionId)) return null;
      const version = changed.Version() + ":" + (props.sessionId || "") + ":" + localeTick;
      return view.Memo("pill-menu", version, function () {
        return buildContextCard(s);
      });
    },
  });


});

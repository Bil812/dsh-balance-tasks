window.__ModuleLoader__.load({
  id: "dsh-balance-tasks",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require("react");

    const ZH = typeof navigator !== "undefined" && /^zh/i.test(navigator.language || "");

    function fmtCountdown(s) {
      if (s <= 0) return "0:00";
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const sec = s % 60;
      return (h > 0 ? h + ":" : "") + String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0");
    }

    function fmtTokens(n) {
      if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return null;
      if (n < 1e3) return String(n);
      if (n < 1e6) return (n / 1e3).toFixed(n >= 100e3 ? 0 : 1) + "K";
      return (n / 1e6).toFixed(1) + "M";
    }

    function tierText(data) {
      if (!data) return "—";
      const name = data.tier === "peak" ? (ZH ? "峰时" : "Peak") : (ZH ? "谷时" : "Off-peak");
      return name + " · " + fmtCountdown(data.tierSecondsLeft || 0) + (ZH ? "后切换" : " left");
    }

    function BalanceCard() {
      const [state, setState] = React.useState({ loading: true, error: null, data: null });

      const refresh = React.useCallback(function (force) {
        setState(function (prev) { return { ...prev, loading: true }; });
        fetch("/api/balance-tasks" + (force ? "?refresh=1" : ""), { cache: "no-store" })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            setState({
              loading: false,
              error: d && d.ok === false ? (d.error || "error") : null,
              data: d && d.ok ? d : null
            });
          })
          .catch(function (e) {
            setState({ loading: false, error: String(e && e.message ? e.message : e), data: null });
          });
      }, []);

      React.useEffect(function () {
        refresh(false);
        // 智能刷新：30s 轮询 + 切回标签页时立即刷新（上下文增长后估算实时更新）
        const t = setInterval(function () { refresh(false); }, 30000);
        function onVisible() {
          if (document.visibilityState === "visible") refresh(false);
        }
        document.addEventListener("visibilitychange", onVisible);
        return function () {
          clearInterval(t);
          document.removeEventListener("visibilitychange", onVisible);
        };
      }, [refresh]);

      const data = state.data;
      const b = data && data.balance;

      const cardStyle = {
        position: "fixed", right: "16px", bottom: "16px", zIndex: 9999,
        pointerEvents: "auto", cursor: "pointer", userSelect: "none",
        background: "var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-3, rgba(24,26,32,0.92)))",
        color: "var(--dsw-alias-label-primary, #eee)",
        border: "1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.1))",
        borderRadius: "12px", padding: "10px 12px", minWidth: "210px", maxWidth: "280px",
        fontSize: "12px", lineHeight: "1.6", boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
        fontFamily: "inherit"
      };
      const row = { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px" };
      const muted = { color: "var(--dsw-alias-label-secondary, rgba(255,255,255,0.6))" };
      const num = { fontWeight: 600, whiteSpace: "nowrap" };
      let title = ZH
        ? "DeepSeek 余额与剩余任务（点击刷新）"
        : "DeepSeek balance & remaining tasks (click to refresh)";

      function Row(props) {
        return React.createElement("div", { style: row }, [
          React.createElement("span", { key: "k", style: muted }, props.k),
          React.createElement("span", { key: "v", style: num }, props.v)
        ]);
      }

      let body = null;
      if (state.loading && state.data === null) {
        body = React.createElement("div", { style: muted }, ZH ? "加载中…" : "Loading…");
      } else if (state.error !== null) {
        body = React.createElement("div", null, [
          React.createElement("div", { key: "e", style: { color: "#e06c75" } }, ZH ? "余额查询失败" : "Balance query failed"),
          React.createElement("div", { key: "m", style: muted }, state.error)
        ]);
      } else {
        const per = Array.isArray(data.perModel) ? data.perModel : [];
        const KNOWN = ["deepseek-v4-flash", "deepseek-v4-pro"];
        // 固定显示 Flash + Pro 两行：有数据的用账本，没数据的显示"暂无用量"
        const byModel = {};
        per.forEach(function (m) { byModel[m.model] = m; });
        const displayModels = KNOWN.slice();
        per.forEach(function (m) {
          if (KNOWN.indexOf(m.model) === -1) displayModels.push(m.model);
        });
        const modelLabel = function (m) {
          if (m === "deepseek-v4-flash") return "Flash";
          if (m === "deepseek-v4-pro") return "Pro";
          const parts = String(m).split("-");
          return parts.length > 1 ? parts[parts.length - 1] : m;
        };
        const rows = [];
        rows.push(React.createElement(Row, {
          key: "bal",
          k: ZH ? "余额" : "Balance",
          v: b ? b.totalBalance.toFixed(2) + " " + b.currency : "—"
        }));
        rows.push(React.createElement(Row, { key: "tier", k: ZH ? "档位" : "Tier", v: tierText(data) }));
        // 卡片悬停详情：统一口径（当前上下文 + 历史平均单任务消耗 → 逐任务计价）
        let detailLines = [];
        displayModels.forEach(function (model) {
          const m = byModel[model];
          if (!m) return;
          const label = modelLabel(model);
          const ctx = fmtTokens(m.contextTokens);
          const parts = [];
          // 唯一口径：价格 = 平均新增×miss + 当前上下文×hit + 平均输出×out → 逐任务累加
          if (m.remainingTasks !== null) {
            parts.push((ZH ? "统一估算" : "unified") + ": " + (ZH ? "约 " : "≈ ") + m.remainingTasks + (ZH ? " 个" : " tasks"));
          }
          if (m.nextTaskCost !== null) {
            const costParts = [(ZH ? "下一任务 ¥" : "next ¥") + m.nextTaskCost.toFixed(4)];
            if (ctx !== null) costParts.push((ZH ? "上下文 " : "ctx ") + ctx);
            if (m.growthPerTask) costParts.push("+" + fmtTokens(m.growthPerTask) + "/" + (ZH ? "任务" : "task"));
            if (m.avgOutputPerTask) costParts.push((ZH ? "输出 " : "out ") + fmtTokens(m.avgOutputPerTask) + "/" + (ZH ? "任务" : "task"));
            parts.push(costParts.join(" · "));
          }
          if (m.avgTokensPerTask || m.avgCostPerTask) {
            const histParts = [];
            if (m.avgTokensPerTask) histParts.push((ZH ? "历史平均 " : "avg ") + fmtTokens(m.avgTokensPerTask) + " " + (ZH ? "tok/个" : "tok/task"));
            if (m.avgCostPerTask) histParts.push("¥" + m.avgCostPerTask.toFixed(4) + "/" + (ZH ? "个" : "task"));
            parts.push(histParts.join(" · "));
          }
          if (parts.length > 0) detailLines.push(label + ": " + parts.join("；"));
        });
        const detailTitle = detailLines.length > 0
          ? title + "\n" + detailLines.join("\n")
          : title;

        displayModels.forEach(function (model, i) {
          const m = byModel[model];
          const label = modelLabel(model);
          let v;
          if (m && m.remainingTasks !== null) {
            // 统一口径：当前上下文 + 历史平均 → 逐任务计价 → 剩余任务数
            v = (ZH ? "约 " : "≈ ") + m.remainingTasks + (ZH ? " 个任务" : " tasks");
          } else if (m && m.sessions > 0) {
            v = ZH ? "数据不足" : "n/a";
          } else {
            v = ZH ? "暂无用量" : "no usage";
          }
          rows.push(React.createElement(Row, { key: "m" + i, k: label, v: v }));
        });
        body = React.createElement("div", null, rows);
        title = detailTitle;
      }

      return React.createElement("div", { style: cardStyle, title: title, onClick: function () { refresh(true); } }, body);
    }

    function apply(ctx) {
      ctx.slots.inject("shell.overlay", function () {
        return ctx.slots.register(
          { name: "shell.overlay", id: "balance-tasks-card", order: 100, label: "Balance & tasks" },
          BalanceCard
        );
      });
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    return module.exports;
  }
});

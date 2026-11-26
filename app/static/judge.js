/* 评委派单页：逐行提交与“核对原派单”。
 *
 * 原则：
 *  - 提交只改这一行，其他行（包括已填好的草稿）一律不动；
 *  - 等待回执时只禁用这一行，其他行照常填写/提交；
 *  - 回执丢失时保留输入，引导评委点“核对”；
 *  - 核对只查询这张原派单：仍待评 -> 允许重试；已收分 -> 显示库里的分数；
 *    已作废 -> 原行提示并停用提交（改派的新单另行填写）。
 */
(function () {
  "use strict";

  var table = document.getElementById("orders-table");
  if (!table || !window.fetch) return;

  var DRAFT_PREFIX = "judge-drafts:" + location.pathname + ":";

  function draftKey(row) {
    return DRAFT_PREFIX + row.getAttribute("data-assignment-id");
  }

  function saveDrafts() {
    try {
      table.querySelectorAll("tr").forEach(function (row) {
        var input = row.querySelector("input[name=score]");
        if (!input) return;
        if (input.value.trim()) {
          sessionStorage.setItem(draftKey(row), input.value);
        } else {
          sessionStorage.removeItem(draftKey(row));
        }
      });
    } catch (e) { /* 私密模式等场景下忽略 */ }
  }

  function restoreDrafts() {
    try {
      table.querySelectorAll("tr").forEach(function (row) {
        var input = row.querySelector("input[name=score]");
        if (!input) return;
        var saved = sessionStorage.getItem(draftKey(row));
        if (saved !== null && !input.value) input.value = saved;
      });
    } catch (e) { /* 忽略 */ }
  }

  function clearDraft(row) {
    try {
      sessionStorage.removeItem(draftKey(row));
    } catch (e) { /* 忽略 */ }
  }

  // 本页所有草稿在输入时持久化：行内更新、刷新、切页再回来都不会丢。
  table.addEventListener("input", function (event) {
    if (event.target && event.target.name === "score") saveDrafts();
  });
  window.addEventListener("beforeunload", saveDrafts);
  restoreDrafts();

  function fmtScore(value) {
    var n = Number(value);
    if (!isFinite(n)) return String(value);
    return String(parseFloat(n.toFixed(2)));
  }

  function cells(row) {
    return {
      status: row.querySelector(".row-status"),
      score: row.querySelector(".row-score"),
      time: row.querySelector(".row-time")
    };
  }

  function notice(row, tone, text) {
    var box = row.querySelector(".row-msg");
    if (!box) {
      var c = cells(row);
      var extra = document.createElement("div");
      extra.className = "row-msg";
      c.score.appendChild(extra);
      box = extra;
    }
    box.className = "row-msg" + (tone ? " " + tone : "");
    box.textContent = tone ? text : "";
  }

  function setBusy(row, busy, allowRetry) {
    var form = row.querySelector(".score-form");
    if (!form) return;
    var input = form.querySelector("input[name=score]");
    var submit = form.querySelector("button[type=submit]");
    var check = form.querySelector(".js-check");
    if (input) input.disabled = busy;
    if (submit) {
      submit.disabled = busy || allowRetry === false;
      submit.textContent = busy ? "提交中…" : "提交分数";
    }
    if (check) check.disabled = busy;
  }

  function renderScored(row, data, text) {
    var c = cells(row);
    clearDraft(row);
    row.setAttribute("data-state", "scored");
    row.classList.remove("row-danger");
    if (c.status) {
      c.status.innerHTML =
        '<span class="badge scored">已交分 · 有效</span>';
    }
    if (c.score) {
      c.score.innerHTML =
        '<span class="sc" style="font-weight:700;color:var(--ok)">' +
        fmtScore(data.score) + "</span>" +
        ' <span class="help">（不可重复提交）</span>';
    }
    if (c.time) c.time.textContent = data.submitted_at || "—";
    notice(row, "ok", text ||
      "已收分 " + fmtScore(data.score) + "（以库中记录为准，不可重复提交）");
  }

  function renderVoided(row, data) {
    var c = cells(row);
    clearDraft(row);
    row.setAttribute("data-state", "voided");
    row.classList.add("row-voided");
    row.classList.remove("row-danger");
    var label = data.void_reason_label || data.void_reason || "";
    if (c.status) {
      c.status.innerHTML =
        '<span class="badge voided">已作废' +
        (label ? " · " + escapeHtml(label) : "") + "</span>";
    }
    if (c.score) {
      c.score.innerHTML = '<span class="kv">旧单已作废，提交的分数被拒收' +
        "</span>";
    }
    if (c.time) c.time.textContent = data.voided_at || "—";
    notice(row, "err",
      "原派单已作废" + (label ? "（" + label + "）" : "") +
      "，本行提交已停用；改派的新单会出现在派单页，请刷新后另行填写。");
  }

  function renderPending(row, text) {
    var c = cells(row);
    row.setAttribute("data-state", "pending");
    setBusy(row, false, true);
    notice(row, "ok", text ||
      "原派单仍有效且待评，可以重试。（提交前请确认分数。）");
  }

  function markUnknown(row, text) {
    row.setAttribute("data-state", "unknown");
    setBusy(row, false, false);  // 保留输入，但先停用提交，要求核对
    notice(row, "warn", text ||
      "未收到服务器回执，输入已保留。请点“核对”查询这张原派单的真实状态；" +
      "确认仍待评后才能重试。");
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (ch) {
      return {"&": "&amp;", "<": "&lt;", ">": "&gt;",
              '"': "&quot;", "'": "&#39;"}[ch];
    });
  }

  function parseResponse(resp, text) {
    var data = null;
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = null;
    }
    return {status: resp.status, ok: resp.ok, data: data};
  }

  function handleSubmitResponse(row, res) {
    var data = res.data;
    if (res.ok && data && data.ok) {
      renderScored(row, data, "✅ 派单 #" + data.assignment_id + " 已收分 " +
        fmtScore(data.score) + "；其他行的草稿未受影响。");
      return;
    }
    if (!data) {
      markUnknown(row, "回执无法识别（HTTP " + res.status +
        "），输入已保留。请点“核对”确认原派单状态。");
      return;
    }
    var code = data.code || "";
    if (code === "already_scored") {
      renderScored(row, data,
        "这张单已经收过分（" + fmtScore(data.score) + "），" +
        "以库中记录为准，本行不可重复提交。");
      return;
    }
    if (code === "assignment_voided") {
      renderVoided(row, data);
      return;
    }
    if (code === "assignment_not_found") {
      row.setAttribute("data-state", "voided");
      setBusy(row, false, false);
      notice(row, "err", "这张原派单已不存在，本行提交停用。");
      return;
    }
    if (code === "invalid_score" || code === "score_out_of_range") {
      setBusy(row, false, true);  // 输入保留，改成合法分数后可再提交
      notice(row, "err", data.error || "分数不合法，请修改后重试。");
      return;
    }
    // 写库失败 / 状态不明：不臆断结果，保留输入并要求核对
    markUnknown(row, (data.error || "服务器未能确认结果（HTTP " +
      res.status + "），输入已保留。") +
      " 请点“核对”查询原派单真实状态后再决定是否重试。");
  }

  function submitForm(form) {
    var row = form.closest("tr");
    var input = form.querySelector("input[name=score]");
    if (!input || !input.value.trim()) {
      notice(row, "err", "请先填写分数（0–100）。");
      return;
    }
    // 先取表单数据，再禁用它（被禁用的控件不会进入 FormData）
    var payload = new FormData(form);
    setBusy(row, true, true);
    notice(row, "info", "正在提交，等待回执…（其他行可继续填写/提交）");
    fetch(form.action, {
      method: "POST",
      body: payload,
      headers: {"X-Requested-With": "fetch", "Accept": "application/json"},
      credentials: "same-origin"
    }).then(function (resp) {
      return resp.text().then(function (text) {
        return parseResponse(resp, text);
      });
    }).then(function (res) {
      handleSubmitResponse(row, res);
    }).catch(function () {
      markUnknown(row);
    });
  }

  function checkRow(row, url) {
    var btn = row.querySelector(".js-check");
    if (btn) btn.disabled = true;
    notice(row, "info", "正在核对原派单 #" +
      row.getAttribute("data-assignment-id") + "…（只查这一张单）");
    fetch(url, {
      headers: {"X-Requested-With": "fetch", "Accept": "application/json"},
      credentials: "same-origin",
      cache: "no-store"
    }).then(function (resp) {
      return resp.text().then(function (text) {
        return parseResponse(resp, text);
      });
    }).then(function (res) {
      if (btn) btn.disabled = false;
      var data = res.data || {};
      if (data.state === "scored") {
        renderScored(row, data,
          "核对结果：原派单仍有效且已收分，库中分数 " +
          fmtScore(data.score) + "（显示库里的分数，本行已停用提交）。");
      } else if (data.state === "voided") {
        renderVoided(row, data);
        notice(row, "err",
          "核对结果：原派单已作废，分数被拒收，本行提交已停用。" +
          "改派的新单会出现在本派单页，请刷新后另行填写。");
      } else if (data.state === "pending") {
        renderPending(row,
          "核对结果：原派单仍有效且待评，可以重试。已保留你填的输入。");
      } else {
        // 404 missing / 未知
        setBusy(row, false, false);
        row.setAttribute("data-state", "unknown");
        notice(row, "err", (data.error || "核对失败（HTTP " + res.status +
          "）") + " 输入已保留，请重新核对或联系组委会。");
      }
    }).catch(function () {
      if (btn) btn.disabled = false;
      setBusy(row, false, false);
      notice(row, "warn",
        "核对请求也未能完成，网络似乎不可用；输入已保留，请稍后重试核对。");
    });
  }

  table.addEventListener("submit", function (event) {
    var form = event.target;
    if (!form.classList || !form.classList.contains("score-form")) return;
    event.preventDefault();
    submitForm(form);
  });

  table.addEventListener("click", function (event) {
    var btn = event.target.closest(".js-check");
    if (!btn) return;
    var row = btn.closest("tr");
    if (row) checkRow(row, btn.getAttribute("data-check-url"));
  });

  // 服务端渲染的整页回退（无 JS 表单提交后回到本页）：
  // 只在该行展示提示，并恢复其他行的草稿。
  var preset = document.getElementById("row-notice-data");
  if (preset) {
    var notices = {};
    try { notices = JSON.parse(preset.textContent); } catch (e) { notices = {}; }
    Object.keys(notices).forEach(function (aid) {
      var row = table.querySelector('tr[data-assignment-id="' + aid + '"]');
      if (!row) return;
      var item = notices[aid] || {};
      var state = item.state || {};
      if (state.state === "scored") {
        renderScored(row, state, "✅ 派单 #" + aid + " 已收分 " +
          fmtScore(state.score) + "。");
      } else if (state.state === "voided") {
        renderVoided(row, state);
      } else if (state.state === "pending") {
        notice(row, "err", (item.message || "") +
          " 请核对后重试。");
      }
    });
  }
})();

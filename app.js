import { githubConfig } from "./github-config.js?v=20261205215721";
import {
  decodeFile, encodeFile, expiredOperation, forgetPassphrase, githubStore, openSession, openSnapshot,
  prepareOperation, readOperation, refreshOperation, rememberedPassphrase, removeSavedOperation,
  rememberPassphrase, savedOperations, savedSnapshot, saveOperation, saveSnapshot, sendOperation,
} from "./outside-store.mjs?v=20261205215721";

const $ = selector => document.querySelector(selector);
const screen = $("#screen");
const navigation = Array.from(document.querySelectorAll("[data-view]"));
const views = new Set(navigation.map(button => button.dataset.view));
const initialView = new URLSearchParams(location.search).get("view");
const decoder = new TextDecoder();
const contextFields = [
  ["what", "何の話か"],
  ["why_now", "なぜ今か"],
  ["recommendation", "おすすめ"],
  ["if_declined", "断るとどうなるか"],
];
const stages = [
  ["requested", "頼んだ"],
  ["running", "動いている"],
  ["returned", "返ってきた"],
];
const choices = [
  ["yes", "はい", "primary"],
  ["no", "いいえ", "secondary"],
  ["reply", "一言", "secondary"],
  ["later", "あとで", "plain"],
];
const dispatchLabels = { done: "返ってきた", waiting: "確認待ち", error: "失敗した" };

let view = views.has(initialView) ? initialView : "today";
let selectedQuestionId;
let reportsOpen;
let session;
let snapshot;
let updatedAt;
let rendered = "";
let working = false;
let operations = [];
let remoteQueue = new Set();

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content != null) node.textContent = content;
  return node;
}

function button(text, className, run) {
  const node = element("button", className, text);
  node.type = "button";
  node.addEventListener("click", run);
  return node;
}

function status(text = "", error = false, field = "#connection-state") {
  const node = $(field);
  node.hidden = !text;
  node.textContent = text;
  node.dataset.error = String(error);
}

function safeStorage(write) {
  try {
    write();
    return true;
  } catch {
    status("この端末に保存できません。画面を閉じる前に送信結果を確かめてください。", true, "#storage-state");
    return false;
  }
}

function replaceOperation(operation) {
  const existing = operations.find(item => item.id === operation.id);
  if (existing?.result && !operation.result) return;
  operations = [operation, ...operations.filter(item => item.id !== operation.id)]
    .sort((a, b) => b.id.localeCompare(a.id));
  return safeStorage(() => saveOperation(operation));
}

function printSync() {
  const date = Date.parse(updatedAt);
  const minutes = Math.floor(Math.max(0, Date.now() - date) / 60000);
  $("#last-update").textContent = "Mac の最終更新：" +
    (Number.isFinite(minutes) ? minutes + "分前" : "写しを待っています");
  const pending = new Set(remoteQueue);
  for (const item of operations) {
    if (item.result) pending.delete(item.id);
    else if (item.sent) pending.add(item.id);
  }
  $("#pending-count").textContent = "Mac の反映待ち " + pending.size + "件";
}

function pruneOperations() {
  const now = Date.now();
  const retained = operations.filter(item => {
    if (!expiredOperation(item, now)) return true;
    safeStorage(() => removeSavedOperation(item.id));
    return false;
  });
  if (retained.length !== operations.length) operations = retained;
}

function heading(title, count) {
  const node = element("header", "screen-heading");
  node.append(element("h1", "", title));
  if (Number.isInteger(count)) node.append(element("small", "", count + "件"));
  return node;
}

function caption(card, project = false) {
  const node = element("span", "task-caption");
  if (card.who) node.append(element("span", "", card.who));
  if (Number.isFinite(card.minutes)) {
    node.append(
      element("span", "", card.minutes + "分以内"),
      ...(card.provisional ? [element("span", "provisional", "仮")] : []),
    );
  }
  if (project && card.project) node.append(element("span", "project-name", card.project));
  return node;
}

function faceLines(fields) {
  const list = element("dl", "context card-face");
  list.dataset.cardSummary = "";
  for (const [label, text] of fields) {
    const row = element("div");
    const description = element("dd", "", Array.isArray(text) ? undefined : text);
    if (Array.isArray(text)) {
      const lines = element("ul", "answer-lines");
      for (const line of text) lines.append(element("li", "", line));
      description.append(lines);
    }
    row.append(element("dt", "", label), description);
    list.append(row);
  }
  return list;
}

function showPurpose(card) {
  if (!card.purpose) return null;
  const line = element("p", "card-purpose", "目的：" + card.purpose + "の一部");
  line.dataset.cardPurpose = "";
  return line;
}

function cardDetails(card, body, fields = [], bodyLabel = "材料") {
  const details = element("details", "material");
  details.append(element("summary", "", "詳しく見る"));
  if (fields.length) {
    const context = faceLines(fields);
    context.removeAttribute("data-card-summary");
    details.append(context);
  }
  if (body) details.append(element("h3", "", bodyLabel), element("p", "text-body", body));
  if (card.related?.length) {
    const list = element("ul", "related-cards");
    for (const title of card.related) list.append(element("li", "", title));
    details.append(element("h3", "", "同じ目的の札"), list);
  }
  return details;
}

function taskRow(card, lead = false) {
  const article = element("article", lead ? "task task-row lead" : "task task-row");
  const firstLine = card.body?.split("\n").find(line => line.trim()) || card.title;
  const summary = faceLines([["できたら", card.done || firstLine], ["次の一手", card.next || firstLine]]);
  article.append(element("h3", "task-title", card.title), summary, caption(card, true));
  const purpose = showPurpose(card);
  if (purpose) article.append(purpose);
  article.append(cardDetails(card, card.body || firstLine));
  return article;
}

function taskGroup(title, rows, lead = false) {
  const group = element("section", "group");
  group.append(element("h2", "group-title", title));
  for (const row of rows) group.append(taskRow(row, lead));
  return group;
}

function showToday() {
  const { lead, rest } = snapshot.today;
  const activity = element("div", "activity");
  activity.setAttribute("aria-label", "返事待ちの様子");
  for (const [key, label] of stages.slice(1)) {
    const chip = button(label + " " + snapshot.waiting[key].length, "", () => {
      navigate("waiting");
      document.getElementById("stage-" + key)?.scrollIntoView({ block: "nearest" });
    });
    activity.append(chip);
  }
  screen.append(heading("今日"), activity);
  if (lead.length) screen.append(taskGroup("今やる札", lead.slice(0, 1), true));
  if (lead.length > 1) screen.append(taskGroup("次の作業", lead.slice(1)));
  if (rest.length) screen.append(taskGroup("そのあと", rest));
  if (!lead.length && !rest.length) screen.append(element("p", "empty", "いま着手できる札はありません。"));
}

function blockQuestion(operation) {
  if (operation.result?.status === "failed") return false;
  if (operation.payload.choice !== "later" || !operation.result) return true;
  const tomorrow = new Date(Number(operation.id.slice(0, 13)));
  tomorrow.setHours(24, 0, 0, 0);
  return Date.now() < Number(tomorrow);
}

function openQuestions() {
  const waitingForMac = new Set(operations.filter(blockQuestion).map(item => item.payload.questionId));
  return snapshot.questions.filter(question => !waitingForMac.has(question.id));
}

function isReport(question) {
  return Boolean(question.returned || question.dispatch);
}

function receiptMessage(item) {
  if (!item.result) return item.sent ? "送った・Mac で反映待ち" : "送信を確認できませんでした。";
  if (item.result.status === "done") return "済";
  if (item.result.status === "mac") return "Mac で押す";
  return item.result.reason ? "失敗：" + item.result.reason : "失敗";
}

function latestOperation() {
  const kind = view === "add" ? "add" : "answer";
  return operations.find(item => item.payload.kind === kind);
}

function showReceipt() {
  const node = $("#receipt-status");
  const retry = $("#receipt-retry");
  const history = $("#receipt-history");
  if (!node || !retry || !history) return;
  const latest = latestOperation();
  node.textContent = working ? "送信中…" : latest ? receiptMessage(latest) : "";
  node.dataset.error = String(Boolean(!working && latest && (!latest.sent || latest.result?.status === "failed")));
  retry.hidden = !latest || latest.sent || Boolean(latest.result);
  retry.disabled = working;

  const previous = latest ? operations.filter(item => item.payload.kind === latest.payload.kind && item !== latest) : [];
  history.hidden = !previous.length;
  const list = history.querySelector("ul");
  const time = new Intl.DateTimeFormat("ja", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  list.replaceChildren(...previous.map(item => {
    const row = element("li");
    row.append(element("span", "", time.format(Number(item.id.slice(0, 13)))),
      element("span", "", receiptMessage(item)));
    if (!item.sent && !item.result) {
      const send = button("もう一度送る", "secondary", () => void submit(item.payload, item));
      send.disabled = working;
      row.append(send);
    }
    return row;
  }));
}

function receiptNodes() {
  const line = element("p", "inline-status receipt-status");
  line.id = "receipt-status";
  line.setAttribute("role", "status");
  const retry = button("もう一度送る", "secondary receipt-retry", () => {
    const operation = latestOperation();
    if (operation) void submit(operation.payload, operation);
  });
  retry.id = "receipt-retry";
  retry.hidden = true;
  const history = element("details", "receipt-history");
  history.id = "receipt-history";
  history.hidden = true;
  history.append(element("summary", "", "送った履歴"), element("ul"));
  return [line, retry, history];
}

function addAnswerForm(card, question, choice) {
  card.querySelector("form")?.remove();
  const reason = choice === "no";
  const feedback = choice === "meh";
  const form = element("form", "inline-form");
  const input = element("input");
  const prompt = reason ? "断る理由" : feedback ? "返事への意見（任意）" : "一言で返す";
  input.setAttribute("aria-label", prompt);
  input.placeholder = prompt;
  input.required = !feedback;
  input.maxLength = reason ? 160 : 420;
  const send = element("button", "secondary", reason ? "いいえを送る" : feedback ? "意見を送る" : "送る");
  send.type = "submit";
  form.append(input, send);
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (feedback || input.value.trim()) {
      void submit({ kind: "answer", questionId: question.id, choice, reason: input.value.trim() }, undefined, input);
    }
  });
  card.append(form);
  input.focus();
}

function dispatchFace(card, question, body, headingTag) {
  const { status, summary, nextAction, report } = question.dispatch;
  card.dataset.dispatchStatus = status;
  card.append(element("p", "dispatch-status", dispatchLabels[status]),
    element(headingTag, headingTag === "h3" ? "task-title" : "", report?.title || question.title));
  if (report) {
    const files = element("ul", "report-deliverables");
    for (const file of report.deliverables ?? []) {
      const row = element("li", "", file.name);
      const url = safeReportUrl(file.url);
      if (url) {
        const open = element("a", "plain", "開く");
        open.href = url;
        open.target = "_blank";
        open.rel = "noopener noreferrer";
        open.setAttribute("aria-label", file.name + "を開く");
        row.append(open);
      } else row.append(element("small", "action-hint", "Mac で開く"));
      files.append(row);
    }
    const face = faceLines([
      ["できた物", files.childElementCount ? "" : summary.length ? summary : "要点を AI が作り中"],
      ["見てほしい所", report.look?.length ? report.look : "成果が依頼どおりかを確かめる。"],
    ]);
    if (files.childElementCount) face.querySelector("dd").replaceChildren(files);
    card.append(face);
  } else card.append(faceLines([
      ["AI の答え", summary.length ? summary : "要点を AI が作り中"],
      ["次にあなたがやること", nextAction || "なし"],
  ]));
  const purpose = showPurpose(question);
  if (purpose) card.append(purpose);
  if (body || question.related?.length) card.append(cardDetails(question, body, [], "AI の返事"));
}

function safeReportUrl(value) {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch { /* A missing address can be opened on the Mac. */ }
}

function dispatchActions(card, question) {
  const actions = element("div", "dispatch-actions");
  for (const [index, { choice, label, hint, macOnly }] of question.dispatch.actions.entries()) {
    if (choice === "good" || choice === "revise") {
      const form = element("form", "inline-form report-answer");
      const input = element("input");
      const required = choice === "revise";
      const prompt = required ? "直してほしい所（必須）" : "どこが良かった？（任意）";
      input.setAttribute("aria-label", prompt);
      input.placeholder = prompt;
      input.required = required;
      input.maxLength = 420;
      const action = element("button", index === 0 ? "primary" : "secondary", label);
      action.type = "submit";
      action.dataset.choice = choice;
      action.disabled = required;
      input.addEventListener("input", () => { action.disabled = working || required && !input.value.trim(); });
      form.addEventListener("submit", event => {
        event.preventDefault();
        if (!required || input.value.trim()) {
          void submit({ kind: "answer", questionId: question.id, choice, reason: input.value.trim() }, undefined, input);
        }
      });
      form.append(input, action);
      actions.append(form);
      continue;
    }
    const row = element("div", "dispatch-action");
    const action = button(label, index === 0 ? "primary" : "secondary", () => {
      if (macOnly) return;
      if (choice === "meh") addAnswerForm(card, question, choice);
      else void submit({ kind: "answer", questionId: question.id, choice });
    });
    const note = element("small", "action-hint", macOnly ? "Mac で押す。" + hint : hint);
    note.id = `action-hint-${question.id}-${choice}`;
    action.dataset.choice = choice;
    action.setAttribute("aria-describedby", note.id);
    if (macOnly) action.dataset.macOnly = "true";
    row.append(action, note);
    actions.append(row);
  }
  card.append(actions);
  if (question.dispatch.actions.some(action => !action.macOnly)) {
    card.append(element("p", "action-hint dispatch-sync-hint", "操作は Mac の更新時に反映されます。"));
  }
}

function showQuestion(question) {
  const card = element("article", "answer-card");
  card.dataset.answerQuestionId = question.id;
  if (isReport(question)) card.dataset.answerReturned = "true";
  else card.dataset.answerCurrent = "true";
  if (question.dispatch) {
    dispatchFace(card, question, question.material, "h2");
    dispatchActions(card, question);
    return card;
  }
  if (question.merge) {
    const { currentTitle, incomingTitle, proposedTitle } = question.merge;
    const actions = element("div", "dispatch-actions");
    for (const [choice, label, className] of [["merge", "まとめる", "primary"], ["separate", "別のまま", "secondary"]]) {
      const action = button(label, className, () => void submit({ kind: "answer", questionId: question.id, choice }));
      action.dataset.choice = choice;
      if (choice === "merge" && question.macOnly) action.dataset.macOnly = "true";
      actions.append(action);
    }
    card.append(element("h2", "", question.title), faceLines([
      ["先にある仕事", currentTitle], ["新しく入る仕事", incomingTitle], ["まとめた題の案", proposedTitle],
    ]));
    if (question.macOnly) card.append(element("p", "mac-note", "Mac で押す"));
    card.append(actions);
    return card;
  }
  if (isReport(question)) card.append(element("p", "dispatch-status", "返ってきた"));
  const context = question.judgment_context ?? {};
  const face = question.face ?? {
    now: [context.what || question.title, context.why_now].filter(Boolean).join("\n"),
    yes: context.recommendation || "この内容で進める。",
    no: context.if_declined || "今回は見送る。",
  };
  card.append(element("h2", "", question.title),
    faceLines([["今困っていること", face.now], ["はいなら", face.yes], ["いいえなら", face.no]]));
  const badges = element("p", "task-caption");
  badges.dataset.cardBadges = "";
  if (face.recommendation) badges.append(element("span", "", "AI のおすすめ：" + face.recommendation));
  if (face.reversible) badges.append(element("span", "", face.reversible));
  if (face.effort !== undefined) badges.append(element("span", "", "あなたの手間：" + face.effort));
  if (badges.childElementCount) card.append(badges);
  const purpose = showPurpose(question);
  if (purpose) card.append(purpose);
  const fields = contextFields.flatMap(([key, label]) => context[key] ? [[label, context[key]]] : []);
  if (fields.length || question.material || question.related?.length) {
    card.append(cardDetails(question, question.material, fields));
  }
  if (question.macOnly) card.append(element("p", "mac-note", "Mac で押す"));
  const actions = element("div", "actions");
  for (const [choice, label, className] of choices) {
    const action = button(label, className, () => {
      if (choice === "reply" || (choice === "no" && question.reasonRequired)) {
        addAnswerForm(card, question, choice);
      } else {
        void submit({ kind: "answer", questionId: question.id, choice });
      }
    });
    action.dataset.choice = choice;
    actions.append(action);
  }
  card.append(actions);
  return card;
}

function showWaiting(questions) {
  screen.append(heading("返事待ち"));
  const questionIds = new Set(questions.map(question => question.id));
  for (const [key, label] of stages) {
    const stage = element("section", "stage");
    stage.id = "stage-" + key;
    const rows = snapshot.waiting[key];
    const title = element("h2", "", label + " ");
    title.append(element("small", "", rows.length + "件"));
    stage.append(title);
    if (!rows.length) stage.append(element("p", "empty", "いまはありません。"));
    for (const item of rows) {
      const card = item.dispatch ? element("article", "task task-row dispatch-waiting") : taskRow(item);
      if (item.dispatch) dispatchFace(card, item, item.body, "h3");
      if (questionIds.has(item.questionId)) {
        card.append(button("この札に答える", "secondary", () => navigate("answers", item.questionId)));
      }
      stage.append(card);
    }
    screen.append(stage);
  }
}

function stack(title, count) {
  const details = element("details", "stack");
  const summary = element("summary");
  summary.append(element("span", "", title), element("small", "", count + "件"));
  details.append(summary);
  return details;
}

function showAnswers(judgment, reports, count) {
  screen.append(heading("答える", count), ...receiptNodes());
  screen.append(judgment ? showQuestion(judgment) : element("p", "empty", "いま判断する札はありません。"));
  if (!reports.length) return;
  const details = stack("AI からの報告", reports.length);
  details.dataset.answerReports = "";
  if (reports.some(report => report.id === selectedQuestionId)) reportsOpen ??= true;
  let previous = reportsOpen ?? !judgment;
  details.open = previous;
  details.addEventListener("toggle", () => {
    if (details.isConnected && details.open !== previous) reportsOpen = previous = details.open;
  });
  const list = element("div", "answer-report-list");
  list.append(...reports.map(showQuestion));
  details.append(list);
  screen.append(details);
}

function showProjects() {
  screen.append(heading("プロジェクト"));
  if (!snapshot.projects.length) screen.append(element("p", "empty", "いまはありません。"));
  for (const project of snapshot.projects) {
    const count = project.quests.reduce((total, quest) => total + quest.cards.length, 0);
    const projectStack = stack(project.name, count);
    for (const quest of project.quests) {
      const questStack = stack(quest.name, quest.cards.length);
      for (const card of quest.cards) questStack.append(taskRow(card));
      projectStack.append(questStack);
    }
    screen.append(projectStack);
  }
}

function showAdd() {
  screen.append(heading("受け箱に追加"), ...receiptNodes());
  const capture = element("section", "capture-card");
  const form = element("form");
  const input = element("textarea");
  input.id = "capture-text";
  input.setAttribute("aria-label", "追加すること");
  input.placeholder = "思いついたことを、そのまま。";
  input.required = true;
  input.maxLength = 2000;
  const send = element("button", "primary", "送る");
  send.type = "submit";
  form.append(input, send);
  form.addEventListener("submit", event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    const retry = operations.find(item => !item.sent && !item.result &&
      item.payload.kind === "add" && item.payload.text === text);
    void submit({ kind: "add", text }, retry, input);
  });
  capture.append(form);
  screen.append(capture);
}

function render(force = false) {
  const questions = snapshot && (view === "answers" || view === "waiting") ? openQuestions() : [];
  const judgments = view === "answers" ? questions.filter(question => !isReport(question)) : [];
  const judgment = judgments.find(item => item.id === selectedQuestionId) ?? judgments[0];
  let key = view;
  if (view !== "add") key += ":" + updatedAt + ":" + (selectedQuestionId ?? "") + ":" + questions.map(question => question.id).join(",");
  if (force || key !== rendered) {
    rendered = key;
    screen.replaceChildren();
    if (view === "add") showAdd();
    else if (!snapshot) screen.append(element("p", "empty", "Mac の写しを待っています。"));
    else if (view === "today") showToday();
    else if (view === "answers") showAnswers(judgment, questions.filter(isReport), questions.length);
    else if (view === "waiting") showWaiting(questions);
    else if (view === "projects") showProjects();
  }
  for (const control of screen.querySelectorAll("button")) {
    control.disabled = working || control.dataset.macOnly === "true" ||
      control.dataset.choice === "revise" && !control.form?.querySelector("input")?.value.trim();
  }
  showReceipt();
}

function navigate(next, questionId) {
  if (!views.has(next)) return;
  if (rendered && next === view && questionId === selectedQuestionId) return;
  view = next;
  selectedQuestionId = questionId;
  reportsOpen = undefined;
  for (const nav of navigation) {
    if (nav.dataset.view === view) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  }
  $(".add-fab").hidden = view === "add";
  render(true);
  window.scrollTo(0, 0);
  if (questionId) screen.querySelector(`[data-answer-question-id="${CSS.escape(questionId)}"]`)?.scrollIntoView({ block: "nearest" });
}

async function submit(payload, retry, input) {
  if (working || !session || session.locking) return;
  const current = session;
  const draft = input?.value;
  const clearInput = () => {
    if (input && input.value === draft) input.value = "";
  };
  let operation = retry;
  working = true;
  $("#lock-button").disabled = true;
  status("", false, "#operation-state");
  render();
  try {
    if (!operation) {
      operation = await prepareOperation(payload, current.pass);
      if (replaceOperation(operation)) clearInput();
    }
    if (session !== current) return;
    replaceOperation(await sendOperation(current.store, operation, current.pass, { firstAttempt: !retry }));
    clearInput();
  } catch (error) {
    if (session === current) {
      if (error.status === 401) status("鍵の期限を確認し、ロックしてから開き直してください。", true, "#operation-state");
      else if (!operation) status("暗号をかけられませんでした。入力を残しています。", true, "#operation-state");
      else status("通信を確かめて、もう一度送ってください。", true, "#operation-state");
    }
  } finally {
    working = false;
    $("#lock-button").disabled = false;
    if (session === current) {
      render();
      printSync();
      if (current.refreshRequested || operations.some(item => item.id === operation?.id && item.sent)) void refresh();
    }
  }
}

async function refreshSnapshot(current) {
  const meta = await current.store.file("meta.json");
  if (!meta) return;
  const info = JSON.parse(decoder.decode(meta));
  if (info?.version !== 1 || !Number.isFinite(Date.parse(info.updatedAt))) throw new Error("meta");
  if (snapshot && updatedAt === info.updatedAt) return;
  const encrypted = await current.store.file("snapshot.enc");
  if (!encrypted) return;
  const copy = await openSnapshot(encrypted, current.pass);
  if (session !== current) return;
  snapshot = copy;
  updatedAt = info.updatedAt;
  try { saveSnapshot(updatedAt, encodeFile(encrypted)); } catch { /* The online copy remains available. */ }
}

async function refreshReceipts(current) {
  const pending = operations.filter(item => !item.result);
  if (!pending.length) return;
  const ids = new Set(await current.store.files("receipts"));
  for (const item of pending) {
    if (!ids.has(item.id)) continue;
    const refreshed = await refreshOperation(current.store, item, current.pass);
    if (session === current) replaceOperation(refreshed);
  }
}

async function refresh() {
  const current = session;
  if (!current || current.locking) return;
  if (current.refreshing || working) {
    current.refreshRequested = true;
    return;
  }
  current.refreshRequested = false;
  current.refreshing = true;
  pruneOperations();
  const results = await Promise.allSettled([
    refreshSnapshot(current),
    current.store.files("queue").then(files => {
      if (session === current) remoteQueue = new Set(files);
    }),
    refreshReceipts(current),
  ]);
  current.refreshing = false;
  if (session !== current) return;
  const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
  if (!errors.length) status();
  else if (errors.some(error => error.status === 401)) status("鍵の期限を確認し、ロックしてから開き直してください。", true);
  else if (snapshot) status("更新できません。最後に受け取った写しを表示しています。", true);
  else status("Mac の写しに接続できません。通信を確認してください。", true);
  printSync();
  const hasDraft = view === "answers" && [...screen.querySelectorAll("form input")]
    .some(input => input === document.activeElement || input.value);
  if (!hasDraft) render();
  else showReceipt();
  if (current.refreshRequested) void refresh();
}

async function startSession(credentials) {
  const current = { ...credentials, store: githubStore({ token: credentials.token, fixture: githubConfig.fixture }) };
  session = current;
  const cached = savedSnapshot();
  if (cached) {
    try {
      snapshot = await openSnapshot(decodeFile(cached.ciphertext), current.pass);
      updatedAt = cached.updatedAt;
    } catch { /* A different passphrase can make the old copy unreadable. */ }
  }
  const loaded = await Promise.allSettled(savedOperations().map(item => readOperation(item, current.pass)));
  operations = loaded.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  $("#unlock-pane").hidden = true;
  $("#board-pane").hidden = false;
  $("#lock-button").hidden = false;
  navigate(view);
  printSync();
  void refresh();
}

$("#unlock-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const open = form.querySelector("button");
  const field = $("#passphrase");
  const message = $("#unlock-status");
  if (open.disabled) return;
  message.textContent = "";
  if (!githubConfig.vault) {
    message.textContent = "外の窓は公開準備中です。";
    return;
  }
  open.disabled = true;
  try {
    const credentials = await openSession(githubConfig.vault, field.value);
    try { await rememberPassphrase(credentials.pass); } catch { /* The current session still works. */ }
    field.value = "";
    await startSession(credentials);
  } catch {
    message.textContent = "合言葉を確認してください。";
  } finally {
    open.disabled = false;
  }
});

$("#lock-button").addEventListener("click", async () => {
  if (working || !session || session.locking) return;
  session.locking = true;
  const lock = $("#lock-button");
  lock.disabled = true;
  let message = "";
  try {
    await forgetPassphrase();
  } catch {
    message = "端末に保存した鍵の消去を確認できませんでした。";
  }
  session = snapshot = updatedAt = undefined;
  operations = [];
  remoteQueue.clear();
  rendered = "";
  status();
  status("", false, "#operation-state");
  status("", false, "#storage-state");
  screen.replaceChildren();
  $("#unlock-status").textContent = message;
  $("#board-pane").hidden = true;
  lock.hidden = true;
  lock.disabled = false;
  $("#unlock-pane").hidden = false;
  $("#passphrase").focus();
});

for (const nav of navigation) nav.addEventListener("click", () => navigate(nav.dataset.view));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refresh();
});
window.addEventListener("online", () => void refresh());
setInterval(() => {
  if (document.visibilityState === "visible") void refresh();
}, 30000);

if (githubConfig.vault) {
  const open = $("#unlock-form button");
  open.disabled = true;
  try {
    const pass = await rememberedPassphrase();
    if (pass) await startSession(await openSession(githubConfig.vault, pass));
  } catch {
    // The user can unlock again if device storage or the vault changed.
  } finally {
    open.disabled = false;
  }
}

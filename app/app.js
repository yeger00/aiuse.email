// The aiuse.email host page: runs the host core (core.wasm) in this tab, so agents reach
// Gmail through this computer, under your rules, with nothing installed.
import { openState } from "./state.js";
import { qrSVG } from "./qr.js";

const VERSION = "0.1.0";
const RELAY = new URLSearchParams(location.search).get("relay") || "relay.aiuse.email";
const $app = document.getElementById("app");

let core = null;
let state = null;
let status = {};
let view = "approvals"; // main tab
let busy = false;
let message = null; // {text, bad}

// ---------- tiny DOM helper ----------

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

async function call(method, params) {
  return JSON.parse(await core.call(method, JSON.stringify(params || {})));
}

// act runs an action from a button, showing errors instead of throwing.
async function act(fn) {
  if (busy) return;
  busy = true;
  message = null;
  render();
  try {
    await fn();
  } catch (e) {
    message = { text: e.message || String(e), bad: true };
  } finally {
    busy = false;
    await refresh();
  }
}

async function refresh() {
  try {
    status = await call("status");
  } catch (e) {
    message = { text: e.message, bad: true };
  }
  render();
}

function copyButton(text, label = "Copy") {
  const b = h("button", { type: "button", class: "quiet", onclick: async () => {
    try {
      await navigator.clipboard.writeText(text);
      b.textContent = "Copied";
      setTimeout(() => (b.textContent = label), 1500);
    } catch {
      prompt("Copy this:", text);
    }
  } }, label);
  return b;
}

function when(t) {
  if (!t) return "";
  const d = new Date(t);
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

// ---------- boot ----------

async function boot() {
  if (!("WebAssembly" in window) || !("indexedDB" in window) || !navigator.locks) {
    $app.replaceChildren(card("This browser can't run aiuse.email",
      h("p", {}, "Use a recent Chrome, Edge, Firefox or Safari.")));
    return;
  }
  // One tab at a time: two hosts would fight over the same relay connection.
  navigator.locks.request("aiuse-email-host", { ifAvailable: true }, async (lock) => {
    if (!lock) {
      $app.replaceChildren(card("aiuse.email is open in another tab",
        h("p", {}, "Use that tab, or close it and reload this one.")));
      return;
    }
    await run();
    await new Promise(() => {}); // hold the lock while the tab is open
  });
}

async function run() {
  $app.replaceChildren(card("Starting…", h("p", { class: "muted" }, "Loading the aiuse.email core.")));
  state = await openState();
  navigator.storage?.persist?.();

  const go = new Go();
  const wasm = await WebAssembly.instantiateStreaming(fetch("core.wasm"), go.importObject);
  go.run(wasm.instance);

  core = secmailCore.open({
    config: { relay_domain: RELAY, app_version: VERSION },
    files: state.files,
    secrets: state.secrets,
    onFile: (p, b) => state.saveFile(p, b),
    onSecret: (k, v) => state.saveSecret(k, v),
    onStatus: (s) => { status = JSON.parse(s); render(); },
    onApproval: (j) => approvalNeeded(JSON.parse(j)),
    onActivity: () => { if (view === "activity") render(); },
  });
  status = await call("status");
  if (status.registered) await core.start();
  window.addEventListener("beforeunload", (e) => {
    if (status.agents > 0) e.preventDefault(); // agents lose access when the tab closes
  });
  render();
}

function approvalNeeded(a) {
  if (view !== "approvals") view = "approvals";
  render();
  if ("Notification" in window && Notification.permission === "granted") {
    const n = new Notification(`${a.agent_name || "An agent"} needs your approval`, {
      body: a.summary?.subject || a.reason || "", tag: a.id,
    });
    n.onclick = () => { window.focus(); n.close(); };
  }
}

// ---------- rendering ----------

function card(title, ...body) {
  return h("section", { class: "card" }, h("h1", {}, title), ...body);
}

function flash() {
  return message ? h("p", { class: message.bad ? "error" : "notice" }, message.text) : null;
}

function render() {
  if (!core) return;
  let body;
  if (!status.registered) body = welcome();
  else if (!status.gmail_connected && status.google_client !== "own") body = clientStep();
  else if (!status.gmail_connected) body = signInStep();
  else if (status.agents === 0) body = firstAgent();
  else body = main();
  $app.replaceChildren(header(), body);
}

function header() {
  const pill = !status.registered ? null
    : status.paused ? h("span", { class: "pill warn" }, "Paused")
    : status.relay_connected ? h("span", { class: "pill ok" }, "Agents can connect")
    : h("span", { class: "pill bad" }, "Reconnecting…");
  return h("header", { class: "top" }, h("a", { class: "brand", href: "/" }, "aiuse.email"), pill);
}

function welcome() {
  return card("Let your AI agents use Gmail, from this computer",
    h("p", {}, "This tab becomes the gatekeeper between your agents and your Gmail. Your Google sign-in stays in this browser, sends and security emails wait for your approval, and everything is logged here."),
    h("p", { class: "muted" }, "Keep this tab open and the computer awake: agents can reach your mail only while it is. Our relay passes encrypted traffic through and cannot read it."),
    flash(),
    h("button", { class: "primary", disabled: busy, onclick: () => act(async () => {
      if ("Notification" in window && Notification.permission === "default") await Notification.requestPermission();
      await call("relay.register");
      await core.start();
    }) }, busy ? "Setting up…" : "Set up"));
}

function clientStep() {
  return card("Your Google sign-in client",
    h("p", {}, "You sign in to Gmail with a free client in your own Google Cloud project, so access to your mail belongs only to you. It takes about five minutes."),
    flash(),
    h("button", { class: "primary", disabled: busy, onclick: () => act(async () => {
      const { url } = await call("google.setup_link");
      window.open(url, "_blank", "noopener");
      message = { text: "Follow the steps in the new tab. This page continues by itself when your client arrives." };
    }) }, "Open the setup steps"));
}

function signInStep() {
  return card("Connect Gmail",
    h("p", {}, "Sign in with Google and allow Gmail access. Google sends you back to this tab; the sign-in never leaves this browser."),
    h("p", { class: "muted" }, "Google will say it hasn't verified the app. It's your own app: choose Advanced, then Go to … (unsafe)."),
    flash(),
    h("button", { class: "primary", disabled: busy, onclick: () => act(async () => {
      const { auth_url } = await call("google.begin");
      const w = window.open(auth_url, "_blank");
      if (!w) message = { text: "Your browser blocked the sign-in window. Allow pop-ups for aiuse.email and try again.", bad: true };
      await call("google.wait", { timeout_seconds: 300 });
    }) }, busy ? "Waiting for Google…" : "Sign in with Google"));
}

const KINDS = [
  ["mcp", "MCP agent", "Claude and other MCP apps. You get an address to add as a connector."],
  ["browser", "Browser agent", "An agent that uses a web browser. You get a web address to give it."],
];
const TEMPLATES = [
  ["assistant", "Assistant", "Reads mail and writes drafts. Sends and security emails need your approval."],
  ["read_only", "Read-only", "Reads and searches mail. Cannot write or send. Security emails need your approval."],
];

function choice(name, options, value, onchange) {
  return h("div", { class: "choices" }, options.map(([id, title, text]) =>
    h("label", { class: "choice" },
      h("input", { type: "radio", name, value: id, checked: id === value, onchange: () => onchange(id) }),
      h("span", {}, h("b", {}, title), h("small", {}, text)))));
}

let draft = { name: "Claude", kind: "mcp", template: "assistant" };
let created = null;

function agentForm(onCreated) {
  const name = h("input", { value: draft.name, oninput: (e) => (draft.name = e.target.value) });
  return h("form", { class: "form", onsubmit: (e) => {
    e.preventDefault();
    act(async () => {
      created = await call("agents.add", draft);
      onCreated?.();
    });
  } },
  h("label", {}, "Name", name),
  choice("kind", KINDS, draft.kind, (v) => (draft.kind = v)),
  choice("template", TEMPLATES, draft.template, (v) => (draft.template = v)),
  flash(),
  h("button", { class: "primary", disabled: busy }, "Create agent"));
}

function agentAddress(a) {
  return h("div", { class: "address" },
    h("p", {}, a.kind === "browser"
      ? "Give this web address to your browser agent. The first time it opens, the page shows a code, and this tab asks you to approve it."
      : `In Claude, open Settings → Connectors → Add custom connector and paste this address. Claude then asks you to sign in with Google, as ${status.email}.`),
    h("div", { class: "copy" }, h("code", {}, a.url), copyButton(a.url)));
}

function firstAgent() {
  if (created) {
    const a = created;
    return card(`Add this to ${a.name}`, agentAddress(a),
      h("button", { class: "primary", onclick: () => { created = null; refresh(); } }, "Done"));
  }
  return card("Connect your first agent", agentForm());
}

function main() {
  const tabs = [
    ["approvals", `Approvals${status.pending_approvals ? ` (${status.pending_approvals})` : ""}`],
    ["agents", "Agents"],
    ["activity", "Activity"],
    ["settings", "Settings"],
  ];
  const panel = h("div", { class: "panel" }, h("p", { class: "muted" }, "Loading…"));
  const fill = { approvals: approvalsView, agents: agentsView, activity: activityView, settings: settingsView }[view];
  fill().then((el) => panel.replaceChildren(el)).catch((e) => panel.replaceChildren(h("p", { class: "error" }, e.message)));
  return h("main", { class: "wrap" },
    h("p", { class: "keep" }, "Keep this tab open: agents reach your mail only while it is."),
    h("nav", { class: "tabs" }, tabs.map(([id, label]) =>
      h("button", { class: id === view ? "tab current" : "tab", onclick: () => { view = id; message = null; render(); } }, label))),
    flash(),
    panel);
}

const KIND_LABEL = {
  send: "Send email", read_body: "Read email", attachments: "Open attachment", draft: "Edit draft",
  labels: "Change labels", connect_agent: "Connect agent", connect_browser: "Pair browser", action: "Action",
};

async function approvalsView() {
  const list = await call("approvals.list", { pending_only: true });
  const phones = await call("phone.list");
  const tip = phones.length ? null : h("p", { class: "notice" }, "Tip: pair your phone in Settings to approve from anywhere.");
  if (!list.length) return h("div", {}, tip, h("p", { class: "muted" }, "Nothing is waiting for you."));
  return h("div", { class: "list" }, tip, list.map((a) => {
    const s = a.summary || {};
    const rows = [
      ["From", s.from], ["To", (s.to || []).join(", ")], ["Cc", (s.cc || []).join(", ")], ["Bcc", (s.bcc || []).join(", ")],
      ["Subject", s.subject], ["Attachment", s.attachment], ["Action", s.action], ["Browser", s.browser], ["Code", a.pairing_code],
    ].filter(([, v]) => v);
    const decide = (approve, minutes) => act(async () => {
      await call("approvals.decide", { id: a.id, approve, allow_similar_minutes: minutes || 0 });
    });
    return h("article", { class: "item" },
      h("h2", {}, `${a.agent_name}: ${KIND_LABEL[a.kind] || a.kind}`),
      a.reason ? h("p", { class: "muted" }, a.reason) : null,
      s.external?.length ? h("p", { class: "error" }, `Outside your usual recipients: ${s.external.join(", ")}`) : null,
      h("dl", { class: "fields" }, rows.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
      s.body ? h("pre", { class: "body" }, s.body) : null,
      s.details ? h("pre", { class: "body" }, s.details) : null,
      h("div", { class: "actions" },
        h("button", { class: "primary", disabled: busy, onclick: () => decide(true) }, "Approve"),
        a.can_allow_similar ? h("button", { disabled: busy, onclick: () => decide(true, 60) }, "Approve, and similar for 1 hour") : null,
        h("button", { class: "danger", disabled: busy, onclick: () => decide(false) }, "Deny")));
  }));
}

async function agentsView() {
  const list = await call("agents.list");
  const items = list.map((a) => h("article", { class: "item" },
    h("h2", {}, a.name, a.paused ? h("span", { class: "pill warn" }, "Paused") : null),
    h("p", { class: "muted" }, `${a.kind === "browser" ? "Browser agent" : "MCP agent"} · ${a.summary}`),
    a.last_used ? h("p", { class: "muted" }, `Last used ${when(a.last_used)}`) : null,
    agentAddress(a),
    h("div", { class: "actions" },
      h("button", { disabled: busy, onclick: () => act(() => call("agents.pause", { id: a.id, paused: !a.paused })) }, a.paused ? "Resume" : "Pause"),
      h("button", { class: "danger", disabled: busy, onclick: () => {
        if (confirm(`Remove ${a.name}? Its address stops working immediately.`)) act(() => call("agents.remove", { id: a.id }));
      } }, "Remove"))));
  const add = created
    ? h("article", { class: "item" }, h("h2", {}, `Add this to ${created.name}`), agentAddress(created),
      h("button", { onclick: () => { created = null; render(); } }, "Done"))
    : h("details", { class: "item" }, h("summary", {}, "Add an agent"), agentForm(() => render()));
  return h("div", { class: "list" }, items, add);
}

async function activityView() {
  const list = await call("audit.list", { limit: 200 });
  if (!list.length) return h("p", { class: "muted" }, "No activity yet.");
  return h("div", { class: "table-scroll" }, h("table", {},
    h("tr", {}, h("th", {}, "When"), h("th", {}, "Agent"), h("th", {}, "What"), h("th", {}, "Result"), h("th", {}, "Email")),
    list.map((e) => h("tr", {},
      h("td", { class: "nowrap" }, when(e.time)), h("td", {}, e.agent_name), h("td", {}, e.tool + (e.count ? ` (${e.count})` : "")),
      h("td", {}, h("span", { class: `pill ${e.decision === "allowed" || e.decision === "approved" ? "ok" : e.decision === "pending" ? "warn" : "bad"}` }, e.decision)),
      h("td", {}, [e.from, e.subject].filter(Boolean).join(" · "))))));
}

let pairing = null; // {url} while a phone pairing link is shown

async function phonesItem() {
  const phones = await call("phone.list");
  const list = phones.map((p) => h("li", {},
    `${p.name || "Phone"}${p.push ? "" : " (notifications off)"} · paired ${when(p.created_at)} `,
    h("button", { class: "quiet danger", disabled: busy, onclick: () => {
      if (confirm(`Unpair ${p.name || "this phone"}? It stops getting approvals.`)) act(() => call("phone.remove", { id: p.id }));
    } }, "Unpair")));
  let pair;
  if (pairing) {
    pair = h("div", { class: "pair" },
      h("p", {}, "Scan this with your phone's camera, then follow the steps there. The link works once, for an hour."),
      qrSVG(pairing.url, 4),
      h("div", { class: "copy" }, h("code", {}, pairing.url), copyButton(pairing.url)),
      h("button", { onclick: () => { pairing = null; render(); } }, "Done"));
  } else {
    pair = h("button", { disabled: busy, onclick: () => act(async () => { pairing = await call("phone.pair_link"); }) },
      phones.length ? "Pair another phone" : "Pair a phone");
  }
  return h("article", { class: "item" }, h("h2", {}, "Approve from your phone"),
    h("p", { class: "muted" }, "Get a notification on your phone when an agent needs approval, and approve with Face ID or your fingerprint. Nothing to install."),
    phones.length ? h("ul", { class: "phones" }, list) : null,
    pair,
    phones.some((p) => p.push) ? h("button", { disabled: busy, onclick: () => act(async () => {
      await call("phone.test"); message = { text: "Sent a test notification." };
    }) }, "Send a test notification") : null);
}

async function settingsView() {
  const clientLabel = status.google_client === "own" ? `your own (${(status.google_client_id || "").split("-")[0]}…)`
    : status.google_client === "shared" ? "shared test client" : "not set up";
  return h("div", { class: "list" },
    await phonesItem(),
    h("article", { class: "item" }, h("h2", {}, "Gmail"),
      h("dl", { class: "fields" }, h("dt", {}, "Account"), h("dd", {}, status.email || "not connected"),
        h("dt", {}, "Google client"), h("dd", {}, clientLabel)),
      h("div", { class: "actions" },
        h("button", { disabled: busy, onclick: () => act(async () => {
          const { url } = await call("google.setup_link");
          window.open(url, "_blank", "noopener");
          message = { text: "Follow the steps in the new tab. When the new client arrives, Gmail disconnects and you sign in again with it." };
        }) }, "Use a different Google client"),
        h("button", { class: "danger", disabled: busy, onclick: () => {
          if (confirm("Disconnect Gmail? Agents lose access until you sign in again.")) act(() => call("gmail.disconnect"));
        } }, "Disconnect Gmail"))),
    h("article", { class: "item" }, h("h2", {}, "Agents"),
      h("p", { class: "muted" }, status.paused ? "All agents are paused." : "Pausing stops every agent at once."),
      h("button", { disabled: busy, onclick: () => act(() => call("pause", { paused: !status.paused })) }, status.paused ? "Resume all agents" : "Pause all agents")),
    h("article", { class: "item" }, h("h2", {}, "This computer"),
      h("dl", { class: "fields" },
        h("dt", {}, "Relay"), h("dd", {}, status.relay_connected ? "connected" : "reconnecting"),
        h("dt", {}, "Certificate"), h("dd", {}, status.certificate),
        h("dt", {}, "Device id"), h("dd", {}, status.device_id || "-"),
        h("dt", {}, "Core"), h("dd", {}, status.version)),
      h("p", { class: "muted" }, "Everything aiuse.email keeps is stored in this browser. Forgetting it disconnects Gmail and removes your agents."),
      h("button", { class: "danger", disabled: busy, onclick: async () => {
        if (!confirm("Forget everything on this computer? Your agents stop working, and you set up again from the start.")) return;
        await act(async () => {
          try { await call("gmail.disconnect"); } catch {}
          for (const a of await call("agents.list").catch(() => [])) await call("agents.remove", { id: a.id }).catch(() => {});
          await call("relay.unregister").catch(() => {});
          await core.stop();
          await state.wipe();
          location.reload();
        });
      } }, "Forget this computer")));
}

boot();

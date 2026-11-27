#!/usr/bin/env node
// Regression tests for the extensions in ../extensions.
//
// Run:   node .pi/tests/run.mjs        (any Node >= 20; pi's bundled node works)
//
// Uses the pi install under ~/.pi/agent/install (or $PI_RELEASE_DIR) so the
// extensions load against the exact runtime pi uses. Agent-loop scenarios run
// through pi-agent-core's real Agent with pi-ai's scripted "faux" model, and
// the quiz UI is driven with simulated keypresses. No network, no API keys.
//
// Every bug fixed so far has a scenario here. Add one for each new bug.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// ── locate pi ───────────────────────────────────────────────────────────────
function findRelease() {
	if (process.env.PI_RELEASE_DIR) return process.env.PI_RELEASE_DIR;
	const install = path.join(os.homedir(), ".pi/agent/install");
	const version = fs.readFileSync(path.join(install, "current-version"), "utf8").trim();
	return path.join(install, "releases", version);
}
const NM = path.join(findRelease(), "node_modules");
const EW = path.join(NM, "@earendil-works");
const imp = (p) => import(pathToFileURL(p).href);
const { createJiti } = await imp(path.join(NM, "jiti/lib/jiti.mjs"));
const ai = await imp(path.join(EW, "pi-ai/dist/index.js"));
const core = await imp(path.join(EW, "pi-agent-core/dist/index.js"));
// pi initializes its theme at startup; markdown rendering needs it.
(await imp(path.join(EW, "pi-coding-agent/dist/index.js"))).initTheme("dark");
const jiti = createJiti(import.meta.url, {
	alias: {
		"@mariozechner/pi-coding-agent": path.join(EW, "pi-coding-agent/dist/index.js"),
		"@mariozechner/pi-tui": path.join(EW, "pi-tui/dist/index.js"),
		"@sinclair/typebox": path.join(NM, "typebox/build/index.mjs"),
	},
});
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../extensions");

// Fresh extension instances (module state such as quiz's skip set stays per load).
async function loadExtension(name) {
	const mod = await jiti.import(path.join(EXT, `${name}.ts`));
	const tools = {}, handlers = {}, commands = {};
	mod.default({
		registerTool: (t) => (tools[t.name] = t),
		on: (n, h) => (handlers[n] = h),
		registerCommand: (n, c) => (commands[n] = c),
		appendEntry() {},
	});
	return { tools, handlers, commands };
}
const { tools: quizTools } = await loadExtension("quiz");
const { tools: stuTools } = await loadExtension("send-to-user");
const { tools: askTools } = await loadExtension("ask-user-question");
const quiz = quizTools.quiz;
const sendToUser = stuTools.send_to_user;
const ask = askTools.ask_user_question;

// ── helpers ─────────────────────────────────────────────────────────────────
const plainTheme = { fg: (_c, s) => s, bold: (s) => s };
const KEY = { enter: "\r", esc: "\x1b", down: "\x1b[B", space: " ", tab: "\t", pause: "a" };

// ctx.ui.custom that answers each popup with the next key sequence.
function scriptedUi(keySequences, log = []) {
	let n = 0;
	return {
		editor: async () => {
			log.push("popup");
			n++;
			return "typed answer";
		},
		custom: (factory) =>
			new Promise((resolve) => {
				const keys = keySequences[n++] ?? [];
				log.push("popup");
				let finished = false;
				const done = (v) => {
					finished = true;
					resolve(v);
				};
				const c = factory({ requestRender() {}, terminal: { rows: 40, columns: 100 } }, plainTheme, null, done);
				c.render(100);
				for (const k of keys) {
					c.handleInput(k);
					c.render(100);
				}
				// Never leave a popup open: an unexpected popup would otherwise hang
				// the run instead of failing the test. Esc cancels (select phase)
				// or continues (feedback phase).
				for (let i = 0; i < 2 && !finished; i++) c.handleInput(KEY.esc);
			}),
	};
}

const QUIZ = (extra = {}) => ({
	question: "Q?",
	options: [{ label: "A", value: "a" }, { label: "B", value: "b" }, { label: "C", value: "c" }],
	correctAnswer: "a",
	explanation: "because",
	shuffle: false,
	...extra,
});

function runQuiz(params, keys, ctxExtra = {}) {
	return quiz.execute("call-1", params, undefined, () => {}, { hasUI: true, ui: scriptedUi([keys]), ...ctxExtra });
}

// Run one model response (the given tool calls) through pi's real agent loop.
// Returns whether pi asked the model to continue, plus popup count.
async function loopScenario(calls, popupKeys) {
	const faux = ai.createFauxCore({});
	faux.setResponses([
		ai.fauxAssistantMessage(calls.map(([name, args]) => ai.fauxToolCall(name, args)), { stopReason: "toolUse" }),
		ai.fauxAssistantMessage("FOLLOW-UP"),
	]);
	const popups = [];
	let agent;
	const ctx = {
		hasUI: true,
		sessionManager: { getBranch: () => agent.state.messages.map((m) => ({ type: "message", message: m })) },
		ui: scriptedUi(popupKeys, popups),
	};
	const wrap = (t) => ({ ...t, label: t.name, execute: (id, p, s, u) => t.execute(id, p, s, u, ctx) });
	agent = new core.Agent({
		streamFn: faux.streamSimple,
		initialState: { model: faux.getModel(), tools: [wrap(quiz), wrap(sendToUser), wrap(ask)], messages: [] },
	});
	await agent.prompt("teach me");
	const continued = agent.state.messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("FOLLOW-UP"));
	const results = agent.state.messages.filter((m) => m.role === "toolResult");
	return { continued, popups: popups.length, results };
}

// ── tiny runner ─────────────────────────────────────────────────────────────
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ── quiz: grading ───────────────────────────────────────────────────────────
test("quiz: correct single-select answer", async () => {
	const r = await runQuiz(QUIZ(), [KEY.enter, KEY.enter]);
	assert.equal(r.details.correct, true);
	assert.match(r.content[0].text, /answered correctly/);
	assert.ok(!r.terminate);
});

test("quiz: wrong answer shows correct option", async () => {
	const r = await runQuiz(QUIZ(), [KEY.down, KEY.enter, KEY.enter]);
	assert.equal(r.details.correct, false);
	assert.match(r.content[0].text, /Correct: 1\. A/);
});

test("quiz: I don't know + note is a distinct outcome and carries the note", async () => {
	const r = await runQuiz(QUIZ(), [KEY.tab, ..."my note", KEY.enter, KEY.down, KEY.down, KEY.down, KEY.enter, KEY.enter]);
	assert.equal(r.details.dontKnow, true);
	assert.equal(r.details.correct, false);
	assert.equal(r.details.note, "my note");
	assert.match(r.content[0].text, /User's note: my note/);
});

test("quiz: multi-select is an exact-set match", async () => {
	const params = QUIZ({ multiSelect: true, correctAnswer: ["a", "b"] });
	const partial = await runQuiz(params, [KEY.space, KEY.down, KEY.down, KEY.down, KEY.down, KEY.enter, KEY.enter]);
	assert.equal(partial.details.correct, false);
	const exact = await runQuiz(params, [KEY.space, KEY.down, KEY.space, KEY.down, KEY.down, KEY.down, KEY.enter, KEY.enter]);
	assert.equal(exact.details.correct, true);
});

test("quiz: JSON-string array correctAnswer is coerced", async () => {
	const r = await runQuiz(QUIZ({ multiSelect: true, correctAnswer: '["a","b"]' }), [KEY.esc]);
	assert.deepEqual(r.details.correctIndices, [1, 2]);
});

// ── quiz: validation ────────────────────────────────────────────────────────
test("quiz: single-select with several correct values is rejected", async () => {
	const r = await runQuiz(QUIZ({ correctAnswer: ["a", "b"] }), []);
	assert.equal(r.details.status, "unavailable");
});

test("quiz: unknown correctAnswer value is rejected", async () => {
	const r = await runQuiz(QUIZ({ correctAnswer: "zzz" }), []);
	assert.equal(r.details.status, "unavailable");
});

test("quiz: duplicate option values are rejected", async () => {
	const r = await runQuiz(QUIZ({ options: [{ label: "A", value: "x" }, { label: "B", value: "x" }] }), []);
	assert.equal(r.details.status, "unavailable");
});

test("quiz: rejected quiz never emits the question update (no orphan in md-log)", async () => {
	let updates = 0;
	await quiz.execute("c", QUIZ({ correctAnswer: "zzz" }), undefined, () => updates++, { hasUI: true, ui: scriptedUi([]) });
	assert.equal(updates, 0);
});

// ── quiz: rendering ─────────────────────────────────────────────────────────
test("quiz: renderCall survives partial/duplicate streamed options", () => {
	const c = quiz.renderCall({ question: "q", options: [{ label: "a", value: "x" }, { value: "x" }, {}] }, plainTheme);
	assert.match(c.text, /1 option/);
});

test("quiz: renderResult shows 'Awaiting' for the pre-answer update", () => {
	const c = quiz.renderResult({ content: [{ type: "text", text: "Awaiting" }], details: { options: [] } }, { isPartial: true }, plainTheme);
	assert.match(c.text, /Awaiting/);
});

// ── pause / stop semantics through the real agent loop ──────────────────────
const S2U = ["send_to_user", { message: "explanation" }];
const Q = (id) => ["quiz", QUIZ({ question: `Q${id}?` })];

test("loop: quiz alone, Enter -> agent continues", async () => {
	assert.equal((await loopScenario([Q(1)], [[KEY.enter, KEY.enter]])).continued, true);
});

test("loop: quiz alone, pause -> agent stops", async () => {
	assert.equal((await loopScenario([Q(1)], [[KEY.enter, KEY.pause]])).continued, false);
});

test("loop: quiz alone, Esc -> agent stops", async () => {
	assert.equal((await loopScenario([Q(1)], [[KEY.esc]])).continued, false);
});

test("loop: send_to_user + quiz, pause -> agent stops (bug 2026-11-16)", async () => {
	assert.equal((await loopScenario([S2U, Q(1)], [[KEY.enter, KEY.pause]])).continued, false);
});

test("loop: send_to_user + quiz, Enter -> agent continues", async () => {
	assert.equal((await loopScenario([S2U, Q(1)], [[KEY.enter, KEY.enter]])).continued, true);
});

test("loop: send_to_user alone -> agent continues", async () => {
	assert.equal((await loopScenario([S2U], [])).continued, true);
});

test("loop: two quizzes, pause on first -> second skipped, agent stops", async () => {
	const r = await loopScenario([Q(1), Q(2)], [[KEY.enter, KEY.pause], [KEY.enter, KEY.enter]]);
	assert.equal(r.popups, 1);
	assert.equal(r.continued, false);
	assert.match(r.results[1].content[0].text, /Skipped/);
});

test("loop: two quizzes, Esc on first -> second skipped, agent stops", async () => {
	const r = await loopScenario([Q(1), Q(2)], [[KEY.esc], [KEY.enter, KEY.enter]]);
	assert.equal(r.popups, 1);
	assert.equal(r.continued, false);
});

test("loop: two quizzes answered normally -> both shown, agent continues", async () => {
	const r = await loopScenario([Q(1), Q(2)], [[KEY.enter, KEY.enter], [KEY.enter, KEY.enter]]);
	assert.equal(r.popups, 2);
	assert.equal(r.continued, true);
});

// ── ask_user_question (bundled) in the same batches ─────────────────────────
const ASK = (id, extra = {}) => ["ask_user_question", { question: `Ask${id}?`, options: [{ label: "Yes" }, { label: "No" }], ...extra }];

test("loop: ask answered alone -> agent continues", async () => {
	const r = await loopScenario([ASK(1)], [[KEY.enter]]);
	assert.equal(r.continued, true);
	assert.match(r.results[0].content[0].text, /User selected: 1\. Yes/);
});

test("loop: ask free-text answered -> agent continues", async () => {
	const r = await loopScenario([ASK(1, { options: [] })], []);
	assert.equal(r.continued, true);
	assert.match(r.results[0].content[0].text, /typed answer/);
});

test("loop: ask Esc -> agent stops", async () => {
	assert.equal((await loopScenario([ASK(1)], [[KEY.esc]])).continued, false);
});

test("loop: send_to_user + ask answered -> agent continues (must not halt after an answer)", async () => {
	assert.equal((await loopScenario([S2U, ASK(1)], [[KEY.enter]])).continued, true);
});

test("loop: quiz paused, then ask -> ask skipped, agent stops", async () => {
	const r = await loopScenario([Q(1), ASK(2)], [[KEY.enter, KEY.pause], [KEY.enter]]);
	assert.equal(r.popups, 1);
	assert.equal(r.continued, false);
	assert.match(r.results[1].content[0].text, /Skipped/);
});

test("loop: ask Esc, then quiz -> quiz skipped, agent stops", async () => {
	const r = await loopScenario([ASK(1), Q(2)], [[KEY.esc], [KEY.enter, KEY.enter]]);
	assert.equal(r.popups, 1);
	assert.equal(r.continued, false);
});

test("loop: ask answered, then quiz paused -> known limitation: one more model call, result says the question comes next", async () => {
	const r = await loopScenario([ASK(1), Q(2)], [[KEY.enter], [KEY.enter, KEY.pause]]);
	// pi ends a run only if EVERY result terminates, and the earlier answer
	// already chose to continue. The paused result must stay truthful anyway.
	assert.equal(r.continued, true);
	assert.match(r.results[1].content[0].text, /type it as their next message/);
});

// ── project settings ────────────────────────────────────────────────────────
test("settings: bundled ask_user_question is the one loaded in this project", async () => {
	const pca = await imp(path.join(EW, "pi-coding-agent/dist/index.js"));
	const cwd = path.resolve(EXT, "../..");
	const agentDir = path.join(os.homedir(), ".pi/agent");
	const pm = new pca.DefaultPackageManager({ cwd, agentDir, settingsManager: pca.SettingsManager.create(cwd, agentDir) });
	const resolved = await pm.resolve(async () => "skip");
	const enabled = resolved.extensions.filter((e) => e.enabled).map((e) => e.path);
	assert.ok(enabled.some((p) => p.endsWith("/.pi/extensions/ask-user-question.ts")), "bundled ask-user-question.ts not enabled");
	const others = enabled.filter((p) => /ask-user-question/.test(p) && !p.endsWith("/.pi/extensions/ask-user-question.ts"));
	assert.deepEqual(others, [], `another ask_user_question extension is also enabled: ${others}`);
});

// ── send_to_user rendering ──────────────────────────────────────────────────
test("send_to_user: renders message as markdown, result renders nothing", () => {
	const lines = sendToUser.renderCall({ message: "Hello **there**" }, plainTheme, { outputPad: 1 }).render(60);
	assert.match(lines.join("\n").replace(/\x1b\[[0-9;]*m/g, ""), /Hello there/);
	assert.equal(sendToUser.renderResult().render(60).length, 0);
	assert.doesNotThrow(() => sendToUser.renderCall({}, plainTheme, {}).render(60));
});

// ── md-log ──────────────────────────────────────────────────────────────────
function tmpFile() {
	const f = path.join(os.tmpdir(), `md-log-test-${process.pid}-${Math.random().toString(36).slice(2)}.md`);
	fs.writeFileSync(f, "");
	return f;
}
async function linkedMdLog(entries = []) {
	const ext = await loadExtension("md-log");
	const file = tmpFile();
	const ctx = { cwd: os.tmpdir(), isIdle: () => true, sessionManager: { getEntries: () => entries }, ui: { theme: plainTheme, setStatus() {}, notify() {} } };
	await ext.commands["md-log"].handler(file, ctx);
	return { ...ext, file, read: () => fs.readFileSync(file, "utf8") };
}

const M = (id, parentId, message) => ({ type: "message", id, parentId, message });
const FIXTURE = [
	M("1", null, { role: "user", content: "teach me" }),
	M("2", "1", { role: "assistant", content: [
		{ type: "text", text: "Plain prose." },
		{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "echo hi" } },
	] }),
	M("3", "2", { role: "toolResult", toolCallId: "b1", toolName: "bash", content: [{ type: "text", text: "hi\n```fence```" }] }),
	M("4", "3", { role: "assistant", content: [
		{ type: "toolCall", id: "s1", name: "send_to_user", arguments: { message: "Delivered explanation." } },
		{ type: "toolCall", id: "q1", name: "quiz", arguments: { question: "Which?", options: [{ label: "X" }, { label: "Y" }] } },
	] }),
	M("5", "4", { role: "toolResult", toolCallId: "q1", toolName: "quiz", content: [{ type: "text", text: "..." }], details: {
		status: "answered", question: "Which?", mode: "single-select", answers: [{ index: 2, label: "Y", value: "y" }],
		correctIndices: [2], options: [{ index: 1, label: "Y" }, { index: 2, label: "X" }], correct: true, note: "a note", paused: true, explanation: "why",
	} }),
];

test("md-log: backfill logs prose, send_to_user, collapsed bash, quiz Q&A in order", async () => {
	const out = (await linkedMdLog(FIXTURE)).read();
	const order = ["Plain prose.", "[!example]- Ran: echo hi", "Delivered explanation.", "[!question] Quiz", "Quiz — correct", "Note: a note", "Paused to ask a question"];
	let at = -1;
	for (const s of order) {
		const i = out.indexOf(s);
		assert.ok(i > at, `expected "${s}" after previous block`);
		at = i;
	}
	// Quiz question uses the SHUFFLED display order from details.options.
	assert.ok(out.indexOf("1. Y") < out.indexOf("2. X"));
});

test("md-log: tool output containing ``` cannot break the callout fence", async () => {
	const out = (await linkedMdLog(FIXTURE)).read();
	assert.match(out, /> ````\n> hi\n> ```fence```\n> ````/);
});

test("md-log: live events log send_to_user, quiz question, answer, bash", async () => {
	const log = await linkedMdLog();
	await log.handlers.tool_call({ toolName: "send_to_user", input: { message: "Live message." } }, {});
	await log.handlers.tool_execution_update({ toolName: "quiz", toolCallId: "q", args: { question: "Live Q?" }, partialResult: { details: { options: [{ index: 1, label: "Opt" }] } } }, {});
	await log.handlers.tool_result({ toolName: "quiz", details: { status: "answered", answers: [], correctIndices: [1], dontKnow: true } }, {});
	await log.handlers.tool_result({ toolName: "bash", input: { command: "ls" }, content: [{ type: "text", text: "a.c" }] }, {});
	await log.handlers.tool_call({ toolName: "ask_user_question", input: { question: "Live ask?", options: [{ label: "Yes" }] } }, {});
	await log.handlers.tool_result({ toolName: "ask_user_question", details: { status: "answered", answers: [{ type: "option", index: 1, label: "Yes" }] } }, {});
	const out = log.read();
	for (const s of ["Live message.", "Live Q?", "1. Opt", "I don't know", "[!example]- Ran: ls", "Live ask?", "[!example] Answer"]) assert.ok(out.includes(s), `missing "${s}"`);
});

// ── run ─────────────────────────────────────────────────────────────────────
let failed = 0;
for (const t of tests) {
	try {
		await t.fn();
		console.log(`  ok    ${t.name}`);
	} catch (e) {
		failed++;
		console.log(`  FAIL  ${t.name}\n        ${String(e?.message ?? e).split("\n").join("\n        ")}`);
	}
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);

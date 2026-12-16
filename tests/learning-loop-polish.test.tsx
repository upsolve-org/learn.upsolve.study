import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionModel } from "../components/session-core.ts";
import { Chat, shouldRenderStepSeparator } from "../components/chat.tsx";
import { PhaseDivider, planNodeCountFrom } from "../components/phase-divider.tsx";
import { AbortTurnBody } from "../components/abort-turn-dialog.tsx";
import { buildProbeHandoffSteer } from "../src/core/contracts/jobs.ts";
import type { PlanTree } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { planBlocksFor } from "../src/core/plan-blocks.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const PLAN_TREE: PlanTree = {
	nodes: [
		{ id: "n1", title: "Vectors" },
		{ id: "n2", title: "Matrices" },
		{ id: "n3", title: "Eigenvalues" },
	],
	edges: [
		{ from: "n1", to: "n2" },
		{ from: "n2", to: "n3" },
	],
	version: 1,
};

function assistantMessage(id: string, content: unknown[]): LhMessage {
	return {
		id,
		role: "assistant",
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		timestamp: 1,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content,
	} as unknown as LhMessage;
}

function toolResultMessage(id: string, toolCallId: string, toolName: string, details: unknown): LhMessage {
	return {
		id,
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: "ok" }],
		details,
		isError: false,
		timestamp: 2,
	} as unknown as LhMessage;
}

async function mountChat(messages: LhMessage[]) {
	const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
	let fixture: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
	try {
		fixture = await mountPluginChrome(
			{ activate() {} },
			<Chat chatId="polish" title="Polish lesson" initialMessages={messages} />,
			{
				pathname: "/chat/polish",
				prepareDom(dom) {
					const prototype = dom.window.HTMLElement.prototype;
					const saved = [
						[dom.window, "location"],
						[dom.window, "localStorage"],
						[prototype, "getAnimations"],
						[prototype, "offsetWidth"],
					].map(([object, key]) => ({
						object: object as object,
						key: key as string,
						descriptor: Object.getOwnPropertyDescriptor(object, key as string),
					}));
					const values = new Map<string, string>();
					Object.defineProperty(dom.window, "location", {
						configurable: true,
						value: new URL("http://fixture/chat/polish"),
					});
					Object.defineProperty(dom.window, "localStorage", {
						configurable: true,
						value: {
							getItem: (key: string) => values.get(key) ?? null,
							setItem: (key: string, value: string) => values.set(key, value),
							removeItem: (key: string) => values.delete(key),
						},
					});
					Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
					Object.defineProperty(prototype, "offsetWidth", {
						configurable: true,
						get() {
							return this.clientWidth;
						},
					});
					return () => {
						for (const { object, key, descriptor } of saved) {
							if (descriptor) Object.defineProperty(object, key, descriptor);
							else Reflect.deleteProperty(object, key);
						}
					};
				},
				fetch: async (input) => {
					const url = String(input);
					if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
					if (url === "/api/settings") return Response.json({});
					if (url === "/api/chats/polish") return Response.json({ id: "polish", messages });
					if (url === "/api/chats/polish/side-chats") return Response.json({ threads: [] });
					if (url === "/api/jobs?chatId=polish") return Response.json({ jobs: [], turnInFlight: false });
					assert.fail(`Unexpected fixture request: ${url}`);
				},
			},
		);
	} catch (error) {
		if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
		else Reflect.deleteProperty(globalThis, "ResizeObserver");
		throw error;
	}
	return {
		document: fixture.document,
		async close() {
			try {
				await fixture.close();
			} finally {
				if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
				else Reflect.deleteProperty(globalThis, "ResizeObserver");
			}
		},
	};
}

describe("SessionModel.steer — error-state fallback", () => {
	it("falls back directly to send() when the session is already in error state without parking a queued steer", async () => {
		const calls: Array<{ url: string; body?: unknown }> = [];
		const queuedCounts: number[] = [];
		let streamAttempts = 0;

		const model = new SessionModel({
			chatId: "chat_err",
			initialMessages: [],
			onChange: () => {
				queuedCounts.push(model.getState().steerQueue.length);
			},
			fetch: async (url, init) => {
				const href = String(url);
				const body = init?.body ? JSON.parse(String(init.body)) : undefined;
				calls.push({ url: href, body });
				if (href.endsWith("/steer")) {
					assert.fail("steer() must not POST /steer when status is already error");
				}
				if (href === "/api/chat") {
					return Response.json({ accepted: true });
				}
				if (href.endsWith("/stream")) {
					streamAttempts++;
					if (streamAttempts === 1) return new Response("stream died", { status: 500 });
					return new Response("data: [DONE]\n\n");
				}
				return Response.json({
					messages: [{ id: "srv_u1", role: "user", content: "continue please", timestamp: 1 }],
				});
			},
		});

		// Put the session into error state via a failed stream attachment.
		await model.resumeStream(false);
		assert.equal(model.status, "error");
		assert.equal(model.getState().error?.message, "stream died");

		queuedCounts.length = 0;
		let accepted = 0;
		let settled = 0;
		const ok = await model.steer(
			"  continue please  ",
			undefined,
			() => {
				accepted++;
			},
			() => {
				settled++;
			},
		);

		assert.equal(ok, true);
		assert.equal(accepted, 1);
		assert.equal(settled, 1);
		assert.equal(model.status, "ready");
		assert.equal(model.getState().error, null);
		assert.equal(model.getState().steerQueue.length, 0);
		assert.ok(
			queuedCounts.every((n) => n === 0),
			"no steer queue entry should ever be parked during error-state fallback",
		);
		const chatPost = calls.find((c) => c.url === "/api/chat");
		assert.deepEqual(chatPost?.body, {
			chatId: "chat_err",
			input: { type: "text", text: "continue please" },
		});
		assert.equal(
			calls.some((c) => c.url.endsWith("/steer")),
			false,
			"never hits /steer when the stream is already dead",
		);
	});

	it("preserves images and settles delivery cleanly when error-state fallback is refused by send()", async () => {
		const calls: Array<{ url: string; body?: unknown }> = [];
		let streamFails = true;
		const model = new SessionModel({
			chatId: "chat_img",
			initialMessages: [],
			fetch: async (url, init) => {
				const href = String(url);
				const body = init?.body ? JSON.parse(String(init.body)) : undefined;
				calls.push({ url: href, body });
				if (href.endsWith("/steer")) assert.fail("must not POST /steer in error state");
				if (href.endsWith("/stream")) {
					return streamFails ? new Response("lost stream", { status: 500 }) : new Response("data: [DONE]\n\n");
				}
				if (href === "/api/chat") return new Response("service unavailable", { status: 503 });
				return Response.json({ messages: [] });
			},
		});

		await model.resumeStream(false);
		assert.equal(model.status, "error");
		streamFails = false;

		let accepted = 0;
		let settled = 0;
		const images = [{ type: "image" as const, data: "AAAA", mimeType: "image/png" }];
		const ok = await model.steer(
			"check this sketch",
			images,
			() => {
				accepted++;
			},
			() => {
				settled++;
			},
		);

		assert.equal(ok, false);
		assert.equal(accepted, 0);
		assert.equal(settled, 1);
		assert.equal(model.status, "error");
		assert.equal(model.getState().steerQueue.length, 0);
		const chatPost = calls.find((c) => c.url === "/api/chat");
		assert.deepEqual(chatPost?.body, {
			chatId: "chat_img",
			input: { type: "text", text: "check this sketch", images },
		});
	});
});

describe("plan-block step separator suppression & plan divider node count", () => {
	it("suppresses step-start separators immediately before data-plan-block (direct or after settled tool-plan_init)", () => {
		assert.equal(
			shouldRenderStepSeparator(
				[
					{ type: "step-start" },
					{ type: "text" },
					{ type: "step-start" },
					{ type: "data-plan-block" },
				],
				2,
				false,
			),
			false,
			"direct m.parts[pi + 1] === data-plan-block suppresses the separator",
		);
		assert.equal(
			shouldRenderStepSeparator(
				[
					{ type: "step-start" },
					{ type: "text" },
					{ type: "step-start" },
					{ type: "tool-plan_init", state: "output-available" },
					{ type: "data-plan-block" },
				],
				2,
				false,
			),
			false,
			"hidden settled tool-plan_init + data-plan-block suppresses the separator",
		);
		assert.equal(
			shouldRenderStepSeparator(
				[
					{ type: "step-start" },
					{ type: "tool-plan_init", state: "output-available" },
					{ type: "data-plan-block" },
					{ type: "step-start" },
					{ type: "text" },
				],
				3,
				false,
			),
			true,
			"separator still renders before ordinary follow-up prose",
		);
		assert.equal(
			shouldRenderStepSeparator([{ type: "step-start" }, { type: "text" }], 0, false),
			false,
			"first step never renders a separator",
		);
		assert.equal(
			shouldRenderStepSeparator(
				[{ type: "step-start" }, { type: "text" }, { type: "step-start" }, { type: "text" }],
				2,
				true,
			),
			false,
			"teachBoundary renders PhaseDivider instead of a plain separator",
		);
	});

	it("planNodeCountFrom finds the first non-empty plan tree after the handoff seam", () => {
		assert.equal(
			planNodeCountFrom(
				[
					{ parts: [{ type: "data-probe-handoff" }] },
					{ parts: [{ type: "text" }] },
					{
						parts: [
							{
								type: "tool-plan_init",
								state: "output-available",
								output: { ok: true, tree: PLAN_TREE },
							},
						],
					},
				],
				1,
			),
			3,
		);
		assert.equal(
			planNodeCountFrom([{ parts: [{ type: "data-probe-handoff" }] }, { parts: [{ type: "text" }] }], 1),
			undefined,
		);
		const html = renderToStaticMarkup(<PhaseDivider phase="plan" nodeCount={3} />);
		assert.match(html, /Plan · 3 nodes/);
	});

	it("production Chat suppresses the separator directly above data-plan-block and wires plan node count onto PhaseDivider", async () => {
		const probeDone = assistantMessage("a_probe", [
			{ type: "toolCall", id: "call_probe_done", name: "probe_done", arguments: {} },
		]);
		const probeDoneResult = toolResultMessage("tr_probe_done", "call_probe_done", "probe_done", {
			ok: true,
			assessment: { strands: [{ strand: "algebra", assessment: "ready" }] },
		});
		const handoff = buildProbeHandoffSteer("polish");
		const planStep1 = assistantMessage("a_plan_1", [{ type: "text", text: "Drafting your roadmap." }]);
		const planStep2 = assistantMessage("a_plan_2", [
			{ type: "toolCall", id: "call_plan", name: "plan_init", arguments: { tree: PLAN_TREE } },
		]);
		const planResult = toolResultMessage("tr_plan", "call_plan", "plan_init", {
			ok: true,
			tree: PLAN_TREE,
		});
		const planStep3 = assistantMessage("a_plan_3", [{ type: "text", text: "Here is your plan." }]);
		const prefix: LhMessage[] = [
			{ id: "u1", role: "user", content: "Teach me linear algebra", timestamp: 0 } as unknown as LhMessage,
			probeDone,
			probeDoneResult,
			handoff,
		];
		const planTurn: LhMessage[] = [planStep1, planStep2, planResult, planStep3];
		const blocks = planBlocksFor(prefix, planTurn, PLAN_TREE, [...prefix, ...planTurn]);
		const messages: LhMessage[] = [...prefix, ...planTurn, ...blocks];

		const mounted = await mountChat(messages);
		try {
			const planDivider = mounted.document.querySelector('[data-testid="phase-divider-plan"]');
			assert.ok(planDivider, "plan phase divider renders");
			assert.match(planDivider.textContent ?? "", /Plan · 3 nodes/, "plan divider carries the plan node count");

			const planBlock = mounted.document.querySelector('[data-testid="plan-block-full"]');
			assert.ok(planBlock, "plan diagram renders");

			const separators = Array.from(mounted.document.querySelectorAll('[data-slot="separator"]'));
			assert.equal(
				separators.length,
				1,
				"separator above data-plan-block is suppressed; only the separator before step 3 prose remains",
			);
			const relation = separators[0]!.compareDocumentPosition(planBlock);
			assert.ok(
				(relation & 2 /* DOCUMENT_POSITION_PRECEDING */) !== 0,
				"the remaining separator appears AFTER the plan block, not stacked above it",
			);
		} finally {
			await mounted.close();
		}
	});

	it("production Chat shows Planning on the plan divider before a plan tree exists", async () => {
		const messages: LhMessage[] = [
			{ id: "u1", role: "user", content: "Teach me linear algebra", timestamp: 0 } as unknown as LhMessage,
			buildProbeHandoffSteer("polish"),
		];
		const mounted = await mountChat(messages);
		try {
			const planDivider = mounted.document.querySelector('[data-testid="phase-divider-plan"]');
			assert.ok(planDivider, "plan phase divider renders");
			assert.match(planDivider.textContent ?? "", /Planning/);
			assert.doesNotMatch(planDivider.textContent ?? "", /nodes?/);
		} finally {
			await mounted.close();
		}
	});
});

describe("AbortTurnBody — question dismiss copy", () => {
	it("preserves the skip wording while warning that typed answer and notes will be discarded", () => {
		const html = renderToStaticMarkup(
			<AbortTurnBody mode="question" onClose={() => {}} onConfirm={() => {}} />,
		);
		assert.match(html, /Skipped — the teacher moves on without it\./);
		assert.match(html, /Any typed answer and notes will be discarded\./);

		const busyHtml = renderToStaticMarkup(
			<AbortTurnBody mode="question" busy onClose={() => {}} onConfirm={() => {}} />,
		);
		assert.match(busyHtml, /The working turn stops too\./);
	});
});

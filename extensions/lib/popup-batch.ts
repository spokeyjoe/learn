// Shared coordination for the pop-up tools (quiz, ask_user_question) and
// send_to_user. Not an extension: pi only auto-discovers extensions/*.ts and
// extensions/*/index.ts, so files in lib/ are plain modules.
//
// State lives on globalThis because pi may load each extension with its own
// module instance; globalThis is the one thing they all share.
//
// Background: pi ends the agent's run after a tool batch only when EVERY
// result in the batch has `terminate: true`. A batch is all the tool calls in
// one assistant message.

const g = globalThis as any;

// ── UI lock ─────────────────────────────────────────────────────────────────
// ctx.ui.custom()/editor can show one pop-up at a time, so all pop-up tools
// serialize on one chain. The key is unchanged from the earlier per-file copies.
const LOCK_KEY = "__piSharedUiLock";
if (!g[LOCK_KEY]) {
	let chain: Promise<void> = Promise.resolve();
	g[LOCK_KEY] = {
		withLock<T>(fn: () => T | Promise<T>): Promise<T> {
			const prev = chain;
			let release: () => void;
			chain = new Promise<void>((r) => {
				release = r;
			});
			return prev.then(fn).finally(() => release!());
		},
	};
}
export function withUILock<T>(fn: () => Promise<T>): Promise<T> {
	return g[LOCK_KEY].withLock(fn);
}

// ── batch inspection ────────────────────────────────────────────────────────
const POPUP_TOOLS = new Set(["quiz", "ask_user_question"]);

// The other tool calls in the assistant message that issued `toolCallId`.
// That message is already persisted in the session while its tools execute.
export function siblingToolCalls(ctx: any, toolCallId: string): Array<{ id: string; name: string }> {
	try {
		const branch: any[] = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const msg = branch[i]?.type === "message" ? branch[i].message : undefined;
			if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
			const calls = msg.content.filter((c: any) => c?.type === "toolCall");
			if (!calls.some((c: any) => c.id === toolCallId)) continue;
			return calls.filter((c: any) => c.id !== toolCallId).map((c: any) => ({ id: c.id, name: c.name }));
		}
	} catch {
		// unknown: treat as no siblings
	}
	return [];
}

// ── stop: the user wants the turn back ──────────────────────────────────────
// When the user pauses or cancels a pop-up, the remaining pop-ups from the same
// batch are skipped (each returns a terminating "skipped" result), so the user
// isn't made to answer more questions and the run can end.
const SKIP_KEY = "__piSharedPopupSkip";
if (!g[SKIP_KEY]) g[SKIP_KEY] = new Set<string>();
const skip: Set<string> = g[SKIP_KEY];

export function skipRemainingPopups(ctx: any, toolCallId: string): void {
	for (const call of siblingToolCalls(ctx, toolCallId)) {
		if (POPUP_TOOLS.has(call.name)) skip.add(call.id);
	}
}

// True (once) if this pop-up was queued behind a stop and must not be shown.
// Call it inside withUILock, right before showing the pop-up.
export function takeSkip(toolCallId: string): boolean {
	return skip.delete(toolCallId);
}

export const SKIPPED_MESSAGE = "Skipped: the user stopped on an earlier question in this batch.";

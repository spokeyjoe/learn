import { type ExtensionAPI, getMarkdownTheme } from "@mariozechner/pi-coding-agent";
import { Container, Markdown } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { siblingToolCalls } from "./lib/popup-batch.ts";

// ────────────────────────────────────────────────────────────────────────────
// send_to_user — deliver a message to the user verbatim, mid-turn.
//
// A teaching session is one long agent turn: explain → quiz → explain → quiz.
// All of that prose sits BETWEEN tool calls, and providers don't guarantee
// such text reaches the user intact. Claude Opus 5.5 / Fable 5.x, for example,
// turn it into server-side "progress updates": a one- or two-sentence summary
// inside a thinking block, which pi shows as "Thinking...". Only plain text at
// the END of a turn is reliably delivered.
//
// Tool inputs are never rewritten by any provider, so a message passed here
// arrives exactly as written regardless of model. This is the pattern
// Anthropic documents ("Create a send-to-user tool"), but nothing about it is
// Anthropic-specific.
//
// Rendering: shown as normal assistant markdown (no tool box). md-log logs it
// as assistant prose.
// ────────────────────────────────────────────────────────────────────────────

const Params = Type.Object({
	message: Type.String({
		description: "The message to show the user, exactly as they should read it. Markdown and LaTeX are supported.",
	}),
});

export default function sendToUser(pi: ExtensionAPI) {
	pi.registerTool({
		name: "send_to_user",
		label: "send_to_user",
		description:
			"Show the user a message exactly as written, without ending your turn. Use it for anything they must read while you carry on with more tool calls: an explanation before a quiz, a reply to their question, a correction, or what a command you ran showed. Text you write between tool calls isn't guaranteed to reach the user intact, because some providers summarize or hide it. This tool's input always arrives verbatim. Your final message at the end of a turn can stay plain text.",
		promptSnippet:
			"Use send_to_user for anything the user must read mid-turn (before another tool call). Plain text is only guaranteed to arrive intact at the end of a turn.",
		parameters: Params,
		renderShell: "self",

		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			return {
				// pi ends the run only when EVERY result in the tool batch is
				// terminating. Delivering a message should never be the reason the
				// run continues, so when other tools share this batch, defer to
				// them. Otherwise a quiz the user paused (terminate: true) would be
				// overridden and the model asked to go on without the user.
				// Called alone, the agent clearly means to keep working, so don't stop.
				terminate: siblingToolCalls(ctx, toolCallId).length > 0,
				content: [{ type: "text" as const, text: "Shown to the user." }],
				details: { length: params.message.length },
			};
		},

		renderCall(args, _theme, context) {
			const text = typeof args?.message === "string" ? args.message : "";
			return new Markdown(text, (context as any)?.outputPad ?? 1, 0, getMarkdownTheme());
		},

		renderResult() {
			// The message itself is the whole display; the acknowledgement is noise.
			return new Container();
		},
	});
}

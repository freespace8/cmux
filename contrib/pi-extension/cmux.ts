/**
 * cmux integration extension for pi coding agent.
 *
 * Features:
 * - Animated braille spinner in workspace title during agent execution
 * - Completion notification (sidebar + macOS system notification) with
 *   the last assistant message, matching Codex behavior
 * - Agent PID registration for stale-session detection
 *
 * Installation:
 *   ln -sf "$(pwd)/cmux.ts" ~/.pi/agent/extensions/cmux.ts
 *
 * Auto-detects cmux via CMUX_SOCKET env var. Silent no-op elsewhere.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { connect, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { env, pid } from "node:process";

// ---------------------------------------------------------------------------
// Spinner
// ---------------------------------------------------------------------------

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL_MS = 120;

// ---------------------------------------------------------------------------
// Socket helpers
// ---------------------------------------------------------------------------

function sendRaw(
	socketPath: string,
	payload: string,
	password?: string,
): Promise<string> {
	return new Promise((resolve) => {
		let client: Socket;
		const cleanup = () => {
			try {
				client?.destroy();
			} catch {}
		};
		const timer = setTimeout(() => {
			cleanup();
			resolve("");
		}, 3000);

		try {
			client = connect(socketPath, () => {
				try {
					if (password) client.write(`auth ${password}\n`);
					client.write(`${payload}\n`);
				} catch {
					clearTimeout(timer);
					cleanup();
					resolve("");
				}
			});

			let data = "";
			client.on("data", (chunk) => {
				data += chunk.toString();
			});
			client.on("end", () => {
				clearTimeout(timer);
				resolve(data.trimEnd());
			});
			client.on("error", () => {
				clearTimeout(timer);
				resolve("");
			});
		} catch {
			clearTimeout(timer);
			resolve("");
		}
	});
}

/** Send a v1 (plain text) socket command. */
function sendV1(
	socketPath: string,
	command: string,
	password?: string,
): void {
	sendRaw(socketPath, command, password).catch(() => {});
}

/** Send a v2 (JSON-RPC) socket command. */
function sendV2(
	socketPath: string,
	method: string,
	params: Record<string, unknown>,
	password?: string,
): void {
	const request = JSON.stringify({
		id: crypto.randomUUID(),
		method,
		params,
	});
	sendRaw(socketPath, request, password).catch(() => {});
}

// ---------------------------------------------------------------------------
// Resolve socket password
// ---------------------------------------------------------------------------

function resolveSocketPassword(): string | undefined {
	const envPw = env.CMUX_SOCKET_PASSWORD?.trim();
	if (envPw) return envPw;

	const home = env.HOME;
	if (home) {
		try {
			const filePath = join(
				home,
				"Library/Application Support/cmux/socket-control-password",
			);
			const content = readFileSync(filePath, "utf-8").trim();
			if (content) return content;
		} catch {}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function cmuxExtension(pi: ExtensionAPI) {
	const socketPath = env.CMUX_SOCKET || env.CMUX_SOCKET_PATH;
	const workspaceId = env.CMUX_WORKSPACE_ID;

	if (!socketPath || !env.CMUX_SURFACE_ID || !workspaceId) {
		return;
	}

	const password = resolveSocketPassword();
	const surfaceId = env.CMUX_SURFACE_ID!;
	const tabOpt = ` --tab=${workspaceId}`;

	// -- Title spinner state ---------------------------------------------

	let originalTitle: string | null = null;
	let spinnerTimer: ReturnType<typeof setInterval> | null = null;
	let spinnerFrame = 0;

	/** Capture the current title before we start modifying it. */
	async function captureOriginalTitle(): Promise<void> {
		if (originalTitle !== null) return;
		try {
			const request = JSON.stringify({
				id: crypto.randomUUID(),
				method: "workspace.current",
				params: {},
			});
			const raw = await sendRaw(socketPath!, request, password);
			if (raw) {
				const response = JSON.parse(raw);
				if (response?.ok && response?.result?.title) {
					originalTitle = response.result.title;
				}
			}
		} catch {}
		// Fallback: read from env or use generic name
		if (!originalTitle) {
			originalTitle = env.CMUX_WORKSPACE_TITLE || "π";
		}
	}

	function setTitle(title: string): void {
		sendV2(socketPath!, "workspace.rename", {
			workspace_id: workspaceId,
			title,
		}, password);
	}

	/** Start spinner animation in the workspace title. */
	async function startSpinner(): Promise<void> {
		await captureOriginalTitle();
		if (spinnerTimer !== null) return; // already spinning

		spinnerFrame = 0;
		sendSpinnerFrame();
		spinnerTimer = setInterval(sendSpinnerFrame, SPINNER_INTERVAL_MS);
	}

	function sendSpinnerFrame(): void {
		const frame = SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length];
		setTitle(`${frame} ${originalTitle}`);
		spinnerFrame++;
	}

	/** Stop spinner and restore original title. */
	function stopSpinner(): void {
		if (spinnerTimer !== null) {
			clearInterval(spinnerTimer);
			spinnerTimer = null;
		}
		if (originalTitle !== null) {
			setTitle(originalTitle);
		}
	}

	// -- Notifications ---------------------------------------------------

	/** Send a completion notification (sidebar text + macOS system alert). */
	function sendNotification(body: string): void {
		const title = "Pi";
		const subtitle = "Completed";
		const sanitized = sanitizeForNotification(body);
		// Format: notify_target <workspaceId> <surfaceId> <Title>|<Subtitle>|<Body>
		sendV1(
			socketPath!,
			`notify_target ${workspaceId} ${surfaceId} ${title}|${subtitle}|${sanitized}`,
			password,
		);
	}

	// -- Agent PID (for stale-session detection + port scanning) ---------

	function registerPid(): void {
		sendV1(socketPath!, `set_agent_pid pi ${pid}${tabOpt}`, password);
	}

	function clearPid(): void {
		sendV1(socketPath!, `clear_agent_pid pi${tabOpt}`, password);
	}

	// -- Lifecycle events ------------------------------------------------

	pi.on("session_start", async () => {
		registerPid();
	});

	pi.on("agent_start", async () => {
		await startSpinner();
	});

	pi.on("tool_execution_start", async () => {
		await startSpinner();
	});

	pi.on("agent_end", async (event) => {
		stopSpinner();

		// Extract last assistant message and send notification
		const lastMessage = extractLastAssistantMessage(event);
		if (lastMessage) {
			sendNotification(lastMessage);
		}
	});

	pi.on("session_shutdown", async () => {
		stopSpinner();
		clearPid();
	});
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Sanitize text for the notify_target pipe-delimited protocol. */
function sanitizeForNotification(text: string): string {
	return text
		.replace(/[\r\n]+/g, " ")
		.replace(/\|/g, "-")
		.trim()
		.slice(0, 200);
}

/** Extract the last assistant message text from the agent_end event. */
function extractLastAssistantMessage(event: any): string | null {
	// Pi's agent_end event may include messages array
	const messages = event?.messages;
	if (Array.isArray(messages) && messages.length > 0) {
		// Walk backwards to find the last assistant message
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg?.role === "assistant" && typeof msg?.content === "string" && msg.content.trim()) {
				return msg.content.trim();
			}
			// Handle content as array of parts
			if (msg?.role === "assistant" && Array.isArray(msg?.content)) {
				const textParts = msg.content
					.filter((p: any) => p?.type === "text" && p?.text)
					.map((p: any) => p.text);
				if (textParts.length > 0) {
					return textParts.join(" ").trim();
				}
			}
		}
	}

	// Fallback: try event.response or event.lastMessage
	if (typeof event?.response === "string" && event.response.trim()) {
		return event.response.trim();
	}
	if (typeof event?.lastMessage === "string" && event.lastMessage.trim()) {
		return event.lastMessage.trim();
	}

	return null;
}

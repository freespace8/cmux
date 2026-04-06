/**
 * cmux integration extension for pi coding agent.
 *
 * When the agent is running, prepends an animated braille spinner to the
 * workspace title (e.g. "⠹ π - t-code"). When the agent stops the original
 * title is restored. No separate status line is created — the animation
 * lives in the title itself, matching the Codex-style UX.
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
		// Keep spinning — already started by agent_start.
		// (No need to change label since it's in the title, not a status row.)
		await startSpinner();
	});

	pi.on("agent_end", async () => {
		stopSpinner();
	});

	pi.on("session_shutdown", async () => {
		stopSpinner();
		clearPid();
	});
}

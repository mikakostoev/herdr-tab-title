// Standalone Pi extension: give the current Herdr tab a generated title.
//
// Inert unless Pi runs inside a Herdr-managed pane:
//   HERDR_ENV=1, HERDR_SOCKET_PATH=..., HERDR_TAB_ID=...
//
// Uses the Herdr socket API directly (no ANSI OSC, no shell commands, no
// dependency on the official herdr-agent-state.ts extension).

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

// Herdr's own socket write timeout is 5s, and app-dispatched methods have
// no server-side response timeout. Stay comfortably above that window.
const REQUEST_TIMEOUT_MS = 10000;
const TAB_LIST_TIMEOUT_MS = 1000;
const MODEL_TIMEOUT_MS = 30000;
const TITLE_MAX_TOKENS = 256;
const TITLE_MAX_CHARS = 80;
const TITLE_MAX_WORDS = 3;
const PROMPT_MAX_CHARS = 16000;
const HISTORY_MAX_CHARS = 40000;
const MANUAL_TITLE_MAX_CHARS = 120;

const TITLE_SYSTEM_PROMPT = [
	"You create short tab titles for coding-assistant sessions.",
	"Return only the title: no quotes, markdown, explanation, or trailing punctuation.",
	"Use the same language as the user's request or conversation.",
	"Make it at most 3 words (never more than 3) and describe the task or topic.",
].join(" ");

type HerdrTabInfo = {
	tab_id?: string;
	workspace_id?: string;
	number?: number;
	label?: string;
};

type TitleContext = Pick<
	ExtensionContext,
	"model" | "modelRegistry" | "sessionManager"
>;
type NotifyContext = Pick<ExtensionContext, "hasUI" | "ui">;

type LooseEntry = {
	type?: string;
	id?: string;
	targetId?: string;
	replacement?: { content?: unknown } | null;
	summary?: string;
	message?: {
		role?: string;
		content?: unknown;
	};
};

type LooseMessage = {
	role?: string;
	content?: unknown;
	summary?: string;
};

function debugLog(...args: unknown[]): void {
	if (process.env.HERDR_TAB_TITLE_DEBUG !== "1") {
		return;
	}
	try {
		console.warn("[herdr-tab-title]", ...args);
	} catch {
		// Ignore logging failures.
	}
}

function errorMessage(error: unknown): string {
	if (error instanceof Error && error.message) {
		return error.message;
	}
	return String(error);
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

function autoTitlesStatePath(): string {
	const override = process.env.HERDR_TAB_TITLE_STATE_FILE;
	if (override) {
		return override;
	}
	const xdgStateHome = process.env.XDG_STATE_HOME;
	const baseDir =
		xdgStateHome && path.isAbsolute(xdgStateHome)
			? xdgStateHome
			: path.join(os.homedir(), ".local", "state");
	return path.join(baseDir, "herdr-tab-title", "auto-titles.json");
}

function readAutoTitles(): Record<string, string> {
	try {
		const file = autoTitlesStatePath();
		if (!fs.existsSync(file)) {
			return {};
		}
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		const titles =
			parsed && typeof parsed === "object" && parsed.titles
				? parsed.titles
				: parsed;
		if (!titles || typeof titles !== "object") {
			return {};
		}
		const result: Record<string, string> = {};
		for (const [key, value] of Object.entries(titles)) {
			if (typeof value === "string" && value) {
				result[key] = value;
			}
		}
		return result;
	} catch (error) {
		debugLog("could not read auto-title state", error);
		return {};
	}
}

function writeAutoTitles(titles: Record<string, string>): void {
	try {
		const file = autoTitlesStatePath();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const temp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(
			temp,
			`${JSON.stringify({ version: 1, titles }, null, 2)}\n`,
		);
		fs.renameSync(temp, file);
	} catch (error) {
		debugLog("could not write auto-title state", error);
	}
}

function getRememberedAutoTitle(stateKey: string): string | undefined {
	return readAutoTitles()[stateKey];
}

function rememberAutoTitle(stateKey: string, title: string): void {
	const titles = readAutoTitles();
	titles[stateKey] = title;
	writeAutoTitles(titles);
}

function forgetAutoTitle(stateKey: string): void {
	const titles = readAutoTitles();
	if (!(stateKey in titles)) {
		return;
	}
	delete titles[stateKey];
	writeAutoTitles(titles);
}

function notify(
	ctx: NotifyContext,
	message: string,
	level: "info" | "warning" | "error",
): void {
	try {
		if (ctx.hasUI) {
			ctx.ui.notify(message, level);
		}
	} catch (error) {
		debugLog("notification failed", error);
	}
}

function extractHerdrError(message: any): Error | null {
	if (!message || typeof message !== "object") {
		return null;
	}
	const error = message.error;
	if (error) {
		if (typeof error === "string") {
			return new Error(error);
		}
		const code = typeof error.code === "string" ? error.code : "herdr_error";
		const text =
			typeof error.message === "string" ? error.message : code;
		return new Error(`${code}: ${text}`);
	}
	if (message.type === "error" || message.ok === false) {
		const code =
			typeof message.code === "string" ? message.code : "herdr_error";
		const text =
			typeof message.message === "string" ? message.message : code;
		return new Error(`${code}: ${text}`);
	}
	return null;
}

function formatSocketEndpoint(socketPath: string): string {
	if (
		process.platform === "win32" &&
		!socketPath.startsWith("\\\\")
	) {
		return `\\\\.\\pipe\\${socketPath}`;
	}
	return socketPath;
}

function sendJsonLine(
	socketPath: string,
	payload: unknown,
	options: {
		label: string;
		timeoutMs?: number;
		signal?: AbortSignal;
		matchId?: string;
	},
): Promise<any> {
	if (options.signal?.aborted) {
		return Promise.reject(new Error(`${options.label} aborted`));
	}
	return new Promise((resolve, reject) => {
		let settled = false;
		let buffer = "";
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		const socket = net.createConnection(
			formatSocketEndpoint(socketPath),
		);

		const finish = (error: Error | null, value?: unknown) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer) {
				clearTimeout(timer);
			}
			if (options.signal && onAbort) {
				options.signal.removeEventListener("abort", onAbort);
			}
			socket.removeAllListeners();
			socket.destroy();
			if (error) {
				reject(error);
			} else {
				resolve(value);
			}
		};

		if (options.signal) {
			onAbort = () => finish(new Error(`${options.label} aborted`));
			options.signal.addEventListener("abort", onAbort, {
				once: true,
			});
		}

		const handleLine = (line: string) => {
			const trimmed = line.trim();
			if (!trimmed) {
				return;
			}
			let message: any;
			try {
				message = JSON.parse(trimmed);
			} catch {
				finish(
					new Error(`Invalid JSON from ${options.label}`),
				);
				return;
			}
			if (!message || typeof message !== "object") {
				finish(
					new Error(
						`Unexpected response from ${options.label}`,
					),
				);
				return;
			}
			if (
				options.matchId !== undefined &&
				String(message.id) !== String(options.matchId)
			) {
				return;
			}
			finish(null, message);
		};

		socket.setEncoding("utf8");
		socket.on("connect", () => {
			try {
				socket.write(`${JSON.stringify(payload)}\n`);
			} catch (error) {
				finish(toError(error));
			}
		});
		socket.on("data", (chunk: string | Buffer) => {
			buffer +=
				typeof chunk === "string"
					? chunk
					: chunk.toString("utf8");
			let newlineIndex: number;
			while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newlineIndex);
				buffer = buffer.slice(newlineIndex + 1);
				handleLine(line);
				if (settled) {
					return;
				}
			}
		});
		socket.on("error", (error) => finish(toError(error)));
		socket.on("end", () => {
			if (settled) {
				return;
			}
			if (buffer.trim()) {
				handleLine(buffer);
				if (settled) {
					return;
				}
			}
			finish(
				new Error(
					`${options.label} connection closed without a response`,
				),
			);
		});
		socket.on("close", () => {
			if (!settled) {
				finish(
					new Error(
						`${options.label} connection closed without a response`,
					),
				);
			}
		});
		timer = setTimeout(
			() => finish(new Error(`${options.label} timed out`)),
			options.timeoutMs ?? REQUEST_TIMEOUT_MS,
		);
		timer.unref?.();
	});
}

function findTabInfo(value: any): HerdrTabInfo | undefined {
	if (!value || typeof value !== "object") {
		return undefined;
	}
	const candidates = [value.tab, value.result?.tab, value];
	for (const candidate of candidates) {
		if (!candidate || typeof candidate !== "object") {
			continue;
		}
		if (
			typeof candidate.tab_id === "string" ||
			typeof candidate.label === "string" ||
			typeof candidate.number === "number"
		) {
			return candidate as HerdrTabInfo;
		}
	}
	return undefined;
}

class HerdrClient {
	readonly stateKey: string;
	private readonly endpoint: string;
	private readonly tabId: string;
	private requestSeq = 0;

	constructor(socketPath: string, tabId: string) {
		this.endpoint = formatSocketEndpoint(socketPath);
		this.tabId = tabId;
		this.stateKey = `tab:${tabId}`;
	}

	private request(
		method: string,
		params: Record<string, unknown>,
		options: { timeoutMs?: number; signal?: AbortSignal } = {},
	): Promise<any> {
		if (options.signal?.aborted) {
			return Promise.reject(new Error(`Herdr ${method} aborted`));
		}
		return new Promise((resolve, reject) => {
			const id = `pi-herdr-tab-title:${Date.now()}:${++this.requestSeq}`;
			let settled = false;
			let buffer = "";
			let timer: ReturnType<typeof setTimeout> | undefined;
			let onAbort: (() => void) | undefined;

			const socket = net.createConnection(this.endpoint);
			const finish = (error: Error | null, value?: unknown) => {
				if (settled) {
					return;
				}
				settled = true;
				if (timer) {
					clearTimeout(timer);
				}
				if (options.signal && onAbort) {
					options.signal.removeEventListener("abort", onAbort);
				}
				socket.removeAllListeners();
				socket.destroy();
				if (error) {
					reject(error);
				} else {
					resolve(value);
				}
			};

			if (options.signal) {
				onAbort = () =>
					finish(new Error(`Herdr ${method} aborted`));
				options.signal.addEventListener("abort", onAbort, {
					once: true,
				});
			}

			const handleLine = (line: string) => {
				const trimmed = line.trim();
				if (!trimmed) {
					return;
				}
				let message: any;
				try {
					message = JSON.parse(trimmed);
				} catch {
					finish(
						new Error(`Invalid JSON from Herdr ${method}`),
					);
					return;
				}
				if (!message || typeof message !== "object") {
					finish(
						new Error(`Unexpected response from Herdr ${method}`),
					);
					return;
				}
				if (
					typeof message.id === "string" &&
					message.id !== id
				) {
					return;
				}
				if (
					typeof message.id !== "string" &&
					(typeof message.event === "string" ||
						message.type === "event")
				) {
					// Ignore server-pushed events on a response stream.
					return;
				}
				const herdrError = extractHerdrError(message);
				if (herdrError) {
					finish(herdrError);
					return;
				}
				finish(
					null,
					message.result !== undefined ? message.result : message,
				);
			};

			socket.setEncoding("utf8");
			socket.on("connect", () => {
				try {
					socket.write(
						`${JSON.stringify({ id, method, params })}\n`,
					);
				} catch (error) {
					finish(toError(error));
				}
			});
			socket.on("data", (chunk: string | Buffer) => {
				buffer +=
					typeof chunk === "string"
						? chunk
						: chunk.toString("utf8");
				let newlineIndex: number;
				while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
					const line = buffer.slice(0, newlineIndex);
					buffer = buffer.slice(newlineIndex + 1);
					handleLine(line);
					if (settled) {
						return;
					}
				}
			});
			socket.on("error", (error) => finish(toError(error)));
			socket.on("end", () => {
				if (settled) {
					return;
				}
				if (buffer.trim()) {
					handleLine(buffer);
					if (settled) {
						return;
					}
				}
				finish(
					new Error(
						`Herdr ${method} connection closed without a response`,
					),
				);
			});
			socket.on("close", () => {
				if (!settled) {
					finish(
						new Error(
							`Herdr ${method} connection closed without a response`,
						),
					);
				}
			});
			timer = setTimeout(() => {
				finish(new Error(`Herdr ${method} timed out`));
			}, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
			timer.unref?.();
		});
	}

	async getTab(signal?: AbortSignal): Promise<HerdrTabInfo> {
		const result = await this.request(
			"tab.get",
			{ tab_id: this.tabId },
			{ signal },
		);
		const tab = findTabInfo(result);
		if (!tab) {
			throw new Error("Herdr tab.get returned no tab information");
		}
		if (tab.tab_id && tab.tab_id !== this.tabId) {
			throw new Error(
				`Herdr tab.get returned another tab (${tab.tab_id})`,
			);
		}
		return tab;
	}

	async listTabs(
		workspaceId?: string,
		signal?: AbortSignal,
	): Promise<HerdrTabInfo[] | undefined> {
		try {
			const params: Record<string, unknown> = workspaceId
				? { workspace_id: workspaceId }
				: {};
			const result = await this.request("tab.list", params, {
				timeoutMs: TAB_LIST_TIMEOUT_MS,
				signal,
			});
			const tabs = Array.isArray(result?.tabs)
				? result.tabs
				: Array.isArray(result)
					? result
					: undefined;
			if (!tabs) {
				return undefined;
			}
			return tabs.filter(
				(tab: unknown): tab is HerdrTabInfo =>
					!!tab && typeof tab === "object",
			);
		} catch (error) {
			debugLog("tab.list failed", error);
			return undefined;
		}
	}

	async isUnnamedTab(
		tab: HerdrTabInfo,
		signal?: AbortSignal,
	): Promise<boolean> {
		const label = typeof tab.label === "string" ? tab.label : undefined;
		if (label === undefined) {
			return false;
		}
		// Default labels are numbers; anything else was set by a person.
		if (!/^\d+$/.test(label)) {
			return false;
		}
		// Default labels use the tab's position in its workspace, which can
		// differ from its public number after tabs are closed or moved. Always
		// check tab.list before deciding for numeric labels: a manual label that
		// happens to equal the public number must not be mistaken for a default.
		const tabs = await this.listTabs(tab.workspace_id, signal);
		if (tabs) {
			const scoped = tab.workspace_id
				? tabs.filter(
						(candidate) =>
							candidate.workspace_id === tab.workspace_id,
					)
				: tabs;
			const index = scoped.findIndex(
				(candidate) => candidate.tab_id === tab.tab_id,
			);
			return index >= 0 && label === String(index + 1);
		}
		// Compatibility fallback if tab.list is unavailable (older sockets or
		// a transient failure): assume the public number is the default label.
		return (
			typeof tab.number === "number" &&
			label === String(tab.number)
		);
	}

	async renameTab(label: string, signal?: AbortSignal): Promise<void> {
		await this.request(
			"tab.rename",
			{
				tab_id: this.tabId,
				label,
			},
			{ signal },
		);
	}
}

type TabBackend = {
	readonly stateKey: string;
	getTab(signal?: AbortSignal): Promise<HerdrTabInfo>;
	isUnnamedTab(
		tab: HerdrTabInfo,
		signal?: AbortSignal,
	): Promise<boolean>;
	renameTab(label: string, signal?: AbortSignal): Promise<void>;
};

/**
 * Herdr app 0.1.x + herdr-core (hc):
 * - HC_TERMINAL_ID / HC_TERMINAL_SOCKET identify the terminal in herdr-core.
 * - herdr-core `terminal.get` maps the terminal's `herdr.tab` label to a tab.
 * - herdr-app control socket lists spaces/tabs and runs `tab.rename`.
 */
class HerdrAppClient implements TabBackend {
	readonly stateKey: string;
	private readonly coreSocketPath: string;
	private readonly terminalId: string;
	private readonly appSocketPath: string;
	private requestSeq = 0;

	constructor(coreSocketPath: string, terminalId: string) {
		this.coreSocketPath = coreSocketPath;
		this.terminalId = terminalId;
		this.stateKey = `hc:${terminalId}`;
		const appHome =
			process.env.HERDR_APP_HOME ||
			path.join(os.homedir(), ".config", "herdr-app");
		this.appSocketPath = path.join(appHome, "herdr-app.sock");
	}

	private async coreRequest(
		method: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<any> {
		const id = `pi-herdr-tab-title-core:${Date.now()}:${++this.requestSeq}`;
		const message = await sendJsonLine(
			this.coreSocketPath,
			{
				jsonrpc: "2.0",
				id,
				method,
				params,
			},
			{
				label: `herdr-core ${method}`,
				signal,
				matchId: id,
			},
		);
		if (message.error) {
			const code =
				typeof message.error.code === "string" ||
				typeof message.error.code === "number"
					? String(message.error.code)
					: "herdr_core_error";
			const text =
				typeof message.error.message === "string"
					? message.error.message
					: code;
			throw new Error(`${code}: ${text}`);
		}
		return message.result;
	}

	private async appRequest(
		command: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<any> {
		const message = await sendJsonLine(
			this.appSocketPath,
			command,
			{
				label: "Herdr window",
				timeoutMs: 10000,
				signal,
			},
		);
		if (message.error) {
			throw new Error(
				typeof message.error === "string"
					? message.error
					: JSON.stringify(message.error),
			);
		}
		return message;
	}

	private async resolveTab(signal?: AbortSignal): Promise<{
		space: any;
		tab: any;
		index: number;
	}> {
		let labelTabId: string | undefined;
		try {
			const terminal = await this.coreRequest(
				"terminal.get",
				{ terminal: this.terminalId },
				signal,
			);
			const info = terminal?.terminal ?? terminal;
			const labels = info?.labels;
			if (
				labels &&
				typeof labels === "object" &&
				typeof labels["herdr.tab"] === "string"
			) {
				labelTabId = labels["herdr.tab"];
			}
		} catch (error) {
			debugLog("herdr-core terminal.get failed", error);
		}

		const world = await this.appRequest({ ls: true }, signal);
		const spaces = Array.isArray(world?.spaces) ? world.spaces : [];
		let fallback:
			| { space: any; tab: any; index: number }
			| undefined;
		for (const space of spaces) {
			if (!space || typeof space !== "object") {
				continue;
			}
			const tabs = Array.isArray(space.tabs) ? space.tabs : [];
			for (let index = 0; index < tabs.length; index++) {
				const tab = tabs[index];
				if (!tab || typeof tab !== "object") {
					continue;
				}
				const terminals = Array.isArray(tab.terminals)
					? tab.terminals
					: [];
				const hasTerminal = terminals.some(
					(candidate: any) =>
						candidate &&
						candidate.terminal === this.terminalId,
				);
				if (hasTerminal) {
					fallback = { space, tab, index };
				}
				if (labelTabId && tab.id === labelTabId) {
					return { space, tab, index };
				}
			}
		}
		if (fallback) {
			return fallback;
		}
		throw new Error(
			`Herdr tab for terminal ${this.terminalId} not found`,
		);
	}

	async getTab(signal?: AbortSignal): Promise<HerdrTabInfo> {
		const { space, tab, index } = await this.resolveTab(signal);
		return {
			tab_id: typeof tab.id === "string" ? tab.id : undefined,
			workspace_id:
				typeof space.id === "string" ? space.id : undefined,
			number: index + 1,
			label:
				typeof tab.name === "string" ? tab.name : String(index + 1),
		};
	}

	async isUnnamedTab(
		tab: HerdrTabInfo,
		signal?: AbortSignal,
	): Promise<boolean> {
		const label = typeof tab.label === "string" ? tab.label : undefined;
		if (label === undefined || !/^\d+$/.test(label)) {
			return false;
		}
		const { tab: current, index } = await this.resolveTab(signal);
		if (tab.tab_id && current.id && tab.tab_id !== current.id) {
			return false;
		}
		// herdr-app has no explicit "custom name" flag: a tab is unnamed when
		// its name equals its current 1-based position in the space.
		return label === String(index + 1);
	}

	async renameTab(label: string, signal?: AbortSignal): Promise<void> {
		const { tab } = await this.resolveTab(signal);
		const id = typeof tab.id === "string" ? tab.id : "";
		if (!id) {
			throw new Error("Herdr tab has no id");
		}
		await this.appRequest(
			{ do: "tab.rename", args: { id, name: label } },
			signal,
		);
	}
}

function extractAssistantText(message: any): string {
	if (!message) {
		return "";
	}
	if (typeof message.content === "string") {
		return message.content;
	}
	if (!Array.isArray(message.content)) {
		return "";
	}
	return message.content
		.filter(
			(part: any) =>
				part && part.type === "text" && typeof part.text === "string",
		)
		.map((part: any) => part.text)
		.join("\n");
}

function truncateCodePoints(text: string, maxChars: number): string {
	const points = Array.from(text);
	if (points.length <= maxChars) {
		return text;
	}
	return points.slice(0, maxChars).join("");
}

function limitTitleWords(
	title: string,
	maxWords: number = TITLE_MAX_WORDS,
): string {
	const words = title.match(/\S+/g);
	if (!words || words.length <= maxWords) {
		return title;
	}
	return words.slice(0, maxWords).join(" ");
}

function cleanGeneratedTitle(raw: string): string {
	let text = raw.trim();
	text = text.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "").trim();

	const firstLine =
		text
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? "";

	let title = firstLine
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^#{1,6}\s+/, "")
		.trim();

	const prefixPattern =
		/^(?:here(?:'s| is)(?: a)? (?:short |concise )?)?(?:tab\s+)?(?:title|name|название|заголовок)\s*[:–—-]\s*/i;
	for (let pass = 0; pass < 6; pass++) {
		const before = title;
		title = title
			.replace(/^(?:[-*•]\s+)/, "")
			.replace(prefixPattern, "")
			.replace(/^["'`“”«»]+/, "")
			.replace(/["'`“”«»]+$/, "")
			.replace(/^(?:\*{1,2}|_{1,2}|`+)/, "")
			.replace(/(?:\*{1,2}|_{1,2}|`+)$/, "")
			.replace(/^#{1,6}\s+/, "")
			.trim();
		if (title === before) {
			break;
		}
	}

	title = title.replace(/[.!?,;:…]+$/g, "").trim();
	title = limitTitleWords(title);

	if (title.length > TITLE_MAX_CHARS) {
		title = truncateCodePoints(title, TITLE_MAX_CHARS).trim();
		title = title.replace(/[\s.,;:!?–—-]+$/g, "").trim();
	}
	return title;
}

function normalizeManualTitle(raw: string): string {
	let title = raw
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	title = limitTitleWords(title);
	if (title.length > MANUAL_TITLE_MAX_CHARS) {
		title = truncateCodePoints(title, MANUAL_TITLE_MAX_CHARS).trim();
	}
	return title;
}

function truncateMiddle(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}
	const marker = "\n\n[... middle omitted ...]\n\n";
	const budget = Math.max(0, maxChars - marker.length);
	const headLength = Math.floor(budget * 0.6);
	const tailLength = budget - headLength;
	return `${text.slice(0, headLength)}${marker}${tailLength > 0 ? text.slice(-tailLength) : ""}`;
}

function buildAutoTitleRequest(prompt: string): string {
	return [
		"Write a short tab title for the user request below.",
		"Use the same language as the user's request.",
		"",
		"<user_request>",
		truncateMiddle(prompt.trim(), PROMPT_MAX_CHARS),
		"</user_request>",
	].join("\n");
}

function buildHistoryTitleRequest(history: string): string {
	return [
		"Write a short tab title for the conversation below.",
		"Use the language predominantly used by the user in the conversation.",
		"",
		"<conversation>",
		truncateMiddle(history.trim(), HISTORY_MAX_CHARS),
		"</conversation>",
	].join("\n");
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") {
		return content.trim();
	}
	if (!Array.isArray(content)) {
		return "";
	}
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") {
			continue;
		}
		const block = part as { type?: unknown; text?: unknown };
		if (
			block.type === "text" &&
			typeof block.text === "string" &&
			block.text.trim()
		) {
			parts.push(block.text.trim());
		}
	}
	return parts.join("\n");
}

function extractToolNames(content: unknown): string[] {
	if (!Array.isArray(content)) {
		return [];
	}
	const names: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") {
			continue;
		}
		const block = part as { type?: unknown; name?: unknown };
		if (
			block.type === "toolCall" &&
			typeof block.name === "string" &&
			block.name.trim()
		) {
			names.push(block.name.trim());
		}
	}
	return names;
}

function getContextEntries(ctx: ExtensionContext): LooseEntry[] {
	try {
		const entries = ctx.sessionManager.buildContextEntries();
		if (Array.isArray(entries)) {
			return entries as LooseEntry[];
		}
	} catch (error) {
		debugLog("buildContextEntries failed", error);
	}
	try {
		const branch = ctx.sessionManager.getBranch();
		if (Array.isArray(branch)) {
			return branch as LooseEntry[];
		}
	} catch (error) {
		debugLog("getBranch failed", error);
	}
	return [];
}

function getProjectedMessages(
	ctx: ExtensionContext,
): LooseMessage[] | undefined {
	try {
		const manager = ctx.sessionManager as any;
		if (typeof manager?.buildSessionProjection === "function") {
			const projection = manager.buildSessionProjection();
			if (projection && Array.isArray(projection.messages)) {
				return projection.messages.filter(
					(message: unknown): message is LooseMessage =>
						!!message && typeof message === "object",
				);
			}
		}
	} catch (error) {
		debugLog("buildSessionProjection failed", error);
	}
	return undefined;
}

function summaryFromMessage(message: LooseMessage): string {
	if (typeof message.summary === "string" && message.summary.trim()) {
		return message.summary.trim();
	}
	return extractMessageText(message.content).trim();
}

function buildConversationTextFromMessages(
	messages: LooseMessage[],
): string {
	const sections: string[] = [];
	for (const message of messages) {
		if (!message || typeof message !== "object") {
			continue;
		}
		const role = message.role;
		if (role === "compactionSummary" || role === "branchSummary") {
			const summary = summaryFromMessage(message);
			if (summary) {
				sections.push(
					`${role === "compactionSummary" ? "Conversation summary" : "Branch summary"}:\n${summary}`,
				);
			}
			continue;
		}
		if (role !== "user" && role !== "assistant") {
			continue;
		}
		const text = extractMessageText(message.content);
		const toolNames =
			role === "assistant" ? extractToolNames(message.content) : [];
		const lines: string[] = [];
		if (text) {
			lines.push(text);
		}
		if (toolNames.length > 0) {
			lines.push(`[tools: ${toolNames.join(", ")}]`);
		}
		if (lines.length === 0) {
			continue;
		}
		sections.push(
			`${role === "user" ? "User" : "Assistant"}: ${lines.join("\n")}`,
		);
	}
	return sections.join("\n\n");
}

function buildConversationTextFromEntries(
	entries: LooseEntry[],
): string {
	const sections: string[] = [];
	const edits = new Map<string, { content?: unknown } | null>();
	for (const entry of entries) {
		if (
			entry &&
			entry.type === "context_edit" &&
			typeof entry.targetId === "string"
		) {
			edits.set(entry.targetId, entry.replacement ?? null);
		}
	}
	let sawCompaction = false;
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") {
			continue;
		}
		if (entry.type === "context_edit") {
			continue;
		}
		if (entry.type === "compaction") {
			// Older compactions retained inside the newest kept range are not
			// part of the model-visible context.
			if (sawCompaction) {
				continue;
			}
			sawCompaction = true;
			if (typeof entry.summary === "string" && entry.summary.trim()) {
				sections.push(
					`Conversation summary:\n${entry.summary.trim()}`,
				);
			}
			continue;
		}
		if (
			entry.type === "branch_summary" &&
			typeof entry.summary === "string" &&
			entry.summary.trim()
		) {
			sections.push(`Branch summary:\n${entry.summary.trim()}`);
			continue;
		}
		if (
			entry.type !== "message" ||
			!entry.message ||
			typeof entry.message !== "object"
		) {
			continue;
		}
		let content = entry.message.content;
		if (typeof entry.id === "string" && edits.has(entry.id)) {
			const edit = edits.get(entry.id);
			if (edit === null) {
				continue;
			}
			if (edit && "content" in edit) {
				content = edit.content;
			}
		}
		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") {
			continue;
		}
		const text = extractMessageText(content);
		const toolNames =
			role === "assistant" ? extractToolNames(content) : [];
		const lines: string[] = [];
		if (text) {
			lines.push(text);
		}
		if (toolNames.length > 0) {
			lines.push(`[tools: ${toolNames.join(", ")}]`);
		}
		if (lines.length === 0) {
			continue;
		}
		sections.push(
			`${role === "user" ? "User" : "Assistant"}: ${lines.join("\n")}`,
		);
	}
	return sections.join("\n\n");
}

function buildConversationText(ctx: ExtensionContext): string {
	const projected = getProjectedMessages(ctx);
	if (projected) {
		return buildConversationTextFromMessages(projected);
	}
	return buildConversationTextFromEntries(getContextEntries(ctx));
}

async function generateTitle(
	ctx: TitleContext,
	requestText: string,
	signal?: AbortSignal,
): Promise<string> {
	const model = ctx.model;
	if (!model) {
		throw new Error("no active Pi model");
	}
	const registry = ctx.modelRegistry;
	if (!registry || typeof registry.streamSimple !== "function") {
		throw new Error("model registry is unavailable");
	}
	if (signal?.aborted) {
		throw new Error("title generation was aborted");
	}

	let sessionId: string | undefined;
	try {
		sessionId = ctx.sessionManager?.getSessionId?.();
	} catch (error) {
		debugLog("could not read Pi session id", error);
	}
	if (!sessionId) {
		sessionId = process.env.PI_SESSION_ID;
	}

	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (signal) {
		signal.addEventListener("abort", onAbort, { once: true });
	}
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		const stream = registry.streamSimple(
			model,
			{
				systemPrompt: TITLE_SYSTEM_PROMPT,
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: requestText }],
						timestamp: Date.now(),
					},
				],
			},
			{
				reasoning: "minimal",
				cacheRetention: "none",
				maxTokens: TITLE_MAX_TOKENS,
				signal: controller.signal,
				// OpenCode-based providers route requests with this header/session id.
				...(sessionId ? { sessionId } : {}),
			},
		);

		const timedOut = new Promise<never>((_, reject) => {
			timeout = setTimeout(() => {
				controller.abort();
				reject(new Error("title generation timed out"));
			}, MODEL_TIMEOUT_MS);
			timeout.unref?.();
		});

		const response = await Promise.race([stream.result(), timedOut]);
		if (!response) {
			throw new Error("model returned no response");
		}
		if (response.stopReason === "aborted") {
			throw new Error("title generation was aborted");
		}
		if (response.stopReason === "error") {
			throw new Error(response.errorMessage || "model request failed");
		}
		const title = cleanGeneratedTitle(extractAssistantText(response));
		if (!title) {
			throw new Error("model returned an empty title");
		}
		return title;
	} finally {
		if (timeout) {
			clearTimeout(timeout);
		}
		if (signal) {
			signal.removeEventListener("abort", onAbort);
		}
	}
}

export default function herdrTabTitleExtension(pi: ExtensionAPI): void {
	const client: TabBackend | null = (() => {
		const herdrSocketPath = process.env.HERDR_SOCKET_PATH;
		const herdrTabId = process.env.HERDR_TAB_ID;
		if (
			process.env.HERDR_ENV === "1" &&
			herdrSocketPath &&
			herdrTabId
		) {
			// Herdr 0.9.x socket API.
			return new HerdrClient(herdrSocketPath, herdrTabId);
		}
		const terminalId = process.env.HC_TERMINAL_ID;
		const coreSocketPath = process.env.HC_TERMINAL_SOCKET;
		if (terminalId && coreSocketPath) {
			// Herdr app 0.1.x + herdr-core (hc).
			return new HerdrAppClient(coreSocketPath, terminalId);
		}
		return null;
	})();
	if (!client) {
		// Completely inert outside a Herdr-managed Pi pane.
		return;
	}

	type Operation = {
		id: number;
		controller: AbortController;
		signal: AbortSignal;
	};

	let autoTitleHandled = false;
	let manualTitleSet = false;
	let operationSeq = 0;
	let activeOperation: Operation | null = null;
	let renameQueue: Promise<void> = Promise.resolve();

	const cancelActiveOperation = (): void => {
		if (activeOperation) {
			activeOperation.controller.abort();
			activeOperation = null;
		}
		operationSeq += 1;
	};

	const startOperation = (): Operation => {
		if (activeOperation) {
			activeOperation.controller.abort();
		}
		const controller = new AbortController();
		const op: Operation = {
			id: ++operationSeq,
			controller,
			signal: controller.signal,
		};
		activeOperation = op;
		return op;
	};

	const isCurrentOperation = (op: Operation): boolean =>
		op.id === operationSeq && !op.signal.aborted;

	const finishOperation = (op: Operation): void => {
		if (activeOperation?.id === op.id) {
			activeOperation = null;
		}
	};

	const enqueueRename = <T>(task: () => Promise<T>): Promise<T> => {
		const run = renameQueue.then(task, task);
		renameQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	pi.on("session_start", () => {
		cancelActiveOperation();
		autoTitleHandled = false;
		manualTitleSet = false;
	});

	pi.on("session_shutdown", () => {
		cancelActiveOperation();
		autoTitleHandled = true;
	});

	const isOwnAutoTitle = (tab: HerdrTabInfo): boolean => {
		const label = typeof tab.label === "string" ? tab.label : undefined;
		if (!label) {
			return false;
		}
		return getRememberedAutoTitle(client.stateKey) === label;
	};

	const autoRename = async (
		op: Operation,
		ctx: ExtensionContext,
		prompt: string,
	): Promise<void> => {
		try {
			if (!isCurrentOperation(op) || manualTitleSet) {
				return;
			}
			const before = await client.getTab(op.signal);
			if (!isCurrentOperation(op) || manualTitleSet) {
				return;
			}
			if (!(await client.isUnnamedTab(before, op.signal))) {
				if (!isOwnAutoTitle(before)) {
					debugLog(
						"tab already has a custom name; skipping auto-title",
					);
					return;
				}
				debugLog("replacing previous auto-title");
			}
			if (!isCurrentOperation(op) || manualTitleSet) {
				return;
			}

			const title = await generateTitle(
				ctx,
				buildAutoTitleRequest(prompt),
				op.signal,
			);
			if (!isCurrentOperation(op) || manualTitleSet) {
				return;
			}

			await enqueueRename(async () => {
				if (!isCurrentOperation(op) || manualTitleSet) {
					return;
				}
				const latest = await client.getTab(op.signal);
				if (!isCurrentOperation(op) || manualTitleSet) {
					return;
				}
				if (!(await client.isUnnamedTab(latest, op.signal))) {
					if (!isOwnAutoTitle(latest)) {
						debugLog(
							"tab was named while generating; skipping auto-title",
						);
						return;
					}
				}
				if (!isCurrentOperation(op) || manualTitleSet) {
					return;
				}
				await client.renameTab(title, op.signal);
				rememberAutoTitle(client.stateKey, title);
				debugLog("auto-renamed tab", title);
			});
		} catch (error) {
			// Auto-titling is best-effort and must never disturb the agent loop.
			debugLog("auto-title failed", error);
		} finally {
			finishOperation(op);
		}
	};

	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "user") {
			return;
		}
		if (autoTitleHandled || manualTitleSet) {
			return;
		}
		const prompt =
			typeof event.prompt === "string" ? event.prompt.trim() : "";
		if (!prompt) {
			return;
		}
		if (!ctx.model) {
			debugLog("no active model; skipping auto-title");
			return;
		}
		autoTitleHandled = true;

		const op = startOperation();
		// Fire-and-forget: do not await title generation in the event handler.
		const timer = setTimeout(() => {
			void autoRename(op, ctx, prompt);
		}, 0);
		timer.unref?.();
	});

	const regenerateFromHistory = async (
		op: Operation,
		ctx: ExtensionContext,
		history: string,
	): Promise<void> => {
		try {
			const title = await generateTitle(
				ctx,
				buildHistoryTitleRequest(history),
				op.signal,
			);
			if (!isCurrentOperation(op)) {
				return;
			}
			await enqueueRename(async () => {
				if (!isCurrentOperation(op)) {
					return;
				}
				await client.getTab(op.signal);
				if (!isCurrentOperation(op)) {
					return;
				}
				await client.renameTab(title, op.signal);
				rememberAutoTitle(client.stateKey, title);
			});
			if (!isCurrentOperation(op)) {
				return;
			}
			notify(ctx, `Herdr tab renamed to: ${title}`, "info");
			debugLog("renamed tab from history", title);
		} catch (error) {
			if (isCurrentOperation(op)) {
				notify(
					ctx,
					`Could not rename Herdr tab: ${errorMessage(error)}`,
					"error",
				);
			}
			debugLog("history rename failed", error);
		} finally {
			finishOperation(op);
		}
	};

	pi.registerCommand("rename", {
		description:
			"Regenerate the Herdr tab title from history, or set it with /rename <title>",
		handler: async (args, ctx) => {
			// Once the user explicitly uses /rename, automatic first-prompt
			// titling should not run later in this session.
			autoTitleHandled = true;

			const raw = args.trim();
			if (raw) {
				const title = normalizeManualTitle(raw);
				if (!title) {
					notify(ctx, "Title cannot be empty", "warning");
					return;
				}
				const op = startOperation();
				manualTitleSet = true;
				try {
					await enqueueRename(async () => {
						if (!isCurrentOperation(op)) {
							return;
						}
						await client.getTab(op.signal);
						if (!isCurrentOperation(op)) {
							return;
						}
						await client.renameTab(title, op.signal);
						forgetAutoTitle(client.stateKey);
					});
					if (isCurrentOperation(op)) {
						notify(
							ctx,
							`Herdr tab renamed to: ${title}`,
							"info",
						);
					}
				} catch (error) {
					if (isCurrentOperation(op)) {
						notify(
							ctx,
							`Could not rename Herdr tab: ${errorMessage(error)}`,
							"error",
						);
					}
					debugLog("manual rename failed", error);
				} finally {
					finishOperation(op);
				}
				return;
			}

			const history = buildConversationText(ctx);
			if (!history.trim()) {
				notify(
					ctx,
					"No conversation history to generate a title from",
					"warning",
				);
				return;
			}

			const op = startOperation();
			manualTitleSet = false;
			notify(ctx, "Generating Herdr tab title…", "info");
			const timer = setTimeout(() => {
				void regenerateFromHistory(op, ctx, history);
			}, 0);
			timer.unref?.();
		},
	});
}

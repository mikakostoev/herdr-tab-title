import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import extension from "./index.ts";

type TabInfo = {
	tab_id: string;
	workspace_id: string;
	number: number;
	label: string;
	focused?: boolean;
	pane_count?: number;
	agent_status?: string;
};

type RecordedRequest = {
	id: string;
	method: string;
	params: Record<string, any>;
};

type MockServer = {
	socketPath: string;
	tabs: TabInfo[];
	requests: RecordedRequest[];
	handler?: (
		request: RecordedRequest,
		tabs: TabInfo[],
	) => Promise<any> | any;
	close(): Promise<void>;
};

async function startMockHerdr(
	tabs: TabInfo[] = [
		{
			tab_id: "w1:t1",
			workspace_id: "w1",
			number: 1,
			label: "1",
		},
	],
): Promise<MockServer> {
	const dir = fs.mkdtempSync(path.join("/tmp", "herdr-tab-title-"));
	const socketPath = path.join(dir, "herdr.sock");
	const requests: RecordedRequest[] = [];

	const defaultHandler = (request: RecordedRequest, currentTabs: TabInfo[]) => {
		const { id, method, params } = request;
		if (method === "tab.get") {
			const tab = currentTabs.find((t) => t.tab_id === params.tab_id);
			if (!tab) {
				return {
					id,
					error: {
						code: "tab_not_found",
						message: `tab ${params.tab_id} not found`,
					},
				};
			}
			return { id, result: { type: "tab_info", tab } };
		}
		if (method === "tab.list") {
			const list = params.workspace_id
				? currentTabs.filter(
						(t) => t.workspace_id === params.workspace_id,
					)
				: currentTabs;
			return { id, result: { type: "tab_list", tabs: list } };
		}
		if (method === "tab.rename") {
			const tab = currentTabs.find((t) => t.tab_id === params.tab_id);
			if (!tab) {
				return {
					id,
					error: {
						code: "tab_not_found",
						message: `tab ${params.tab_id} not found`,
					},
				};
			}
			tab.label = params.label;
			return { id, result: { type: "tab_info", tab: { ...tab } } };
		}
		return {
			id,
			error: {
				code: "unknown_method",
				message: `unknown method ${method}`,
			},
		};
	};

	const server = net.createServer((socket) => {
		socket.setEncoding("utf8");
		let buffer = "";
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let newlineIndex: number;
			while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);
				if (!line) {
					continue;
				}
				let request: RecordedRequest;
				try {
					request = JSON.parse(line);
				} catch {
					continue;
				}
				requests.push(request);
				const custom = mock.handler
					? mock.handler(request, mock.tabs)
					: undefined;
				Promise.resolve(custom ?? defaultHandler(request, mock.tabs))
					.then((response) => {
						if (!socket.destroyed) {
							socket.write(`${JSON.stringify(response)}\n`);
						}
					})
					.catch((error) => {
						if (!socket.destroyed) {
							socket.write(
								`${JSON.stringify({
									id: request.id,
									error: {
										code: "mock_error",
										message: String(error),
									},
								})}\n`,
							);
						}
					});
			}
		});
	});

	const mock: MockServer = {
		socketPath,
		tabs,
		requests,
		async close() {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});

	return mock;
}

type MockHerdrApp = {
	dir: string;
	coreSocketPath: string;
	appSocketPath: string;
	spaces: any[];
	coreRequests: any[];
	appRequests: any[];
	close(): Promise<void>;
};

async function startMockHerrApp(
	spaces: any[],
	options: { coreError?: boolean } = {},
): Promise<MockHerdrApp> {
	const dir = fs.mkdtempSync(path.join("/tmp", "herdr-tab-app-"));
	const coreSocketPath = path.join(dir, "core.sock");
	const appSocketPath = path.join(dir, "herdr-app.sock");
	const coreRequests: any[] = [];
	const appRequests: any[] = [];

	const reply = (socket: net.Socket, value: unknown) => {
		if (!socket.destroyed) {
			socket.write(`${JSON.stringify(value)}\n`);
		}
	};

	const coreServer = net.createServer((socket) => {
		socket.setEncoding("utf8");
		let buffer = "";
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let idx: number;
			while ((idx = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, idx).trim();
				buffer = buffer.slice(idx + 1);
				if (!line) continue;
				let request: any;
				try {
					request = JSON.parse(line);
				} catch {
					continue;
				}
				coreRequests.push(request);
				if (options.coreError) {
					reply(socket, {
						jsonrpc: "2.0",
						id: request.id,
						error: {
							code: "unavailable",
							message: "core unavailable",
						},
					});
					continue;
				}
				if (request.method === "terminal.get") {
					const terminalId = request.params?.terminal;
					let labels: Record<string, string> | undefined;
					let terminalFound = false;
					for (const space of spaces) {
						for (const tab of space.tabs ?? []) {
							for (const terminal of tab.terminals ?? []) {
								if (terminal.terminal === terminalId) {
									terminalFound = true;
									labels = {
										"herdr.tab": tab.id,
										"herdr.space": space.id,
									};
								}
							}
						}
					}
					if (terminalFound) {
						reply(socket, {
							jsonrpc: "2.0",
							id: request.id,
							result: { address: terminalId, labels },
						});
					} else {
						reply(socket, {
							jsonrpc: "2.0",
							id: request.id,
							error: {
								code: "not_found",
								message: "no terminal",
							},
						});
					}
				} else {
					reply(socket, {
						jsonrpc: "2.0",
						id: request.id,
						error: {
							code: "unknown_method",
							message: request.method,
						},
					});
				}
			}
		});
	});

	const appServer = net.createServer((socket) => {
		socket.setEncoding("utf8");
		let buffer = "";
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let idx: number;
			while ((idx = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, idx).trim();
				buffer = buffer.slice(idx + 1);
				if (!line) continue;
				let request: any;
				try {
					request = JSON.parse(line);
				} catch {
					continue;
				}
				appRequests.push(request);
				if (request.ls) {
					reply(socket, { spaces, recent: [] });
					continue;
				}
				if (request.do === "tab.rename") {
					const id = request.args?.id;
					let renamed = false;
					for (const space of spaces) {
						for (const tab of space.tabs ?? []) {
							if (tab.id === id) {
								tab.name = request.args.name;
								renamed = true;
							}
						}
					}
					reply(
						socket,
						renamed
							? { ok: true }
							: { error: `no tab ${id}` },
					);
					continue;
				}
				reply(socket, { error: "unknown command" });
			}
		});
	});

	await new Promise<void>((resolve, reject) => {
		coreServer.once("error", reject);
		coreServer.listen(coreSocketPath, () => resolve());
	});
	await new Promise<void>((resolve, reject) => {
		appServer.once("error", reject);
		appServer.listen(appSocketPath, () => resolve());
	});

	const mockApp: MockHerdrApp = {
		dir,
		coreSocketPath,
		appSocketPath,
		spaces,
		coreRequests,
		appRequests,
		async close() {
			await Promise.all([
				new Promise<void>((resolve) => coreServer.close(() => resolve())),
				new Promise<void>((resolve) => appServer.close(() => resolve())),
			]);
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
	extraCleanups.push(() => mockApp.close());
	return mockApp;
}

function makeFakePi() {
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	const commands = new Map<string, any>();
	const pi = {
		on(event: string, handler: (event: any, ctx: any) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, options: any) {
			commands.set(name, options);
		},
	};
	return {
		pi: pi as any,
		handlers,
		commands,
		async emit(event: string, payload: any, ctx: any) {
			for (const handler of handlers.get(event) ?? []) {
				await handler(payload, ctx);
			}
		},
	};
}

type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

type ModelCall = {
	model: any;
	context: any;
	options: any;
};

function makeCtx(options: {
	titleText?: string | (() => string | Promise<string>);
	entries?: any[];
	resultPromise?: Promise<any>;
	hasUI?: boolean;
} = {}) {
	const notifications: Array<{ message: string; level: string }> = [];
	const modelCalls: ModelCall[] = [];
	const model = {
		id: "test-model",
		provider: "test-provider",
		reasoning: true,
	};

	const modelRegistry = {
		streamSimple(
			calledModel: any,
			context: any,
			streamOptions: any,
		) {
			modelCalls.push({
				model: calledModel,
				context,
				options: streamOptions,
			});
			const resultPromise =
				options.resultPromise ??
				(async () => {
					const text =
						typeof options.titleText === "function"
							? await options.titleText()
							: (options.titleText ?? "Fix login flow");
					return {
						role: "assistant",
						content: [{ type: "text", text }],
						stopReason: "stop",
						errorMessage: undefined,
					};
				})();
			return {
				result: () => resultPromise,
				[Symbol.asyncIterator]: async function* () {},
			};
		},
	};

	const entries = options.entries ?? [];
	const ctx = {
		hasUI: options.hasUI ?? true,
		ui: {
			notify(message: string, level: string) {
				notifications.push({ message, level });
			},
		},
		model,
		modelRegistry,
		sessionManager: {
			buildContextEntries: () => entries,
			getBranch: () => entries,
			getSessionId: () => "test-session-id",
		},
	};

	return { ctx: ctx as any, notifications, modelCalls, model };
}

async function waitFor<T>(
	predicate: () => T | undefined | false,
	timeoutMs = 2000,
): Promise<T> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		const value = predicate();
		if (value) {
			return value;
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("waitFor timed out");
}

const sleep = (ms: number) =>
	new Promise((resolve) => setTimeout(resolve, ms));

const ENV_KEYS = [
	"HERDR_ENV",
	"HERDR_SOCKET_PATH",
	"HERDR_TAB_ID",
	"HERDR_TAB_TITLE_DEBUG",
	"HC_TERMINAL_ID",
	"HC_TERMINAL_SOCKET",
	"HERDR_APP_HOME",
	"HERDR_TAB_TITLE_STATE_FILE",
] as const;
let savedEnv: Record<string, string | undefined> = {};
let mock: MockServer | undefined;
let extraCleanups: Array<() => Promise<void>> = [];
let stateDir: string | undefined;

beforeEach(() => {
	savedEnv = {};
	for (const key of ENV_KEYS) {
		savedEnv[key] = process.env[key];
		delete process.env[key];
	}
	extraCleanups = [];
	stateDir = fs.mkdtempSync(path.join("/tmp", "herdr-tab-title-state-"));
	process.env.HERDR_TAB_TITLE_STATE_FILE = path.join(
		stateDir,
		"auto-titles.json",
	);
});

afterEach(async () => {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = savedEnv[key];
		}
	}
	if (mock) {
		await mock.close();
		mock = undefined;
	}
	for (const cleanup of extraCleanups) {
		await cleanup();
	}
	extraCleanups = [];
	if (stateDir) {
		fs.rmSync(stateDir, { recursive: true, force: true });
		stateDir = undefined;
	}
});

function activateHerdr(server: MockServer): void {
	process.env.HERDR_ENV = "1";
	process.env.HERDR_SOCKET_PATH = server.socketPath;
	process.env.HERDR_TAB_ID = "w1:t1";
}

describe("herdr-tab-title extension", () => {
	test("is completely inert outside Herdr", () => {
		const fake = makeFakePi();
		extension(fake.pi);
		expect(fake.handlers.size).toBe(0);
		expect(fake.commands.size).toBe(0);
	});

	test("stays inert when a Herdr env variable is missing", () => {
		process.env.HERDR_ENV = "1";
		process.env.HERDR_SOCKET_PATH = "/tmp/only-socket.sock";
		delete process.env.HERDR_TAB_ID;
		const fake = makeFakePi();
		extension(fake.pi);
		expect(fake.handlers.size).toBe(0);
		expect(fake.commands.size).toBe(0);
	});

	test("auto-titles once on the first user prompt with minimal reasoning", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		expect(fake.commands.has("rename")).toBe(true);

		const { ctx, modelCalls } = makeCtx({
			titleText: '  "Fix login flow."  ',
		});
		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Почини вход в систему, пожалуйста",
			},
			ctx,
		);

		await waitFor(() => mock!.tabs[0].label === "Fix login flow");

		expect(mock.requests.map((r) => r.method)).toEqual([
			"tab.get",
			"tab.list",
			"tab.get",
			"tab.list",
			"tab.rename",
		]);
		expect(mock.requests[0].params).toEqual({ tab_id: "w1:t1" });
		expect(mock.requests[4].params).toEqual({
			tab_id: "w1:t1",
			label: "Fix login flow",
		});

		expect(modelCalls).toHaveLength(1);
		expect(modelCalls[0].options.reasoning).toBe("minimal");
		expect(modelCalls[0].options.cacheRetention).toBe("none");
		expect(modelCalls[0].options.sessionId).toBe("test-session-id");
		expect(modelCalls[0].options.signal).toBeInstanceOf(
			AbortSignal,
		);
		expect(modelCalls[0].context.systemPrompt).toContain(
			"same language",
		);
		expect(
			modelCalls[0].context.messages[0].content[0].text,
		).toContain("Почини вход в систему, пожалуйста");

		// Subsequent messages must not trigger another generation.
		const requestCount = mock.requests.length;
		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Ещё одна просьба",
			},
			ctx,
		);
		await sleep(50);
		expect(modelCalls).toHaveLength(1);
		expect(mock.requests).toHaveLength(requestCount);
	});

	test("does not overwrite a manually named tab automatically", async () => {
		mock = await startMockHerdr([
			{
				tab_id: "w1:t1",
				workspace_id: "w1",
				number: 1,
				label: "My custom tab",
			},
		]);
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, modelCalls } = makeCtx();

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Do some work",
			},
			ctx,
		);

		await waitFor(() => mock!.requests.length >= 1);
		await sleep(80);
		expect(modelCalls).toHaveLength(0);
		expect(mock.requests.map((r) => r.method)).toEqual(["tab.get"]);
		expect(mock.tabs[0].label).toBe("My custom tab");
	});

	test("recognizes the default label of a reordered tab via tab.list", async () => {
		mock = await startMockHerdr([
			{
				tab_id: "w1:t1",
				workspace_id: "w1",
				number: 2,
				label: "1",
			},
		]);
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx } = makeCtx({ titleText: "Renumbered tab" });

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Check the renumbered tab",
			},
			ctx,
		);

		await waitFor(() => mock!.tabs[0].label === "Renumbered tab");
		expect(mock.requests.map((r) => r.method)).toEqual([
			"tab.get",
			"tab.list",
			"tab.get",
			"tab.list",
			"tab.rename",
		]);
	});

	test("/rename <title> sets the tab name manually", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, notifications } = makeCtx();

		await fake.commands.get("rename").handler("  New title  ", ctx);

		expect(mock.tabs[0].label).toBe("New title");
		expect(mock.requests.map((r) => r.method)).toEqual([
			"tab.get",
			"tab.rename",
		]);
		expect(notifications).toContainEqual({
			message: "Herdr tab renamed to: New title",
			level: "info",
		});
	});

	test("/rename regenerates a title from the full conversation history", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const entries = [
			{
				type: "compaction",
				summary: "Earlier work summary",
			},
			{
				type: "message",
				message: {
					role: "user",
					content: [{ type: "text", text: "First question" }],
				},
			},
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "First answer" },
						{ type: "toolCall", name: "bash", arguments: {} },
					],
				},
			},
			{
				type: "message",
				message: {
					role: "user",
					content: "Latest request",
				},
			},
		];
		const { ctx, modelCalls, notifications } = makeCtx({
			titleText: "Investigate login bug",
			entries,
		});

		await fake.commands.get("rename").handler("", ctx);
		expect(notifications).toContainEqual({
			message: "Generating Herdr tab title…",
			level: "info",
		});

		await waitFor(
			() => mock!.tabs[0].label === "Investigate login bug",
		);
		await waitFor(() =>
			notifications.some(
				(n) =>
					n.level === "info" &&
					n.message ===
						"Herdr tab renamed to: Investigate login bug",
			),
		);

		expect(modelCalls).toHaveLength(1);
		const requestText =
			modelCalls[0].context.messages[0].content[0].text;
		expect(requestText).toContain("Earlier work summary");
		expect(requestText).toContain("User: First question");
		expect(requestText).toContain("Assistant: First answer");
		expect(requestText).toContain("[tools: bash]");
		expect(requestText).toContain("User: Latest request");
		expect(modelCalls[0].options.reasoning).toBe("minimal");
	});

	test("/rename wins over an in-flight automatic generation", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const pending = deferred<any>();
		const { ctx, modelCalls } = makeCtx({
			resultPromise: pending.promise,
		});

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Long running request",
			},
			ctx,
		);

		await waitFor(() => modelCalls.length === 1);
		await fake.commands
			.get("rename")
			.handler("Manual override", ctx);
		expect(mock.tabs[0].label).toBe("Manual override");

		pending.resolve({
			role: "assistant",
			content: [{ type: "text", text: "Auto-generated title" }],
			stopReason: "stop",
		});
		await sleep(80);
		expect(mock.tabs[0].label).toBe("Manual override");
	});

	test("handles Herdr errors without breaking the command", async () => {
		mock = await startMockHerdr();
		mock.handler = (request) => {
			if (request.method === "tab.get") {
				return {
					id: request.id,
					result: {
						type: "tab_info",
						tab: {
							tab_id: "w1:t1",
							workspace_id: "w1",
							number: 1,
							label: "1",
						},
					},
				};
			}
			return {
				id: request.id,
				error: {
					code: "tab_not_found",
					message: "tab disappeared",
				},
			};
		};
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, notifications } = makeCtx();

		await fake.commands.get("rename").handler("Some title", ctx);
		expect(notifications).toContainEqual({
			message: "Could not rename Herdr tab: tab_not_found: tab disappeared",
			level: "error",
		});
	});

	test("auto-title failures are swallowed", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const pending = deferred<any>();
		const { ctx } = makeCtx({ resultPromise: pending.promise });

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Do something",
			},
			ctx,
		);
		await waitFor(() => mock!.requests.length >= 1);
		pending.reject(new Error("provider exploded"));
		await sleep(80);
		expect(mock.tabs[0].label).toBe("1");
	});

	test("does not overwrite a numeric manual label that matches the public tab number", async () => {
		mock = await startMockHerdr([
			{
				tab_id: "w1:t2",
				workspace_id: "w1",
				number: 2,
				label: "1",
			},
			{
				tab_id: "w1:t1",
				workspace_id: "w1",
				number: 3,
				label: "3",
			},
		]);
		activateHerdr(mock);
		process.env.HERDR_TAB_ID = "w1:t1";

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, modelCalls } = makeCtx();

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Do not rename my numeric tab",
			},
			ctx,
		);
		await waitFor(() =>
			mock!.requests.some((r) => r.method === "tab.list"),
		);
		await sleep(50);
		expect(modelCalls).toHaveLength(0);
		expect(mock.tabs[1].label).toBe("3");
		expect(mock.requests.map((r) => r.method)).toEqual([
			"tab.get",
			"tab.list",
		]);
	});

	test("falls back to the public number when tab.list is unavailable", async () => {
		mock = await startMockHerdr();
		const baseHandler = (request: RecordedRequest, tabs: TabInfo[]) => {
			if (request.method === "tab.list") {
				return {
					id: request.id,
					error: {
						code: "unknown_method",
						message: "tab.list unsupported",
					},
				};
			}
			return undefined;
		};
		mock.handler = baseHandler;
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx } = makeCtx({ titleText: "Fallback title" });

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Rename despite no tab.list",
			},
			ctx,
		);
		await waitFor(() => mock!.tabs[0].label === "Fallback title");
	});

	test("session_shutdown aborts in-flight title generation", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const pending = deferred<any>();
		const { ctx, modelCalls } = makeCtx({
			resultPromise: pending.promise,
		});

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "This generation should be cancelled",
			},
			ctx,
		);
		await waitFor(() => modelCalls.length === 1);
		await fake.emit(
			"session_shutdown",
			{ type: "session_shutdown", reason: "new" },
			ctx,
		);
		expect(modelCalls[0].options.signal.aborted).toBe(true);

		pending.resolve({
			role: "assistant",
			content: [{ type: "text", text: "Stale title" }],
			stopReason: "stop",
		});
		await sleep(80);
		expect(mock.tabs[0].label).toBe("1");
	});

	test("/rename applies context_edit omissions and replacements", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const entries = [
			{
				type: "message",
				id: "m1",
				message: {
					role: "user",
					content: [{ type: "text", text: "Secret token" }],
				},
			},
			{
				type: "message",
				id: "m2",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Old answer" }],
				},
			},
			{
				type: "context_edit",
				targetId: "m1",
				replacement: null,
			},
			{
				type: "context_edit",
				targetId: "m2",
				replacement: { content: "Redacted answer" },
			},
			{
				type: "message",
				id: "m3",
				message: {
					role: "user",
					content: [{ type: "text", text: "Latest request" }],
				},
			},
		];
		const { ctx, modelCalls } = makeCtx({
			titleText: "Context edited title",
			entries,
		});

		await fake.commands.get("rename").handler("", ctx);
		await waitFor(
			() => mock!.tabs[0].label === "Context edited title",
		);

		const requestText =
			modelCalls[0].context.messages[0].content[0].text;
		expect(requestText).not.toContain("Secret token");
		expect(requestText).not.toContain("Old answer");
		expect(requestText).toContain("Redacted answer");
		expect(requestText).toContain("Latest request");
	});

	test("an unusable first prompt does not consume the auto-title attempt", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, modelCalls } = makeCtx({
			titleText: "Retried title",
		});

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "   ",
			},
			ctx,
		);
		await sleep(30);
		expect(modelCalls).toHaveLength(0);

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Real request",
			},
			ctx,
		);
		await waitFor(() => mock!.tabs[0].label === "Retried title");
		expect(modelCalls).toHaveLength(1);
	});

	test("works with Herdr app 0.1.x + herdr-core via HC_* environment", async () => {
		const app = await startMockHerrApp([
			{
				id: "sp1",
				name: "~",
				tabs: [
					{
						id: "tab1",
						name: "1",
						active: true,
						terminals: [{ terminal: "t1", pane: "p1" }],
					},
				],
			},
		]);
		process.env.HC_TERMINAL_ID = "t1";
		process.env.HC_TERMINAL_SOCKET = app.coreSocketPath;
		process.env.HERDR_APP_HOME = app.dir;

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, modelCalls } = makeCtx({
			titleText: "Fix herdr core tab",
		});

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Fix the herdr-core tab title",
			},
			ctx,
		);
		await waitFor(
			() => app.spaces[0].tabs[0].name === "Fix herdr core",
		);

		expect(app.coreRequests.map((r) => r.method)).toContain(
			"terminal.get",
		);
		expect(app.appRequests[0]).toEqual({ ls: true });
		const renameRequest = app.appRequests.find(
			(r) => r.do === "tab.rename",
		);
		expect(renameRequest?.args).toEqual({
			id: "tab1",
			name: "Fix herdr core",
		});
		expect(modelCalls[0].options.reasoning).toBe("minimal");
	});

	test("Herdr app backend preserves a manually named tab", async () => {
		const app = await startMockHerrApp([
			{
				id: "sp1",
				name: "~",
				tabs: [
					{
						id: "tab1",
						name: "Manual HC title",
						active: true,
						terminals: [{ terminal: "t1", pane: "p1" }],
					},
				],
			},
		]);
		process.env.HC_TERMINAL_ID = "t1";
		process.env.HC_TERMINAL_SOCKET = app.coreSocketPath;
		process.env.HERDR_APP_HOME = app.dir;

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, modelCalls } = makeCtx();

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Do not overwrite this title",
			},
			ctx,
		);
		await waitFor(() => app.appRequests.some((r) => r.ls));
		await sleep(50);

		expect(modelCalls).toHaveLength(0);
		expect(app.spaces[0].tabs[0].name).toBe("Manual HC title");
		expect(app.appRequests.some((r) => r.do === "tab.rename")).toBe(
			false,
		);
	});

	test("Herdr app backend treats numeric labels by current tab position", async () => {
		const app = await startMockHerrApp([
			{
				id: "sp1",
				name: "~",
				tabs: [
					{
						id: "tab2",
						name: "1",
						terminals: [{ terminal: "t2", pane: "p2" }],
					},
					{
						id: "tab1",
						name: "3",
						terminals: [{ terminal: "t1", pane: "p1" }],
					},
				],
			},
		]);
		process.env.HC_TERMINAL_ID = "t1";
		process.env.HC_TERMINAL_SOCKET = app.coreSocketPath;
		process.env.HERDR_APP_HOME = app.dir;

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, modelCalls } = makeCtx();

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Keep numeric manual name",
			},
			ctx,
		);
		await waitFor(() => app.appRequests.some((r) => r.ls));
		await sleep(50);

		expect(modelCalls).toHaveLength(0);
		expect(app.spaces[0].tabs[1].name).toBe("3");
	});

	test("Herdr app backend still works if herdr-core label lookup fails", async () => {
		const app = await startMockHerrApp(
			[
				{
					id: "sp1",
					name: "~",
					tabs: [
						{
							id: "tab1",
							name: "1",
							terminals: [{ terminal: "t1", pane: "p1" }],
						},
					],
				},
			],
			{ coreError: true },
		);
		process.env.HC_TERMINAL_ID = "t1";
		process.env.HC_TERMINAL_SOCKET = app.coreSocketPath;
		process.env.HERDR_APP_HOME = app.dir;

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx } = makeCtx({ titleText: "Fallback via app" });

		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Rename without core lookup",
			},
			ctx,
		);
		await waitFor(
			() => app.spaces[0].tabs[0].name === "Fallback via app",
		);
	});

	test("Herdr app backend handles /rename <title>", async () => {
		const app = await startMockHerrApp([
			{
				id: "sp1",
				name: "~",
				tabs: [
					{
						id: "tab1",
						name: "1",
						terminals: [{ terminal: "t1", pane: "p1" }],
					},
				],
			},
		]);
		process.env.HC_TERMINAL_ID = "t1";
		process.env.HC_TERMINAL_SOCKET = app.coreSocketPath;
		process.env.HERDR_APP_HOME = app.dir;

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx, notifications } = makeCtx();

		await fake.commands.get("rename").handler("  Ручной заголовок  ", ctx);

		expect(app.spaces[0].tabs[0].name).toBe("Ручной заголовок");
		expect(notifications).toContainEqual({
			message: "Herdr tab renamed to: Ручной заголовок",
			level: "info",
		});
	});

	test("replaces its own auto-title on the first prompt after /new", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const first = makeFakePi();
		extension(first.pi);
		const firstCtx = makeCtx({ titleText: "Fix login flow" }).ctx;
		await first.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Почини вход",
			},
			firstCtx,
		);
		await waitFor(() => mock!.tabs[0].label === "Fix login flow");
		await first.emit(
			"session_shutdown",
			{ type: "session_shutdown", reason: "new" },
			firstCtx,
		);

		// Pi reloads extensions on /new, so use a fresh extension instance.
		const second = makeFakePi();
		extension(second.pi);
		const secondCtx = makeCtx({ titleText: "New task title" }).ctx;
		await second.emit(
			"session_start",
			{
				type: "session_start",
				reason: "new",
				previousSessionFile: "/tmp/old-session.jsonl",
			},
			secondCtx,
		);
		await second.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Новая задача",
			},
			secondCtx,
		);
		await waitFor(() => mock!.tabs[0].label === "New task title");
	});

	test("does not replace a manual /rename title after /new", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const first = makeFakePi();
		extension(first.pi);
		const firstCtx = makeCtx().ctx;
		await first.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Начальная задача",
			},
			firstCtx,
		);
		await waitFor(() => mock!.tabs[0].label === "Fix login flow");
		await first.commands
			.get("rename")
			.handler("Manual tab name", firstCtx);
		expect(mock.tabs[0].label).toBe("Manual tab name");
		await first.emit(
			"session_shutdown",
			{ type: "session_shutdown", reason: "new" },
			firstCtx,
		);

		const second = makeFakePi();
		extension(second.pi);
		const { ctx: secondCtx, modelCalls } = makeCtx({
			titleText: "Should not appear",
		});
		await second.emit(
			"session_start",
			{ type: "session_start", reason: "new" },
			secondCtx,
		);
		await second.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Новая задача",
			},
			secondCtx,
		);
		await waitFor(() => mock!.requests.length >= 5);
		await sleep(50);
		expect(modelCalls).toHaveLength(0);
		expect(mock.tabs[0].label).toBe("Manual tab name");
	});

	test("limits generated and manual titles to three words", async () => {
		mock = await startMockHerdr();
		activateHerdr(mock);

		const fake = makeFakePi();
		extension(fake.pi);
		const { ctx } = makeCtx({
			titleText: "one two three four five",
		});
		await fake.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Give me a long title",
			},
			ctx,
		);
		await waitFor(() => mock!.tabs[0].label === "one two three");

		await fake.commands
			.get("rename")
			.handler("  alpha beta gamma delta  ", ctx);
		expect(mock.tabs[0].label).toBe("alpha beta gamma");
	});
});

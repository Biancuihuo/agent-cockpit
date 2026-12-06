/**
 * dsh-cc-bridge — 给 VS Code「DSH Workbench」原生面板用的本机桥。
 *
 * 面板不再嵌 DSH 网页，而是由扩展进程通过这里直接调用 DSH 自己的会话服务
 * （sessionController，和 DSH 网页背后是同一套）：
 *   POST /cc-bridge/rpc      { method, params }        → { result } | { error }
 *   GET  /cc-bridge/follow?sessionId=…                  → NDJSON：历史快照 + 实时事件 + 逐字流式帧
 *   GET  /cc-bridge/control                             → NDJSON：所有会话的运行状态
 *   GET  /cc-bridge/ping                                → { ok, version }
 *
 * 安全：只认本机 Host；带 Origin 头的请求一律拒绝（挡住网页借浏览器打本机）；
 * 必须带 x-cc-bridge-token，令牌在 $DSH_HOME/cc-bridge.token（0600，首次启动生成）。
 *
 * 挂载：只插进 web profile（~/.dsh/profiles/web/cordis.patch.yml），headless 等没有 webServer 的 profile 不加载。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const name = 'dsh-cc-bridge';
export const inject = ['webServer', 'sessionController'];

const VERSION = '0.1.0';
const RPC_METHODS = new Set([
	'list', 'search', 'create', 'prompt', 'cancel', 'page', 'selectModel', 'modelCatalog',
	'projections', 'rename', 'updateQueue',
]);
const MAX_BODY = 64 * 1024 * 1024;

function dshHome() {
	return process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh');
}

function loadToken() {
	const file = join(dshHome(), 'cc-bridge.token');
	try {
		const existing = readFileSync(file, 'utf8').trim();
		if (/^[0-9a-f]{64}$/.test(existing)) return existing;
	} catch { /* 首次启动 */ }
	const token = randomBytes(32).toString('hex');
	writeFileSync(file, token + '\n', { mode: 0o600 });
	return token;
}

const json = (value) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v));

function errorBody(error) {
	const e = error ?? {};
	return {
		code: typeof e.code === 'string' ? e.code : (e.name || 'error'),
		message: e.message ? String(e.message) : String(e),
		...(e.details !== undefined ? { details: e.details } : {}),
		...(e.data !== undefined ? { details: e.data } : {}),
	};
}

export function apply(ctx) {
	const webserver = ctx.webServer ?? ctx.get?.('webServer');
	const sessions = ctx.sessionController ?? ctx.get?.('sessionController');
	const token = Buffer.from(loadToken());
	const log = (msg) => ctx.logger?.info?.(`[dsh-cc-bridge] ${msg}`);

	const authorized = (req) => {
		if (req.headers.origin !== undefined) return false;
		const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
		if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return false;
		const supplied = Buffer.from(String(req.headers['x-cc-bridge-token'] || ''));
		return supplied.length === token.length && timingSafeEqual(supplied, token);
	};

	const deny = (res) => {
		res.writeHead(403, { 'content-type': 'application/json' });
		res.end(json({ error: { code: 'forbidden', message: 'dsh-cc-bridge: forbidden' } }));
	};

	const readBody = (req) => new Promise((ok, fail) => {
		const chunks = [];
		let size = 0;
		req.on('data', (c) => {
			size += c.length;
			if (size > MAX_BODY) { fail(new Error('request body too large')); req.destroy(); return; }
			chunks.push(c);
		});
		req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
		req.on('error', fail);
	});

	/** 工作区：按路径找到 DSH 侧栏里的工作区，新会话挂进去；找不到就只给 cwd。 */
	const workspaceFor = (cwd) => {
		// 会话服务自己声明了 workspaceRegistry，借它的上下文取，桥这边不额外声明依赖
		let registry;
		try { registry = sessions.ctx?.workspaceRegistry; } catch { registry = undefined; }
		try {
			for (const ws of registry?.list?.() ?? []) if (ws.path === cwd) return ws.id;
		} catch { /* ignore */ }
		return undefined;
	};

	const extraMethods = {
		async createIn(params) {
			const cwd = typeof params?.cwd === 'string' ? params.cwd : undefined;
			const workspaceId = cwd === undefined ? undefined : workspaceFor(cwd);
			return sessions.create({
				...(workspaceId !== undefined ? { workspaceId } : cwd !== undefined ? { cwd } : {}),
				...(params?.agentPreset ? { agentPreset: params.agentPreset } : {}),
			});
		},
		async info() {
			return { version: VERSION, pid: process.pid, cwd: process.cwd() };
		},
		/**
		 * 回答 ask_user_question。已转入后台（continued）的问题走 DSH 自己的 answer；
		 * 还在前台等待、answer 不收时，把回答当一条插话发给 Agent（模型照样读得到）。
		 */
		async answerQuestion(params) {
			const { sessionId, callId, answer, text } = params ?? {};
			let agent;
			try { agent = sessions.ctx?.agents?.get(sessionId); } catch { agent = undefined; }
			let questions;
			try { questions = sessions.ctx?.userQuestions; } catch { questions = undefined; }
			if (agent !== undefined && questions?.answer && answer) {
				try {
					if (questions.answer(agent, callId, answer)) return { via: 'answer' };
				} catch { /* 落到插话 */ }
			}
			await sessions.prompt({
				sessionId,
				requestId: `answer-${callId}-${Date.now()}`,
				content: [{ type: 'text', text: String(text || '') }],
				mode: 'steer',
			}, new AbortController().signal);
			return { via: 'steer' };
		},
	};

	const streamHeaders = {
		'content-type': 'application/x-ndjson; charset=utf-8',
		'cache-control': 'no-store',
		'x-accel-buffering': 'no',
	};

	/** 把一个异步帧序列写成 NDJSON，客户端断开就中止；每 15 秒一个 ping 探活。 */
	const pump = async (req, res, makeFrames) => {
		const controller = new AbortController();
		const stop = () => controller.abort();
		req.on('close', stop);
		res.on('close', stop);
		res.writeHead(200, streamHeaders);
		res.flushHeaders?.();
		const beat = setInterval(() => { if (!res.writableEnded) res.write('{"type":"ping"}\n'); }, 15000);
		try {
			for await (const frame of makeFrames(controller.signal)) {
				if (controller.signal.aborted) break;
				res.write(json(frame) + '\n');
			}
			if (!res.writableEnded) res.write(json({ type: 'end' }) + '\n');
		} catch (error) {
			if (!controller.signal.aborted && !res.writableEnded) res.write(json({ type: 'error', error: errorBody(error) }) + '\n');
		} finally {
			clearInterval(beat);
			if (!res.writableEnded) res.end();
		}
	};

	const disposers = [];

	disposers.push(webserver.register({
		kind: 'exact',
		path: '/cc-bridge/ping',
		handler(req, res) {
			if (!authorized(req)) return deny(res);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(json({ ok: true, version: VERSION }));
		},
	}));

	disposers.push(webserver.register({
		kind: 'exact',
		path: '/cc-bridge/rpc',
		async handler(req, res) {
			if (!authorized(req)) return deny(res);
			if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
			const controller = new AbortController();
			res.on('close', () => { if (!res.writableFinished) controller.abort(); });
			let reply;
			try {
				const { method, params } = JSON.parse(await readBody(req) || '{}');
				let result;
				if (Object.hasOwn(extraMethods, method)) result = await extraMethods[method](params ?? {});
				else if (RPC_METHODS.has(method) && typeof sessions[method] === 'function') result = await sessions[method](params ?? {}, controller.signal);
				else throw Object.assign(new Error(`unknown method ${method}`), { code: 'bridge/unknown-method' });
				reply = { result: result ?? null };
			} catch (error) {
				reply = { error: errorBody(error) };
			}
			if (res.writableEnded) return;
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(json(reply));
		},
	}));

	disposers.push(webserver.register({
		kind: 'exact',
		path: '/cc-bridge/follow',
		handler(req, res) {
			if (!authorized(req)) return deny(res);
			const url = new URL(req.url ?? '/', 'http://bridge.invalid');
			const sessionId = url.searchParams.get('sessionId') || '';
			const maxMessages = Number(url.searchParams.get('maxMessages') || 0);
			return pump(req, res, (signal) => sessions.follow({
				address: { kind: 'session', sessionId },
				assistantStream: true,
				...(maxMessages > 0 ? { maxMessages } : {}),
			}, signal));
		},
	}));

	disposers.push(webserver.register({
		kind: 'exact',
		path: '/cc-bridge/control',
		handler(req, res) {
			if (!authorized(req)) return deny(res);
			return pump(req, res, (signal) => sessions.control(signal));
		},
	}));

	ctx.effect?.(() => () => { for (const d of disposers) try { d(); } catch { /* ignore */ } }, 'dsh-cc-bridge routes');
	log(`ready v${VERSION}`);
}
